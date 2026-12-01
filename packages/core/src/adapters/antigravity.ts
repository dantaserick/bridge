import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { t, type Language } from '@bridge/shared';
import type { Session } from '../model.js';
import { antigravityHome } from '../recap.js';
import { agyConversationTitle, lastAgyContext } from '../usage/agyTranscripts.js';
import {
  basename,
  cmdExeVersion,
  detailDone,
  detailStuck,
  detailThinking,
  execFileVersion,
  toolDetail,
} from './claude.js';
import { asBoolean, asRecord, asString } from './payload.js';
import { ensureBridgePeerSkills, geminiConfigDir } from './peerSkill.js';
import { keepsQuestion, questionFromAgy } from '../question.js';
import { agyCommandOf } from '../agyPermission.js';
import { baseEnv } from './shell.js';
import type { AgentAdapter, HookOutcome, LaunchCtx, LaunchSpec } from './types.js';

/**
 * Os eventos que o Bridge registra no `hooks.json` do agy. A doc
 * atual lista também `SessionStart`, mas a sondagem no agy 1.3.1 nunca o viu
 * disparar: o primeiro hook com `conversationId` (o `PreInvocation`) é que
 * marca o início da sessão. Os "plain" vão como lista plana de handlers; os de
 * ferramenta, com `matcher`.
 */
export const ANTIGRAVITY_PLAIN_EVENTS = ['PreInvocation', 'PostInvocation', 'Stop'] as const;
export const ANTIGRAVITY_TOOL_EVENTS = ['PreToolUse', 'PostToolUse'] as const;

/**
 * Teto de cada hook, em SEGUNDOS (o agy conta em segundos; padrão 30). O shim
 * desiste do core em 5 s e sai `{}` — 10 dá folga pro `node.exe` subir num
 * disco frio sem deixar um hook travado segurar o agente meio minuto.
 */
const HOOK_TIMEOUT_S = 10;

/** Injeção só pra teste: o `where.exe` e o disco de verdade ficam de fora. */
export interface AntigravityBinDeps {
  where?: () => string;
  exists?: (path: string) => boolean;
  env?: NodeJS.ProcessEnv;
}

// Mesmo motivo do `cachedClaudeBin`: `where.exe` é síncrono e trava o event
// loop do core; o binário não muda de lugar com o core no ar.
let cachedAntigravityBin: string | undefined;

/**
 * O `agy` a executar. Ordem: o que o `where.exe` achar (ordem do PATH), depois
 * o `%LOCALAPPDATA%\agy\bin\agy.exe` onde o instalador oficial grava (ele pode
 * não ter entrado no PATH do processo do Bridge, aberto antes da instalação),
 * e por fim o literal relativo `agy.cmd` — "não tem agy", o mesmo contrato do
 * `claude.cmd`: o `available()` falha e o botão fica desabilitado.
 *
 * Com `deps` a chamada não lê nem grava o cache: é o caminho dos testes, e um
 * `where` de mentira não pode envenenar a resolução real do resto do arquivo.
 */
export function resolveAntigravityBin(deps?: AntigravityBinDeps): string {
  if (deps) return resolveAntigravityBinUncached(deps);
  if (cachedAntigravityBin !== undefined) return cachedAntigravityBin;
  cachedAntigravityBin = resolveAntigravityBinUncached({});
  return cachedAntigravityBin;
}

/** Só pra teste: força a próxima chamada a consultar o `where.exe` de novo. */
export function resetAntigravityBinCache(): void {
  cachedAntigravityBin = undefined;
}

/** Igual ao `pickClaudeBin`: primeira linha `.exe`/`.cmd` da saída do `where.exe`, ou `agy.cmd`. */
export function pickAntigravityBin(whereOut: string): string {
  const lines = whereOut
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.find((l) => /\.(cmd|exe)$/i.test(l)) ?? 'agy.cmd';
}

