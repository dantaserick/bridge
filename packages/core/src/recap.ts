/**
 * Dor verificada #3 — o `--resume` que volta VAZIO, e o resumo que devolve o
 * contexto.
 *
 * O sintoma que os usuários do Claude Code relatam: `claude --resume <id>`
 * (ou `--continue`) sobe sem erro nenhum, o painel acende, e a conversa lá
 * dentro está zerada. Ninguém digitou errado — o agente simplesmente abriu uma
 * sessão nova. Do lado do Bridge isso é observável: o painel PEDIU um id e o
 * primeiro `SessionStart` volta com outro (ou com `source` diferente de
 * `resume`). É o que `resumeOutcomeOf` decide.
 *
 * O conserto não pode ser mágico. O Bridge não tem como injetar o contexto
 * real da conversa anterior — ele não é dono do estado do agente. O que ele
 * TEM é o transcript daquela conversa no disco, e daí sai um resumo
 * **determinístico** (nada de modelo resumindo modelo): o último pedido do
 * dono mais as últimas respostas de texto do assistente, truncados e
 * sanitizados. É pouco, e é honesto sobre ser pouco — a faixa da UI diz que é
 * um resumo automático, e quem aperta o botão sabe o que está mandando.
 *
 * Três decisões que valem a leitura:
 *
 * - **uma linha só.** O texto vai pro PROMPT do agente por `pty.write`, sem
 *   bracketed paste. Um `\n` ali dentro não é quebra de linha: é Enter, e
 *   metade do resumo viraria um turno submetido pela metade. Por isso cada
 *   trecho passa por `sanitizeDisplay`, que já colapsa controle em espaço, e
 *   os trechos são unidos por um separador visível (`SEP`);
 * - **leitura pela CAUDA.** O que interessa é o fim da conversa, e transcripts
 *   passam de dezenas de MB. Ler `RECAP_TAIL_BYTES` do fim custa o mesmo num
 *   arquivo de 1 MB e num de 800 MB;
 * - **teto duplo.** `RECAP_ITEM_MAX` por trecho e `RECAP_MAX_CHARS` no total.
 *   O que passa é cortado, nunca resumido: um corte é previsível, uma
 *   compressão feita à mão não é.
 */