function resolveAntigravityBinUncached(deps: AntigravityBinDeps): string {
  const where = deps.where ?? (() => execFileSync('where.exe', ['agy'], { timeout: 3000, encoding: 'utf8', windowsHide: true }));
  const exists = deps.exists ?? existsSync;
  const env = deps.env ?? process.env;
  // `BRIDGE_ANTIGRAVITY_BIN`: quem roda teste/e2e fixa o
  // `agy` — o falso, ou um caminho que não existe pra "não tem agy". Definida,
  // ela é a ÚNICA fonte: cair no `where.exe` ou no instalador rodaria o `agy`
  // REAL do dono (o `/usage` na subida do core lê a cota de verdade).
  const pinned = env.BRIDGE_ANTIGRAVITY_BIN;
  if (pinned) return isAbsolute(pinned) && exists(pinned) ? pinned : 'agy.cmd';
  let picked = 'agy.cmd';
  try {
    picked = pickAntigravityBin(where());
  } catch {
    // where.exe não achou nada ou falhou: tenta o caminho do instalador.
  }
  if (isAbsolute(picked)) return picked;
  // Sem LOCALAPPDATA o `join` daria um caminho RELATIVO, e conferir a
  // existência dele seria perguntar pelo cwd do core.
  const local = env.LOCALAPPDATA;
  if (local) {
    const installed = join(local, 'agy', 'bin', 'agy.exe');
    if (exists(installed)) return installed;
  }
  return 'agy.cmd';
}

/** O wrapper que o `command` de cada hook chama, gravado ao lado do `hooks.json`. */
export const ANTIGRAVITY_HOOK_WRAPPER = 'bridge-hook.cmd';

/** Espera síncrona curta (o `ensure*` é síncrono: roda no `launch`). */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Troca `file` por `content` de forma atômica (`.tmp` + `renameSync`) e só se
 * o conteúdo mudou. O agy pode estar lendo o arquivo naquele instante, e no
 * Windows um leitor (ou o antivírus) segurando o destino faz o `rename` falhar
 * com EPERM/EBUSY: UMA nova tentativa depois de 50 ms cobre o leitor de
 * passagem; se falhar de novo, o erro sai com o arquivo no texto, pra quem lê
 * o log saber qual era.
 */
function writeAtomicIfChanged(file: string, content: string, current: string | undefined): void {
  if (current === content) return;
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, content, 'utf8');
  try {
    renameSync(tmp, file);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EPERM' && code !== 'EBUSY') throw err;
    sleepSync(50);
    try {
      renameSync(tmp, file);
    } catch (again) {
      throw new Error(`não foi possível substituir ${file}: ${(again as Error).message}`); // i18n-ignore — vai pro log do core
    }
  }
}

/**
 * O texto do arquivo, ou `undefined` quando ele não existe (`ENOENT`). Qualquer
 * outro erro (`EBUSY`, `EPERM`, `EACCES`…) sobe: arquivo que existe e não se
 * conseguiu ler não pode ser tratado como ausente e regravado do zero.
 */
function readText(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

/** O objeto de um `hooks.json` — `undefined` quando o texto não é JSON de objeto. */
function parseHooks(text: string): Record<string, unknown> | undefined {
  try {
    // O PowerShell 5 (`Set-Content -Encoding UTF8`, `Out-File`)
    // grava UTF-8 COM BOM, e o `JSON.parse` recusa o `﻿` inicial — um
    // `hooks.json` perfeitamente legível ia pro backup e perdia as chaves.
    const parsed: unknown = JSON.parse(text.replace(/^﻿/, ''));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // corrompido: quem chama decide (backup + objeto limpo).
  }
  return undefined;
}

/**
 * `%` é o único caractere que um caminho do Windows pode ter e que o `.cmd`
 * interpreta (expansão de variável); dobrado, sai literal.
 */
function batchLiteral(path: string): string {
  return path.replace(/%/g, '%%');
}

/**
 * Garante a chave `bridge` no `hooks.json` global do agy e o
 * wrapper `bridge-hook.cmd` ao lado dele.
 *
 * O agy não tem `--settings` por invocação: lê um arquivo só, compartilhado
 * por todas as conversas. Por isso o wrapper leva `@env` no lugar do id da
 * sessão (o shim lê `BRIDGE_SESSION` do ambiente) — fora do Bridge o shim sai
 * `{}` na hora.
 *
 * Por que um `.cmd`: o agy roda o `command` por `cmd /c`, e a
 * linha natural `"<node>" "<shim>" @env X` tem QUATRO aspas — o `cmd /c`
 * clássico tira a primeira e a última e a linha quebra, sobretudo com o node
 * em `C:\Program Files`. As aspas passam a morar DENTRO do `.cmd` (onde o
 * `cmd` as lê como linha de batch, sem essa regra) e o `command` não leva
 * aspa nenhuma: caminho do wrapper + evento.
 *
 * Não-destrutivo: toda chave que não é `bridge` (do dono, de outros plugins)
 * fica como estava. Um `hooks.json` ILEGÍVEL é copiado pra
 * `hooks.json.bridge-bak` antes de ser substituído e a função
 * devolve um aviso pra quem chama registrar no log; `undefined` = nada a
 * avisar.
 */
export function ensureAntigravityBridgeHooks(shimPath: string): string | undefined {
  const dir = geminiConfigDir();
  mkdirSync(dir, { recursive: true });

  const wrapper = join(dir, ANTIGRAVITY_HOOK_WRAPPER);
  // CRLF: é um `.cmd`, e o `cmd.exe` tem tropeços conhecidos com LF puro.
  // `@setlocal DisableDelayedExpansion` primeiro: com a expansão
  // atrasada ligada no registro (`DelayedExpansion`), um `!` no caminho do
  // node ou do shim sumiria da linha — o `%%` não protege `!`.
  const wrapperContent =
    `@setlocal DisableDelayedExpansion\r\n` +
    `@"${batchLiteral(process.execPath)}" "${batchLiteral(shimPath)}" @env %1\r\n`;
  writeAtomicIfChanged(wrapper, wrapperContent, readText(wrapper));

  // casa: com espaço — ou qualquer metacaractere do `cmd` (`&^|<>()%!`,
  // `&` é legal em nome de pasta e partiria o comando em dois) —
  // no caminho do wrapper (perfil "Fulano de Tal"), o
  // `command` vira o caminho RELATIVO, que só resolve porque a doc do agy diz
  // que o hook roda com cwd na pasta do `hooks.json` — documentado, ainda não
  // medido. Se a medição desmentir, o upgrade é o nome 8.3 do caminho
  // (`GetShortPathName`) ou o wrapper numa pasta sem espaço.
  //
  // É `.\bridge-hook.cmd`, nunca o nome nu: com o nome nu o `cmd` faz busca
  // de executável, e (1) com `NoDefaultCurrentDirectoryInExePath` no ambiente
  // — o Claude Code o põe — ele PULA o cwd, e (2) o PATH pode ter outro
  // `bridge-hook.cmd` (o `bin` do próprio `@bridge/core` no `node_modules/.bin`
  // de quem desenvolve). Os dois aconteceram no teste que roda o `cmd /c`.
  const commandBase = /[\s&^|<>()%!]/.test(wrapper) ? `.\\${ANTIGRAVITY_HOOK_WRAPPER}` : wrapper;
  const handler = (event: string) => ({ type: 'command', command: `${commandBase} ${event}`, timeout: HOOK_TIMEOUT_S });
  const bridge: Record<string, unknown> = {};
  for (const event of ANTIGRAVITY_PLAIN_EVENTS) bridge[event] = [handler(event)];
  for (const event of ANTIGRAVITY_TOOL_EVENTS) bridge[event] = [{ matcher: '*', hooks: [handler(event)] }];

  const file = join(dir, 'hooks.json');
  let text: string | undefined;
  try {
    text = readText(file);
  } catch (err) {
    // Existe e não deu pra ler (travado por outro processo, sem permissão):
    // nada é gravado. Sem hook nesta subida é melhor que perder as chaves do dono.
    const code = (err as NodeJS.ErrnoException).code ?? (err as Error).message;
    return `hooks.json do agy não pôde ser lido (${code}); nada foi gravado`; // i18n-ignore — vai pro log do core
  }
  let data = text === undefined ? {} : parseHooks(text);
  let warning: string | undefined;
  if (data === undefined) {
    // O arquivo é do dono e de outros plugins: ilegível, ele é GUARDADO antes
    // de virar `{ bridge }`. Sobrescreve um backup anterior — o que vale é o
    // último texto que o dono tinha. Se nem o backup der, lança: melhor ficar
    // sem hook do que apagar o arquivo de alguém.
    const bak = `${file}.bridge-bak`;
    writeFileSync(bak, text!, 'utf8');
    data = {};
    warning = `hooks.json do agy ilegível; o original foi salvo em ${bak}`; // i18n-ignore — vai pro log do core
  }
  writeAtomicIfChanged(file, JSON.stringify({ ...data, bridge }, null, 2) + '\n', text);
  return warning;
}

/** Quais campos do `toolCall.args` viram argumento no `detail` (nomes reais). */
const FILE_ARG_TOOLS = new Set(['write_to_file', 'replace_file_content', 'multi_replace_file_content']);

/** O `detail` de uma ferramenta do agy — mesma forma e mesma sanitização do Claude (`toolDetail`). */
export function summarizeAntigravityTool(tool: string, input: unknown): string {
  const args = asRecord(input);
  let arg: string | undefined;
  if (tool === 'run_command') {
    arg = asString(args.CommandLine);
  } else if (FILE_ARG_TOOLS.has(tool)) {
    const target = asString(args.TargetFile);
    arg = target ? basename(target) : undefined;
  } else if (tool === 'view_file') {
    const path = asString(args.AbsolutePath);
    arg = path ? basename(path) : undefined;
  }
  return toolDetail(tool, arg);
}

/** `terminationReason` do `Stop` que quer dizer "parou sem concluir" — precisa do dono. */
const STUCK_REASONS = new Set(['ERROR', 'MAX_INVOCATIONS', 'MAX_FORCED_INVOCATIONS', 'MAX_TOKEN_BUDGET_EXCEEDED']);

/** Os hooks que trazem o título e (no fim do turno) o contexto da sessão. */
const CONTEXT_EVENTS = new Set(['PreInvocation', 'PostInvocation', 'Stop']);

/**
 * 0.22.0 — o que a sidebar mostra do Claude pela statusline e o `agy` não
 * manda: o assunto da conversa (`conversation_summaries.db`) e a linha de
 * contexto (último `PLANNER_RESPONSE` do `transcript_full.jsonl`). O contexto
 * fica de fora do `PreInvocation`: no começo do turno o transcript ainda é o
 * do turno anterior, e o fim (`PostInvocation`/`Stop`) já o traz atualizado.
 *
 * Sem `costUsd` nem `rateLimits` (as janelas do `agy` são globais e chegam
 * pelo `/usage`); sem modelo conhecido, `model` vazio.
 */
function agyContext(event: string, p: Record<string, unknown>): Pick<HookOutcome, 'quota' | 'title'> {
  const out: Pick<HookOutcome, 'quota' | 'title'> = {};
  const conversationId = asString(p.conversationId)?.trim();
  if (conversationId) {
    const title = agyConversationTitle(antigravityHome(), conversationId);
    if (title) out.title = title;
  }
  if (event !== 'PreInvocation') {
    const transcriptPath = asString(p.transcriptPath);
    const context = transcriptPath ? lastAgyContext(transcriptPath) : undefined;
    if (context) {
      out.quota = { model: context.model ?? '', contextTokens: context.contextTokens, rateLimits: [], line: '', at: context.at };
    }
  }
  return out;
}

function onHookImpl(event: string, payload: unknown, session: Session, lang: Language): HookOutcome {
  const raw = stateOf(event, asRecord(payload), session, lang);
  // O fim do turno esquece o comando anunciado, em qualquer desfecho.
  const outcome: HookOutcome = event === 'Stop' ? { ...raw, agyCommand: null } : raw;
  return CONTEXT_EVENTS.has(event) ? { ...outcome, ...agyContext(event, asRecord(payload)) } : outcome;
}

function stateOf(event: string, p: Record<string, unknown>, session: Session, lang: Language): HookOutcome {
  switch (event) {
    // O começo de turno (equivalente ao `UserPromptSubmit` do Claude).
    case 'PreInvocation':
      return { change: { state: 'running', detail: detailThinking(lang), tool: null }, agyCommand: null, reply: {} };
    case 'PreToolUse': {
      const call = asRecord(p.toolCall);
      const name = asString(call.name);
      // Sem nome não se sabe o que vai rodar: esquece o comando guardado.
      if (!name) return { change: { state: 'running', tool: null, detail: detailThinking(lang) }, agyCommand: null, reply: {} };
      // `ask_question` é a pergunta EXPLÍCITA do agente ao dono. A permissão
      // de ferramenta o agy pergunta no próprio TUI, sem hook — quem a vê é o
      // detector de tela (`agyPermission.ts`).
      // O `detail` é o "Aguardando você" da notificação, não o "aguardando
      // permissão" do Claude: aqui é pergunta, não pedido de permissão.
      if (name === 'ask_question') {
        const waiting = t(lang, 'core.notificacao.aguardando');
        // 0.22.0 — `args` no formato de M2 vira a pergunta pendente da sessão.
        // Uma permissão pendente não é sobrescrita (a anterior tem
        // de ter sido limpa) — o TUI não abre pergunta com o diálogo de
        // permissão na frente, então isso é tela fora de ordem: sem pergunta.
        const question = session.question?.kind === 'permission' ? undefined : questionFromAgy(call.args, Date.now());
        return {
          change: { state: 'needs-input', detail: waiting, tool: null },
          notification: { kind: 'needs-input', text: waiting },
          ...(question ? { question } : {}),
          reply: {},
        };
      }
      // `reply: {}`: a doc do agy diz que o stdout do `PreToolUse` leva
      // `decision` obrigatório. O `{}` é o que vai ser MEDIDO com o agy real —
      // e nunca um `allow` por padrão, que liberaria em silêncio o que o agy
      // perguntaria ao dono.
      // O comando do `run_command` fica guardado pro
      // diálogo de permissão que vem logo depois (sem hook); outra ferramenta
      // esquece o anterior.
      // O `run_command` recusado pelo `agyCommandOf` segue
      // contando como pendente (comando vazio — nunca casa com a tela, então
      // nunca ganha "Aprovar"); com `null` a conta zeraria e o próximo
      // pareceria o único.
      const agyCommand = name === 'run_command' ? (agyCommandOf(call.args, Date.now()) ?? { command: '', at: Date.now() }) : null;
      return { change: { state: 'running', tool: name, detail: summarizeAntigravityTool(name, call.args) }, agyCommand, reply: {} };
    }
    case 'PostToolUse':
      // A ferramenta de OUTRO pedido não fecha a pergunta aberta (ver `keepsQuestion`).
      if (keepsQuestion(session.question, asString(asRecord(p.toolCall).name))) return { agyCommand: null, reply: {} };
      return { change: { state: 'running', tool: null, detail: detailThinking(lang) }, agyCommand: null, reply: {} };
    case 'PostInvocation':
      return { change: { state: 'running', tool: null, detail: detailThinking(lang) }, agyCommand: null, reply: {} };
    case 'Stop': {
      const reason = asString(p.terminationReason);
      // Cancelado pelo dono: ele viu, não há o que avisar.
      if (reason === 'USER_CANCELED') return { change: { state: 'idle', detail: null, tool: null }, reply: {} };
      if (reason !== undefined && STUCK_REASONS.has(reason)) {
        return {
          change: { state: 'stuck', detail: detailStuck(lang), tool: null },
          notification: { kind: 'stuck', text: t(lang, 'core.notificacao.parouSemTerminar') },
          reply: {},
        };
      }
      // `fullyIdle: false` — o turno acabou, mas há tarefa em segundo plano
      // (o análogo do subagente do Claude): `done` aqui seria toast cedo.
      if (asBoolean(p.fullyIdle) === false) {
        return { change: { state: 'running', detail: detailThinking(lang), tool: null }, reply: {} };
      }
      return {
        change: { state: 'done', detail: detailDone(lang), tool: null },
        notification: { kind: 'done', text: t(lang, 'core.notificacao.terminou') },
        reply: {},
      };
    }
    default:
      return {};
  }
}

/**
 * O corpo do `available()` com o binário já resolvido — separado pra o teste
 * passar um bin de `resolveAntigravityBin(deps)` em vez de depender do agy
 * instalado (ou não) na máquina que roda a suíte.
 */
export async function antigravityAvailableFor(
  bin: string,
  lang: Language,
): Promise<{ ok: boolean; version?: string; reason?: string }> {
  if (!isAbsolute(bin)) return { ok: false, reason: t(lang, 'core.erro.binNaoEncontrado', { bin: 'agy' }) };
  const direct = await execFileVersion(bin, 5000);
  if (direct.ok) return direct;
  return cmdExeVersion(bin, 5000);
}

export const antigravityAdapter: AgentAdapter = {
  id: 'antigravity',
  label: 'Antigravity',

  // O mesmo caminho do Claude: `--version` direto e, se o Node recusar
  // executar um `.cmd`, por `cmd.exe /c`. O literal relativo é "não tem agy"
  // por contrato — responde já, no idioma do dono, em vez de devolver o
  // "não é reconhecido como comando" do `cmd.exe` como motivo do 422.
  available(lang: Language): Promise<{ ok: boolean; version?: string; reason?: string }> {
    return antigravityAvailableFor(resolveAntigravityBin(), lang);
  },

  launch(ctx: LaunchCtx): LaunchSpec {
    // WSL fica fora desta fase (o `hooks.json` e o shim teriam de
    // existir DENTRO da distro). Invariante do core: vira 500 e log.
    if (ctx.environment?.kind === 'wsl') throw new Error('Antigravity em workspace WSL ainda não é suportado'); // i18n-ignore
    // Nunca lança (mesmo espírito da skill no `claudeAdapter.launch`): sem o
    // `hooks.json` a sessão sobe sem estado na sidebar, mas sobe. O aviso de
    // arquivo ilegível é descartado aqui porque o adaptador não tem log — quem
    // o registra é a subida do core, que roda o mesmo `ensure` antes de
    // qualquer sessão quando o agy está instalado.
    try {
      ensureAntigravityBridgeHooks(ctx.shimPath);
    } catch {
      // Ver acima.
    }
    ensureBridgePeerSkills();
    // `ctx.model` é ignorado de propósito: o CLI não tem `--model` (o modelo
    // troca por `/model` dentro do TUI; conferido na doc em 19/10).
    // Sem `--continue` quando falta id, pelo mesmo motivo do Claude: retomar
    // "a última do workspace" pode abrir a conversa de outro painel.
    const args = ctx.resume ? ['--conversation', ctx.resume] : [];
    return { bin: resolveAntigravityBin(), args, env: baseEnv(ctx), files: [] };
  },

  onHook(event: string, payload: unknown, session: Session, lang: Language): HookOutcome {
    return onHookImpl(event, payload, session, lang);
  },

  // Escolha: tabela M3. Permissão: tabela M5.
};