import { open, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { sanitizeDisplay, t, type Language } from '@bridge/shared';
import { asRecord, asString } from './adapters/payload.js';
import type { AgentId, Session } from './model.js';
import { projectsDir } from './usage/transcripts.js';

/** Teto do resumo INTEIRO, em caracteres (o plano do lote fixa 2 500). */
export const RECAP_MAX_CHARS = 2500;

/** Teto de cada trecho (o pedido do dono, cada resposta do assistente). */
export const RECAP_ITEM_MAX = 600;

/** Quantas respostas do assistente entram, da mais antiga pra mais nova. */
export const RECAP_ASSISTANT_COUNT = 3;

/**
 * Quanto do FIM do transcript é lido. 2 MiB cobre com folga um punhado de
 * turnos com ferramentas no meio — e é o que separa "ler o fim da conversa"
 * de "ler oitocentos megabytes pra pegar as quatro últimas falas".
 */
export const RECAP_TAIL_BYTES = 2 * 1024 * 1024;

/** Cauda (e teto do trecho) da leitura da última fala do agente — ver `lastAssistantTextOf`. */
export const LAST_ASSISTANT_TAIL_BYTES = 256 * 1024;

/**
 * Quantas pastas de projeto a busca de fallback olha antes de desistir. O
 * caminho normal é o primeiro palpite (a pasta codificada a partir do `cwd`);
 * isto existe só pro caso de o Claude Code ter gravado a conversa sob outro
 * `cwd` (o dono rodou `cd` antes do `/exit`), e não pode virar uma varredura
 * proporcional ao que alguém plantou em `projects/`.
 */
export const RECAP_MAX_PROJECT_DIRS = 2000;

/** O que separa os trechos na linha única que vai pro prompt. */
const SEP = ' · ';

/**
 * Os rótulos do resumo injetado (spec §13). O texto vai pro PROMPT do agente,
 * que o lê e o repete pro dono — logo, idioma do dono, resolvido no instante
 * em que o resumo é montado.
 */
const labelUser = (lang: Language): string => t(lang, 'core.recap.pedido');
const labelAssistant = (lang: Language): string => t(lang, 'core.recap.respostas');

/**
 * O nome da pasta que o Claude Code usa pra um `cwd`: todo caractere que não é
 * letra nem dígito vira `-`. `D:\Projetos\meu-app` → `D--Projetos-meu-app`
 * (conferido contra a árvore real de uma máquina, sem ler o conteúdo de
 * transcript nenhum).
 */
export function projectDirName(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

/** O palpite direto: `<home>/projects/<cwd codificado>/<id>.jsonl`. */
export function transcriptPathFor(home: string, cwd: string, agentSessionId: string): string {
  return join(projectsDir(home), projectDirName(cwd), `${agentSessionId}.jsonl`);
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** `mtimeMs` de um arquivo regular, ou `undefined` (não existe, é pasta, sem permissão). */
async function fileMtime(path: string): Promise<number | undefined> {
  try {
    const info = await stat(path);
    return info.isFile() ? info.mtimeMs : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Onde mora o transcript de `agentSessionId`, ou `undefined`.
 *
 * O `agentSessionId` já passou pelo `AGENT_SESSION_ID` do hook antes de ser
 * gravado, mas o caminho montado com ele é conferido de novo contra a raiz de
 * `projects/`: esta função também é chamada com o que veio do SQLite, e um
 * banco adulterado não pode virar leitura de arquivo arbitrário (a mesma
 * disciplina do dump de hooks).
 *
 * O fallback é DETERMINÍSTICO: a ordem do `readdir` muda de sistema de
 * arquivos pra sistema de arquivos (NTFS lista em ordem alfabética, ext4 em
 * ordem de hash), e "o primeiro que aparecer" fazia o mesmo disco dar
 * resultados diferentes. Os nomes são ordenados ANTES do teto — o recorte de
 * `RECAP_MAX_PROJECT_DIRS` pastas é sempre o mesmo — e, achado o id em mais de
 * uma pasta (cópia de `projects/` entre máquinas, `cd` no meio da conversa),
 * vence o `mtime` mais novo: é a conversa que o dono acabou de largar. Empate
 * de `mtime` cai na ordem do nome, que já é a da varredura.
 *
 * casa: o teto continua sendo de `stat` (um por pasta, sequenciais), e a
 * ordenação é por NOME, não por `mtime` da pasta — ordenar por `mtime` exigiria
 * um `stat` por pasta de `projects/` inteira, sem teto. Se `projects/` passar
 * de `RECAP_MAX_PROJECT_DIRS` pastas com frequência, o upgrade é guardar o
 * `cwd` real que o `SessionStart` reporta e não depender da varredura.
 */
export async function findTranscript(home: string, cwd: string, agentSessionId: string): Promise<string | undefined> {
  const root = resolve(projectsDir(home));
  const direct = resolve(transcriptPathFor(home, cwd, agentSessionId));
  if (!direct.startsWith(root + sep)) return undefined;
  if (await isFile(direct)) return direct;

  let dirs: string[];
  try {
    dirs = (await readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return undefined;
  }
  // Comparação por código de unidade, não `localeCompare`: a ordem não pode
  // depender do locale da máquina, senão o determinismo volta pela porta dos fundos.
  dirs.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  let best: { path: string; mtime: number } | undefined;
  for (const dir of dirs.slice(0, RECAP_MAX_PROJECT_DIRS)) {
    const candidate = resolve(join(root, dir, `${agentSessionId}.jsonl`));
    if (!candidate.startsWith(root + sep)) continue;
    const mtime = await fileMtime(candidate);
    if (mtime !== undefined && (!best || mtime > best.mtime)) best = { path: candidate, mtime };
  }
  return best?.path;
}

/**
 * Raiz do CLI do Antigravity (`~/.gemini/antigravity-cli`). A variável existe
 * pros testes — a suíte nunca pode ler o `~/.gemini` real do dono.
 */
export function antigravityHome(): string {
  return process.env.BRIDGE_ANTIGRAVITY_HOME ?? join(homedir(), '.gemini', 'antigravity-cli');
}

/**
 * Onde mora o `transcript.jsonl` de uma conversa do Antigravity, ou `undefined`.
 *
 * O caminho primário é o `transcriptPath` que TODO hook do agy traz (a rota de
 * hooks só grava caminho absoluto): é o próprio agente dizendo onde escreve.
 * O fallback por id existe pra quando a sessão não tem o caminho em memória
 * (o Bridge reiniciou, ou a conversa é a do `--conversation` que ainda não
 * mandou hook) e confere a contenção na raiz `brain/` do mesmo jeito que
 * `findTranscript` faz com `projects/`: o id também vem do SQLite.
 *
 * casa: o layout `brain/<id>/.system_generated/logs/transcript.jsonl` é o do
 * IDE (`~/.gemini/antigravity/brain/…`) copiado pra raiz do CLI, que ainda não
 * foi medido. Se a primeira sessão real gravar noutro lugar, o
 * upgrade é trocar só este palpite — o `transcriptPath` do hook segue primário.
 */
export async function findAntigravityTranscript(
  session: Pick<Session, 'transcriptPath' | 'agentSessionId' | 'resumeRequested'>,
): Promise<string | undefined> {
  if (session.transcriptPath && (await isFile(session.transcriptPath))) return session.transcriptPath;
  const id = (session.agentSessionId ?? session.resumeRequested)?.trim();
  if (!id) return undefined;
  const root = resolve(antigravityHome(), 'brain');
  const candidate = resolve(join(root, id, '.system_generated', 'logs', 'transcript.jsonl'));
  if (!candidate.startsWith(root + sep)) return undefined;
  return (await isFile(candidate)) ? candidate : undefined;
}

/** Um trecho aproveitável de uma linha do transcript. */
export interface RecapTurn {
  role: 'user' | 'assistant';
  text: string;
}

/**
 * Envelope que o Claude Code (ou o harness) injeta no turno do dono:
 * `<system-reminder>`, `<command-name>`, `<local-command-stdout>`… Julgado
 * depois de tirar o espaço da frente, porque o bloco às vezes chega com `\n`
 * antes da tag.
 */
function isEnvelope(text: string): boolean {
  return text.trimStart().startsWith('<');
}

/**
 * Blocos `{ type: 'text' }` de um `message.content` que é array, concatenados.
 * `tool_use` e `tool_result` ficam de fora: o resumo é da CONVERSA, e um
 * `tool_use` é o agente falando com o Bridge, não com o dono.
 *
 * No turno do `user` o filtro de envelope é BLOCO A BLOCO: o Claude Code grava
 * o `<system-reminder>` como bloco irmão do pedido, e julgar o texto já
 * concatenado errava pros dois lados — lembrete na frente derrubava o pedido
 * real, lembrete atrás vazava o conteúdo do harness pro resumo.
 */
function textOfBlocks(content: unknown[], dropEnvelopes: boolean, sep = ' '): string {
  const parts: string[] = [];
  for (const block of content) {
    const record = asRecord(block);
    if (asString(record.type) !== 'text') continue;
    const text = asString(record.text);
    if (!text || (dropEnvelopes && isEnvelope(text))) continue;
    parts.push(text);
  }
  return parts.join(sep);
}

/** O que muda na leitura quando o trecho é pra quem precisa da FORMA. */
export interface RecapReadOpts {
  /**
   * `true`: o trecho mantém quebra de linha, linha em branco e recuo — cada
   * linha passa sozinha pelo `sanitizeDisplay` com `keepSpaces` e as linhas
   * voltam juntas com `\n`; no Claude os blocos `text` se juntam com `\n` em
   * vez de espaço. É o `/reply` do `bridge ask`: quem lê é outro agente que
   * vai agir sobre um diff ou um bloco de código, e achatado ele não serve.
   * O resumo continua com o achatado (uma linha só).
   */
  shape?: boolean;
}

/**
 * A limpeza do trecho: achatado (o padrão — controle vira espaço e o resumo
 * sai numa linha) ou, com `shape`, linha a linha sem colapsar espaço. As
 * linhas em branco das PONTAS saem (não desenham nada); as do meio ficam.
 */
function cleanText(text: string, max: number, opts: RecapReadOpts): string {
  if (!opts.shape) return sanitizeDisplay(text.trim(), max);
  return text
    .split(/\r?\n/)
    .map((line) => sanitizeDisplay(line, max, { keepSpaces: true }))
    .join('\n')
    .replace(/^\n+|\n+$/g, '');
}

/**
 * Uma linha crua do transcript → o trecho que entra no resumo, ou `undefined`.
 *
 * O que fica de fora, e por quê:
 *
 * - o que não é `type: "user"`/`"assistant"` (as linhas de metadado do Claude
 *   Code: `mode`, `cost-state`, `attachment`, `file-history-snapshot`…);
 * - `isSidechain: true` — é subagente, não a conversa deste painel;
 * - `isMeta: true` — texto que o próprio Claude Code injetou, não o dono;
 * - `user` cujo conteúdo é `tool_result`: é a resposta de uma ferramenta
 *   voltando pro modelo, e ela chega no transcript com `type: "user"`;
 * - em `user`, todo bloco cujo texto começa com `<` — os envelopes de comando
 *   (`<command-name>`, `<local-command-stdout>`) e os lembretes de sistema.
 *   Nenhum deles é um pedido que faça sentido repetir pro agente novo. O corte
 *   é por BLOCO, não pelo turno: o pedido que divide a mensagem com um
 *   `<system-reminder>` continua entrando.
 *
 * `max` é o teto do trecho. O resumo usa `RECAP_ITEM_MAX`; a última fala
 * (`lastAssistantTextOf`) passa um teto maior porque quem a lê quer a fala
 * inteira, e o fim dela é justamente o que o corte pela cabeça come.
 */
export function parseRecapLine(
  line: string,
  max: number = RECAP_ITEM_MAX,
  opts: RecapReadOpts = {},
): RecapTurn | undefined {
  if (line.length === 0) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  const record = asRecord(raw);
  const type = asString(record.type);
  if (type === 'USER_INPUT' || type === 'PLANNER_RESPONSE') return parseAntigravityStep(type, record, max, opts);
  if (type !== 'user' && type !== 'assistant') return undefined;
  if (record.isSidechain === true || record.isMeta === true) return undefined;

  const message = asRecord(record.message);
  const content = message.content;
  let text: string;
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    if (type === 'user' && content.some((block) => asString(asRecord(block).type) === 'tool_result')) return undefined;
    text = textOfBlocks(content, type === 'user', opts.shape ? '\n' : ' ');
  } else {
    return undefined;
  }

  const clean = cleanText(text, max, opts);
  if (clean.length === 0) return undefined;
  // Conteúdo string é um bloco só: o envelope é julgado nele inteiro, e DEPOIS
  // da limpeza (um ANSI na frente da tag não a esconde). No array os envelopes
  // já saíram bloco a bloco em `textOfBlocks`.
  if (type === 'user' && isEnvelope(clean)) return undefined;
  return { role: type, text: clean };
}

/** O pedido do dono dentro do envelope que o Antigravity grava no `USER_INPUT`. */
const USER_REQUEST = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/;

/**
 * Um passo do `transcript.jsonl` do Antigravity → trecho do resumo.
 * Os tipos que não chegam aqui (`GENERIC` = saída de ferramenta,
 * `SYSTEM_MESSAGE`, `CHECKPOINT`) ficam de fora pelo mesmo motivo do
 * `tool_result` do Claude: não são a conversa.
 *
 * - `USER_INPUT`: o `content` vem num envelope (`<USER_REQUEST>` +
 *   `<ADDITIONAL_METADATA>` com hora, arquivos abertos…). Sai só o miolo do
 *   `<USER_REQUEST>`; sem ele, o `content` cru vale se não for envelope — um
 *   passo só de `<SYSTEM_MESSAGE>`/`<USER_SETTINGS_CHANGE>` não é pedido do dono;
 * - `PLANNER_RESPONSE`: SÓ o `content`. O `thinking` é o monólogo do modelo e
 *   não vaza nem quando o `content` vem vazio (passo que só chamou
 *   ferramenta) — aí o passo inteiro fica de fora, e os `tool_calls` também.
 */
function parseAntigravityStep(
  type: 'USER_INPUT' | 'PLANNER_RESPONSE',
  record: Record<string, unknown>,
  max: number,
  opts: RecapReadOpts = {},
): RecapTurn | undefined {
  const content = asString(record.content) ?? '';
  let text: string;
  if (type === 'PLANNER_RESPONSE') {
    text = content;
  } else {
    const request = USER_REQUEST.exec(content);
    if (request) text = request[1]!;
    else if (!isEnvelope(content)) text = content;
    else return undefined;
  }
  const clean = cleanText(text, max, opts);
  if (clean.length === 0) return undefined;
  return { role: type === 'USER_INPUT' ? 'user' : 'assistant', text: clean };
}

/**
 * O resumo em si, a partir das linhas do transcript NA ORDEM do arquivo.
 *
 * A escolha é deliberadamente burra e reprodutível: o ÚLTIMO pedido do dono
 * mais as ÚLTIMAS `RECAP_ASSISTANT_COUNT` respostas do agente, na ordem em que
 * aconteceram. Duas execuções sobre o mesmo arquivo dão exatamente a mesma
 * string — é o que separa isto de "pedir pro modelo resumir".
 *
 * Devolve `''` quando não sobrou nada aproveitável (transcript só de
 * ferramentas, arquivo vazio, cauda que pegou só metadado).
 */
export function buildRecap(lines: Iterable<string>, lang: Language): string {
  let lastUser: string | undefined;
  const assistants: string[] = [];
  for (const line of lines) {
    const turn = parseRecapLine(line);
    if (!turn) continue;
    if (turn.role === 'user') lastUser = turn.text;
    else {
      assistants.push(turn.text);
      if (assistants.length > RECAP_ASSISTANT_COUNT) assistants.shift();
    }
  }

  const parts: string[] = [];
  if (lastUser) parts.push(`${labelUser(lang)} ${lastUser}`);
  if (assistants.length > 0) parts.push(`${labelAssistant(lang)} ${assistants.join(SEP)}`);
  if (parts.length === 0) return '';
  // Teto FINAL em cima do texto já montado. `sanitizeDisplay` de novo (e não
  // um `slice`) porque é ele que garante o corte sem meio par substituto e a
  // linha única — os rótulos entraram depois da primeira limpeza.
  return sanitizeDisplay(parts.join(SEP), RECAP_MAX_CHARS);
}

/** Por que não houve resumo. Cada um vira um código de erro da rota. */
export type RecapFailure = 'no-resume' | 'transcript-not-found' | 'recap-empty';

/**
 * Sem o caminho do transcript de propósito: o tipo atravessa `Core` até a rota,
 * e caminho de disco (com o nome do usuário do SO dentro) não é contrato de
 * API. Quem precisa do arquivo chama `findTranscript`.
 */
export interface RecapResult {
  text?: string;
  reason?: RecapFailure;
}

/**
 * Lê a CAUDA do arquivo e devolve as linhas completas dela.
 *
 * A primeira linha da fatia quase nunca começa num `\n`, então ela é
 * descartada: meia linha de JSON não parseia, e tentar recuperá-la exigiria
 * ler o arquivo inteiro — que é justamente o que a leitura por cauda evita.
 * Arquivo menor que a janela é lido do começo, e aí nada é descartado.
 */
export async function tailLines(path: string, tailBytes = RECAP_TAIL_BYTES): Promise<string[]> {
  let handle;
  try {
    handle = await open(path, 'r');
  } catch {
    return [];
  }
  try {
    const { size } = await handle.stat();
    const from = Math.max(0, size - tailBytes);
    const length = Math.min(size, tailBytes);
    if (length <= 0) return [];
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buffer, 0, length, from);
    const lines = buffer.subarray(0, bytesRead).toString('utf8').split('\n');
    if (from > 0) lines.shift();
    return lines.filter((line) => line.length > 0);
  } catch {
    return [];
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export interface RecapRequest {
  /** Raiz do Claude Code (`claudeHome()` do módulo de transcripts). */
  home: string;
  /** `cwd` da sessão — é ele que dá o nome da pasta do projeto. */
  cwd: string;
  /** O id que o `--resume` PEDIU. Ausente = não há o que resumir. */
  agentSessionId?: string;
  /** O idioma dos rótulos injetados (spec §13) — `core.language()` de agora. */
  lang: Language;
  /**
   * Quem escreveu o transcript (`session.agent ?? session.hosted?.agent`).
   * `'antigravity'` lê pelo `findAntigravityTranscript`; ausente = Claude.
   */
  agent?: AgentId;
  /** O `transcriptPath` que o hook do Antigravity reportou, se houver. */
  transcriptPath?: string;
}

/**
 * O arquivo do transcript pelo agente: o Antigravity tem o caminho do hook e
 * a raiz própria; o resto (Claude, e sessão sem agente declarado) segue a
 * árvore `projects/` do Claude Code como sempre.
 */
function transcriptOf(
  home: string,
  cwd: string,
  id: string | undefined,
  agent: AgentId | undefined,
  transcriptPath: string | undefined,
): Promise<string | undefined> {
  if (agent === 'antigravity') return findAntigravityTranscript({ transcriptPath, agentSessionId: id });
  return id ? findTranscript(home, cwd, id) : Promise.resolve(undefined);
}

/**
 * O resumo da conversa que o `--resume` não trouxe de volta.
 *
 * Nunca lança: toda falha vira um `reason`, porque quem chama é uma rota que
 * precisa transformar isso num código de erro pro usuário ler — "o transcript
 * daquela conversa não está mais no disco" é uma resposta legítima, não um bug.
 */
export async function readRecap(req: RecapRequest): Promise<RecapResult> {
  const id = req.agentSessionId?.trim();
  if (!id) return { reason: 'no-resume' };
  const path = await transcriptOf(req.home, req.cwd, id, req.agent, req.transcriptPath);
  if (!path) return { reason: 'transcript-not-found' };
  const text = buildRecap(await tailLines(path), req.lang);
  if (text.length === 0) return { reason: 'recap-empty' };
  return { text };
}

/**
 * A última fala do agente NO TURNO ATUAL desta sessão — o texto do
 * `GET /api/sessions/:id/reply` (o `bridge ask`). `undefined` quando não dá
 * pra ler (sem id, sem transcript, nenhuma fala do agente na cauda) ou quando
 * o último pedido do dono ainda não teve fala depois dele (turno que só chamou
 * ferramenta ou deu erro): a fala de um turno anterior não
 * responde ao pedido de agora.
 *
 * O id é o `agentSessionId` (a conversa que o agente está escrevendo AGORA);
 * o `resumeRequested` só cobre a janela antes do primeiro hook devolver o id.
 * Cauda de 256 KB: a última resposta mora no fim do arquivo, e reler 2 MB a
 * cada pedido seria desperdício.
 *
 * No
 * Antigravity o `transcriptPath` do hook basta, mesmo sem id: `agent` aqui é
 * o agente EFETIVO (`session.agent ?? session.hosted?.agent`), que quem chama
 * resolve. O `/reply` pede `{ shape: true }`: a fala vem com a
 * forma, sem o corte de `RECAP_ITEM_MAX` — o teto é a própria cauda.
 */
export async function lastAssistantTextOf(
  home: string,
  session: Pick<Session, 'cwd' | 'agentSessionId' | 'resumeRequested' | 'agent' | 'transcriptPath'>,
  opts: RecapReadOpts = {},
): Promise<string | undefined> {
  const id = (session.agentSessionId ?? session.resumeRequested)?.trim() || undefined;
  const path = await transcriptOf(home, session.cwd, id, session.agent, session.transcriptPath);
  if (!path) return undefined;
  const lines = await tailLines(path, LAST_ASSISTANT_TAIL_BYTES);
  for (let i = lines.length - 1; i >= 0; i--) {
    const turn = parseRecapLine(lines[i]!, LAST_ASSISTANT_TAIL_BYTES, opts);
    if (turn?.role === 'assistant') return turn.text;
    // O pedido do dono veio DEPOIS da última fala: o turno atual
    // ainda não falou nada (só ferramenta, erro). Devolver a fala do turno
    // anterior entregaria ao `bridge ask` a resposta de OUTRA pergunta.
    if (turn?.role === 'user') return undefined;
  }
  return undefined;
}

/**
 * O veredito do `--resume` a partir do payload do primeiro `SessionStart`
 * (dor verificada #3).
 *
 * `undefined` quer dizer "não há o que julgar", e ele sai em dois casos
 * diferentes de propósito:
 *
 * - a sessão não pediu resume nenhum;
 * - o payload não trouxe NEM `session_id` NEM `source`. Chutar `'fresh'` aqui
 *   acenderia a faixa de "o resume falhou" contra um agente que talvez tenha
 *   retomado a conversa perfeitamente — e um alarme falso nesse aviso ensina o
 *   dono a ignorá-lo.
 *
 * O `source` ganha do id quando existe e não é `'resume'`: um `SessionStart`
 * com `source: 'startup'` é o próprio agente dizendo que começou do zero,
 * mesmo que por algum motivo o id coincidisse.
 */
export function resumeOutcomeOf(
  requested: string | undefined,
  payload: { sessionId?: string; source?: string },
): 'ok' | 'fresh' | undefined {
  if (!requested) return undefined;
  const source = payload.source?.trim();
  const sessionId = payload.sessionId?.trim();
  if (source) return source === 'resume' && (!sessionId || sessionId === requested) ? 'ok' : 'fresh';
  if (!sessionId) return undefined;
  return sessionId === requested ? 'ok' : 'fresh';
}
