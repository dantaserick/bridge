/**
 * Um comando, uma função: recebe o cliente já autenticado + os argumentos já
 * separados por `index.ts`, devolve `{ human, json }` — quem decide qual dos
 * dois imprimir é a borda (`--json`), não o comando.
 */
import type {
  HelloState,
  Pane,
  QueuedLaunch,
  Repo,
  Session,
  Workspace,
} from '@bridge/shared';
import { parseEnvironmentId, sanitizeDisplay, t, type Language } from '@bridge/shared';
import type { Client } from './client.js';
import { CliError, resolveInstance } from './client.js';
import { findWorkspace, firstTerminalPane, resolveFocusSessionId } from './resolve.js';
import { cmdWatch } from './watch.js';

/**
 * Substituído em tempo de build pelo `define` do `esbuild.config.mjs` — o
 * `version` do `package.json` deste pacote é a fonte única (fix round 1:
 * antes vivia hardcoded aqui, podendo divergir do `package.json`). O `declare`
 * não gera código nenhum; só a referência abaixo é que o esbuild substitui.
 */
declare const __CLI_VERSION__: string;
/**
 * O `typeof` protege o caminho SEM build: `tsx src/index.ts` (ou um import
 * direto deste módulo num teste) não passa pelo `define` do esbuild, e a
 * referência crua a `__CLI_VERSION__` viraria `ReferenceError` antes de
 * qualquer comando rodar. No bundle o esbuild substitui os dois lados e o
 * `typeof "0.4.0" !== 'undefined'` dobra pra constante.
 */
export const CLI_VERSION = typeof __CLI_VERSION__ !== 'undefined' ? __CLI_VERSION__ : 'dev';

export interface Flags {
  [name: string]: string | boolean | undefined;
}

export interface Ctx {
  client: Client;
  env: NodeJS.ProcessEnv;
  /**
   * O idioma de TODA saída humana deste comando (spec §13), resolvido uma vez
   * na borda (`resolveCliLanguage`). O `--json` não o consulta: aquele caminho
   * é máquina lendo máquina.
   */
  lang: Language;
  /**
   * `usage.showCost` do core — do MESMO `GET /api/config` que trouxe o idioma.
   * Está aqui, e não dentro do `bridge usage`, porque o processo já pagou a
   * chamada: pedir a mesma rota duas vezes pra ler um booleano era o defeito
   * apontado no fix round 1. `true` quando o core não respondeu — o default do
   * produto é MOSTRAR.
   */
  showCost: boolean;
  /**
   * O `--json` da linha de comando. Quase todo comando o ignora — quem
   * escolhe entre o `human` e o `json` do `CommandResult` é a borda —, mas o
   * `bridge ask` imprime ENQUANTO roda (um roteiro leva minutos), e essas
   * linhas têm que sair no formato que a pessoa pediu.
   */
  json: boolean;
}

export interface CommandResult {
  human: string;
  json: unknown;
}

function flagString(flags: Flags, name: string): string | undefined {
  const value = flags[name];
  return typeof value === 'string' ? value : undefined;
}

function flagBool(flags: Flags, name: string): boolean {
  return flags[name] === true || typeof flags[name] === 'string';
}

/**
 * Fix round 1 (minor): flag que nenhum comando declara vira erro em vez de
 * ser ignorada em silêncio — `bridge task new . x --forca` sem isto criaria a
 * tarefa mesmo assim, escondendo o typo de quem digitou. `--json` nunca passa
 * por aqui: o parser já tira ele de `flags` antes de chegar num comando.
 */
function assertKnownFlags(flags: Flags, allowed: string[]): void {
  const known = new Set(allowed);
  for (const name of Object.keys(flags)) {
    if (!known.has(name)) throw new CliError({ key: 'cli.erro.flagDesconhecida', params: { flag: name } });
  }
}

/** `"3s" | "4min" | "2h"` — o "há quanto tempo" da tabela de `bridge list`. */
function humanElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const min = Math.floor(s / 60);
  if (min < 60) return `${min}min`;
  const h = Math.floor(min / 60);
  return `${h}h`;
}

/** Tabela simples alinhada por coluna — sem dependência de terminal nenhuma. */
function table(headers: string[], rows: string[][], lang: Language): string {
  if (rows.length === 0) return t(lang, 'cli.tabela.vazio');
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const line = (cols: string[]): string => cols.map((c, i) => c.padEnd(widths[i] ?? 0)).join('  ');
  return [line(headers), ...rows.map(line)].join('\n');
}

function workspaceName(state: HelloState, workspaceId: string): string {
  return state.layout.workspaces.find((w) => w.id === workspaceId)?.name ?? workspaceId;
}

/** Teto do texto de notificação — o mesmo do `notifySchema` do core (BR-12). */
export const NOTIFY_TEXT_MAX = 2000;

export function truncateNotifyText(text: string): string {
  if (text.length <= NOTIFY_TEXT_MAX) return text;
  let cut = text.slice(0, NOTIFY_TEXT_MAX - 1);
  // O corte por UNIDADE DE CODIGO pode partir um par substituto ao meio (emoji,
  // ideograma fora do BMP): o high surrogate solto vira U+FFFD na tela. Se a
  // ultima unidade for um high surrogate sem par, ela sai.
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return `${cut}…`;
}

export async function cmdNotify(ctx: Ctx, positionals: string[], flags: Flags): Promise<CommandResult> {
  assertKnownFlags(flags, ['session']);
  // Fix round 1: junta os positionals restantes em vez de só `positionals[0]`
  // — sem isso, `bridge notify sem aspas` perdia tudo depois da primeira
  // palavra. Texto que começa com `--` precisa do terminador do parser
  // (`bridge notify -- "--urgente: build quebrou"`), documentado no README.
  const raw = positionals.join(' ');
  if (!raw) throw new CliError({ key: 'cli.uso.notify' });
  // Re-review do BR-12: o core recusa texto acima do teto com 400 (a API crua
  // tem que dizer "não"), mas quem digitou `bridge notify "$(cat log.txt)"`
  // merece a notificação truncada, não um erro. O corte é AQUI, no cliente.
  const text = truncateNotifyText(raw);
  const sessionId = flagString(flags, 'session') ?? ctx.env.BRIDGE_SESSION;
  if (!sessionId) throw new CliError({ key: 'cli.notify.semSessao' });
  await ctx.client.post(`/api/sessions/${encodeURIComponent(sessionId)}/notify`, { text });
  const human =
    text === raw
      ? t(ctx.lang, 'cli.notify.enviada')
      : t(ctx.lang, 'cli.notify.enviadaCortada', { max: NOTIFY_TEXT_MAX });
  return { human, json: { ok: true, sessionId, text, truncated: text !== raw } };
}

export async function cmdList(ctx: Ctx, flags: Flags): Promise<CommandResult> {
  assertKnownFlags(flags, []);
  const state = await ctx.client.get<HelloState>('/api/state');
  const now = Date.now();
  const rows = state.sessions.map((s) => [
    s.id,
    workspaceName(state, s.workspaceId),
    s.state,
    s.detail ?? '',
    humanElapsed(now - s.stateSince),
  ]);
  return {
    human: table(
      [
        t(ctx.lang, 'cli.list.cabecalho.id'),
        t(ctx.lang, 'cli.list.cabecalho.workspace'),
        t(ctx.lang, 'cli.list.cabecalho.estado'),
        t(ctx.lang, 'cli.list.cabecalho.detail'),
        t(ctx.lang, 'cli.list.cabecalho.idade'),
      ],
      rows,
      ctx.lang,
    ),
    json: state.sessions,
  };
}

export async function cmdFocus(ctx: Ctx, positionals: string[], flags: Flags): Promise<CommandResult> {
  assertKnownFlags(flags, []);
  const target = positionals[0];
  if (!target) throw new CliError({ key: 'cli.uso.focus' });
  const state = await ctx.client.get<HelloState>('/api/state');
  const sessionId = resolveFocusSessionId(state, target);
  // `reveal`: o core avisa a UI (`session.reveal`) e a janela principal vai
  // até a sessão — workspace, aba e painel. Sem isso o comando só marcava o
  // foco no core e a tela continuava onde estava.
  await ctx.client.post('/api/focus', { sessionId, windowFocused: true, reveal: true });
  return { human: t(ctx.lang, 'cli.focus.emFoco', { sessionId }), json: { ok: true, sessionId } };
}

/**
 * `--agent agy` é o nome do binário do Antigravity, e é o que a pessoa digita
 * por reflexo; o core só conhece o `AgentId` (`'antigravity'`). Qualquer outro
 * valor passa como veio: quem valida a lista de agentes é o core (o `ask`, que
 * precisa saber o agente ANTES de procurar sessão, confere por conta própria).
 */
export function normalizeAgentFlag(raw: string | undefined): string | undefined {
  return raw !== undefined && raw.toLowerCase() === 'agy' ? 'antigravity' : raw;
}

/** `--split v|h` de `bridge new`/`bridge ask` — recusado ANTES de qualquer chamada, `v` por padrão. */
function splitDir(flags: Flags): 'v' | 'h' {
  const splitArg = flagString(flags, 'split');
  if (splitArg !== undefined && splitArg !== 'v' && splitArg !== 'h') {
    throw new CliError({ key: 'cli.new.splitInvalido', params: { valor: splitArg } });
  }
  return splitArg === 'h' ? 'h' : 'v';
}

/**
 * O workspace onde um comando que CRIA sessão age: o `--workspace` (id ou
 * nome), senão o da sessão de onde o comando saiu (`BRIDGE_SESSION` — um
 * agente pedindo ajuda quer o colega do lado dele, não num projeto alheio),
 * senão o primeiro.
 */
function targetWorkspace(ctx: Ctx, state: HelloState, flags: Flags): Workspace {
  const workspaceArg = flagString(flags, 'workspace');
  if (workspaceArg) return findWorkspace(state, workspaceArg);
  const currentSessionId = ctx.env.BRIDGE_SESSION;
  const current = currentSessionId ? state.sessions.find((s) => s.id === currentSessionId) : undefined;
  const byCurrent = current ? state.layout.workspaces.find((w) => w.id === current.workspaceId) : undefined;
  const fallback = byCurrent ?? state.layout.workspaces[0];
  if (!fallback) throw new CliError({ key: 'cli.new.semWorkspace' });
  return fallback;
}

export async function cmdNew(ctx: Ctx, flags: Flags): Promise<CommandResult> {
  assertKnownFlags(flags, ['agent', 'cwd', 'workspace', 'split', 'env']);

  const dir = splitDir(flags);

  /**
   * Dor verificada #2 — `bridge new --env wsl:Ubuntu`.
   *
   * O ambiente é propriedade do WORKSPACE, então a flag grava nele
   * (`PATCH /api/workspaces/:id`) ANTES de criar a sessão: é o que faz o painel
   * novo já subir dentro da distro. `--env padrao` volta pro shell da
   * configuração global.
   *
   * A recusa acontece aqui, antes de qualquer chamada: um `--env ubunto` que
   * só falhasse no servidor já teria dividido o painel.
   */
  const envArg = flagString(flags, 'env');
  const envIsDefault = envArg !== undefined && ['padrao', 'padrão', 'default', ''].includes(envArg.trim().toLowerCase());
  const environment = envArg !== undefined && !envIsDefault ? parseEnvironmentId(envArg) : undefined;
  if (envArg !== undefined && !envIsDefault && !environment) {
    throw new CliError({ key: 'cli.new.envInvalido', params: { valor: envArg } });
  }

  const state = await ctx.client.get<HelloState>('/api/state');

  const workspace = targetWorkspace(ctx, state, flags);

  /*
   * O ambiente vira propriedade do workspace ANTES do split — a sessão criada
   * logo abaixo tem que nascer nele —, mas o `bridge new` é um comando SÓ: se
   * o split ou a sessão falharem (`claude` fora do PATH da distro, painel
   * ocupado), o workspace não pode ficar com um ambiente novo que o dono nunca
   * viu funcionar. Falhou, volta ao que era.
   */
  const previousEnvironment = workspace.environment ?? null;
  if (envArg !== undefined) {
    await ctx.client.patch<Workspace>(`/api/workspaces/${workspace.id}`, { environment: environment ?? null });
  }

  const agent = normalizeAgentFlag(flagString(flags, 'agent'));
  const cwd = flagString(flags, 'cwd');
  let created: Session | QueuedLaunch;
  let newPane: Pane;
  try {
    const basePane = firstTerminalPane(state, workspace);
    newPane = await ctx.client.post<Pane>(`/api/panes/${basePane.id}/split`, { dir });
    created = await ctx.client.post<Session | QueuedLaunch>('/api/sessions', {
      paneId: newPane.id,
      kind: agent ? 'agent' : 'shell',
      agent,
      cwd,
    });
  } catch (err) {
    if (envArg !== undefined) {
      // Best effort: o erro que o usuário precisa ver é o de cima, não o de
      // uma reversão que também falhou.
      await ctx.client
        .patch<Workspace>(`/api/workspaces/${workspace.id}`, { environment: previousEnvironment })
        .catch(() => undefined);
    }
    throw err;
  }

  const where =
    envArg === undefined
      ? ''
      : t(ctx.lang, 'cli.new.ambiente', {
          ambiente: environment ? envArg : t(ctx.lang, 'cli.new.ambientePadrao'),
        });

  /**
   * Dor verificada #1 — o escalonador pode ter segurado o lançamento (202).
   *
   * O painel JÁ existe (o split aconteceu), então dizer "Sessão … criada"
   * aqui seria mentira: não há sessão nenhuma ainda. O `--json` devolve o
   * `QueuedLaunch` cru, que é o que um script precisa pra decidir se espera ou
   * se chama `POST /api/launcher/launch-now`.
   */
  if ('queued' in created) {
    return {
      human: t(ctx.lang, 'cli.new.enfileirada', {
        posicao: created.position,
        workspace: workspace.name,
        onde: where,
      }),
      json: created,
    };
  }

  return {
    human: t(ctx.lang, 'cli.new.criada', {
      id: created.id,
      tipo: created.kind,
      workspace: workspace.name,
      onde: where,
    }),
    json: created,
  };
}

export async function cmdTaskNew(ctx: Ctx, positionals: string[], flags: Flags): Promise<CommandResult> {
  assertKnownFlags(flags, ['base', 'no-agent', 'agent']);
  const repoArg = positionals[0];
  const name = positionals[1];
  if (!repoArg || !name) throw new CliError({ key: 'cli.uso.taskNew' });

  const repos = await ctx.client.get<Repo[]>('/api/repos');
  const match = repos.find((r) => r.id === repoArg);
  const body: Record<string, unknown> = {
    name,
    base: flagString(flags, 'base'),
    agent: flagBool(flags, 'no-agent') ? undefined : (normalizeAgentFlag(flagString(flags, 'agent')) ?? 'claude'),
  };
  if (match) body.repoId = match.id;
  else body.repoPath = repoArg;

  const created = await ctx.client.post<{ workspace: { id: string; name: string; worktree?: { path: string } } }>(
    '/api/tasks',
    body,
  );
  const path = created.workspace.worktree?.path;
  return {
    human: t(ctx.lang, 'cli.task.criada', {
      nome: created.workspace.name,
      onde: path ? t(ctx.lang, 'cli.task.criadaEm', { caminho: path }) : '',
    }),
    json: created,
  };
}

export async function cmdTaskMerge(ctx: Ctx, positionals: string[], flags: Flags): Promise<CommandResult> {
  assertKnownFlags(flags, ['no-ff']);
  const workspaceArg = positionals[0];
  if (!workspaceArg) throw new CliError({ key: 'cli.uso.taskMerge' });
  const state = await ctx.client.get<HelloState>('/api/state');
  const workspace = findWorkspace(state, workspaceArg);
  const mode = flagBool(flags, 'no-ff') ? 'no-ff' : 'ff-only';
  try {
    const result = await ctx.client.post<{ mode: string; message?: string }>(
      `/api/workspaces/${workspace.id}/merge`,
      { mode },
    );
    return {
      human: t(ctx.lang, 'cli.task.mergeConcluido', {
        modo: result.mode,
        workspace: workspace.name,
        detalhe: result.message ? t(ctx.lang, 'cli.task.mergeDetalhe', { mensagem: result.message }) : '',
      }),
      json: result,
    };
  } catch (err) {
    // `code: 'not-ff'` (409) é o único caso em que a CLI oferece o próximo
    // passo de propósito: é literalmente a flag que falta na linha de
    // comando, não uma decisão que o usuário tenha que ir descobrir em outro
    // lugar. Os outros códigos (`conflict`, `base-not-checked-out`,
    // `base-in-use`, `no-commits`, `invalid-name`, …) já chegam com `error`
    // pt-BR completo do core — repassa como está.
    if (err instanceof CliError && err.code === 'not-ff' && mode === 'ff-only') {
      // O `{erro}` é a frase do CORE, que já veio no idioma certo — quem
      // resolve o idioma da resposta é ele. Aqui só se acrescenta o próximo passo.
      throw new CliError(
        { key: 'cli.task.tenteNoFf', params: { erro: err.message, workspace: workspaceArg } },
        err.exitCode,
        err.code,
      );
    }
    throw err;
  }
}

export async function cmdTaskRm(ctx: Ctx, positionals: string[], flags: Flags): Promise<CommandResult> {
  assertKnownFlags(flags, []);
  const workspaceArg = positionals[0];
  if (!workspaceArg) throw new CliError({ key: 'cli.uso.taskRm' });
  const state = await ctx.client.get<HelloState>('/api/state');
  const workspace = findWorkspace(state, workspaceArg);
  await ctx.client.del(`/api/workspaces/${workspace.id}/worktree`);
  return {
    human: t(ctx.lang, 'cli.task.worktreeRemovido', { workspace: workspace.name }),
    json: { ok: true, workspaceId: workspace.id },
  };
}

/**
 * `bridge resume [paneId]` — sobe de novo, no painel, o agente que rodava ali
 * (`claude --resume <conversa>`). Quem escolhe agente, cwd e conversa é o
 * painel (`lastKind`/`lastAgent`/`lastAgentSessionId`), não a linha de
 * comando: a CLI só diz QUAL painel.
 *
 * Sem argumento vai o literal `current` — o core resolve pela sessão do
 * `X-Bridge-Session` (o comando saiu de dentro de um painel do Bridge) e,
 * fora de uma sessão, pela sessão em foco. Resolver do lado do core evita a
 * CLI ter que adivinhar o painel a partir de um snapshot que já pode estar
 * velho quando o POST chega.
 *
 * **A frase de sucesso pode não aparecer** quando o comando é digitado no
 * shell DO painel que está sendo retomado: o core encerra esse shell pra o
 * agente entrar, e o `bridge` morre junto com o PTY antes de a resposta
 * chegar. Escrever a frase ANTES do POST não resolveria: (a) o texto depende
 * da resposta (a conversa retomada e o painel resolvido), (b) o pedido ainda
 * pode virar 409/422 — a frase seria mentira —, e (c) o scrollback da sessão
 * morta é descartado quando o painel é reaproveitado, então nem o que já
 * tinha sido escrito sobraria na tela. O retorno visível é o painel virando o
 * agente; `bridge resume <outroPaneId>` (de outro painel) imprime normal.
 */
export async function cmdResume(ctx: Ctx, positionals: string[], flags: Flags): Promise<CommandResult> {
  assertKnownFlags(flags, []);
  const paneId = positionals[0] ?? 'current';
  try {
    const session = await ctx.client.post<Session & { resumedFrom: string }>(
      `/api/panes/${encodeURIComponent(paneId)}/resume`,
    );
    const conversa = session.resumedFrom.slice(0, 8);
    return {
      human: t(ctx.lang, 'cli.resume.retomando', { conversa, paneId: session.paneId }),
      json: session,
    };
  } catch (err) {
    // `pane-busy` é o único código que ganha um próximo passo: o painel já
    // está com um AGENTE vivo (shell o core substitui sozinho), e a saída é
    // escolher outro painel. Mesma regra do `not-ff` no `task merge`: código
    // conhecido, dica concreta.
    if (err instanceof CliError && err.code === 'pane-busy') {
      throw new CliError(
        { key: 'cli.resume.outroPainel', params: { erro: err.message } },
        err.exitCode,
        err.code,
      );
    }
    throw err;
  }
}

export async function cmdSend(ctx: Ctx, positionals: string[], flags: Flags): Promise<CommandResult> {
  assertKnownFlags(flags, []);
  const sessionId = positionals[0];
  // Fix round 1: junta o resto dos positionals (igual `notify`) — o texto do
  // painel pode ter espaço sem aspas, e `--` continua liberando texto que
  // começa com `--`.
  const text = positionals.slice(1).join(' ');
  if (!sessionId || positionals.length < 2) throw new CliError({ key: 'cli.uso.send' });
  await ctx.client.post(`/api/sessions/${encodeURIComponent(sessionId)}/input`, { data: `${text}\r` });
  return { human: t(ctx.lang, 'cli.send.enviado'), json: { ok: true } };
}

/**
 * Manda um roteiro pra sessão e espera o `script.finished` DELA pelo
 * `/ws?events=script` — o miolo do `bridge ask`. Erro do POST, socket caído
 * sem o fim e roteiro abortado sobem como `CliError`. Nada do andamento sai na
 * tela: o `ask` só imprime a resposta.
 *
 * `abortOn` (o `ask`): estados da sessão alvo que encerram a
 * espera como roteiro abortado — o mesmo socket passa a ouvir `session.*` além
 * de `script`. `stuck` não termina o roteiro no core (o runner espera o dono
 * responder e o turno acabar), então o roteiro é cancelado daqui; `exited` o
 * core já encerra sozinho, e o DELETE a mais é inócuo.
 */
async function runScriptAndWait(
  ctx: Ctx,
  sessionId: string,
  script: unknown,
  opts: { abortOn?: readonly string[] } = {},
): Promise<{ total: number; steps: number }> {
  const rota = `/api/sessions/${encodeURIComponent(sessionId)}/script`;
  const enviar = (): Promise<{ total: number }> => ctx.client.post<{ total: number }>(rota, script);

  /*
   * Acompanhando, a ORDEM é o socket primeiro e o POST depois (dentro do
   * `onReady`, quando o `hello` já provou que a inscrição está de pé). O
   * contrário perderia o `script.step` de `typing` do passo 0 — que sai junto
   * com o 202 — e, num roteiro curto o bastante, o `script.finished` inteiro:
   * o comando ficaria esperando pra sempre um evento que já passou.
   */
  let total = 0;
  let falhaDoEnvio: unknown;
  let fim: { steps: number; aborted?: string } | undefined;
  let paradaPeloEstado = false;
  const abortOn = opts.abortOn ?? [];
  await cmdWatch(
    // O socket é o mesmo do `bridge watch`, com o filtro do roteiro; a
    // instância vem do ambiente/`instance.json`, como na borda.
    resolveInstance(ctx.env),
    { events: abortOn.length > 0 ? 'script,session' : 'script' },
    ctx.json,
    ctx.lang,
    // A saudação do `watch` ("# ligado em …") é dele, não deste comando: aqui
    // o que interessa é o roteiro. Um socket que cai vira o erro lá embaixo.
    { out: (line) => console.log(line), status: () => undefined },
    {
      onReady: async () => {
        try {
          total = (await enviar()).total;
        } catch (err) {
          // O roteiro nem começou: guarda o erro (o `cmdWatch` não o repassa) e
          // manda fechar o socket — não há o que acompanhar.
          falhaDoEnvio = err;
          return false;
        }
        return true;
      },
      // Nenhum evento vai pra tela (nem no `--json`): ausente, sairia a linha
      // de sempre do `bridge watch`.
      line: () => undefined,
      until: (msg) => {
        // A troca de estado viaja no `session.state` (`id` + `state`), e a
        // morte do processo no `session.exited` — não no `session.updated`,
        // que é só pros outros campos da sessão.
        if ((msg.type === 'session.state' || msg.type === 'session.exited') && abortOn.length > 0) {
          const estado = msg.type === 'session.exited' ? 'exited' : String(msg.state);
          if (msg.id !== sessionId || !abortOn.includes(estado)) return false;
          paradaPeloEstado = true;
          fim = { steps: 0, aborted: estado };
          return true;
        }
        if (msg.type !== 'script.finished' || msg.sessionId !== sessionId) return false;
        fim = { steps: Number(msg.steps), aborted: typeof msg.aborted === 'string' ? msg.aborted : undefined };
        return true;
      },
    },
  );

  if (falhaDoEnvio) throw falhaDoEnvio;
  // Sem isto o roteiro ficaria vivo no core esperando o fim do turno, e o
  // próximo `ask` pra esta sessão levaria 409.
  if (paradaPeloEstado) await ctx.client.del(rota).catch(() => undefined);
  // Socket fechado sem o `script.finished`: o core caiu (ou o `Ctrl+C`
  // desligou o acompanhamento). O roteiro pode até seguir rodando lá dentro —
  // o que esta CLI pode afirmar é só que não viu o fim, e isso não é sucesso.
  if (!fim) throw new CliError({ key: 'cli.watch.coreFechou' });
  if (fim.aborted) {
    throw new CliError({ key: 'cli.ask.abortado', params: { motivo: fim.aborted, passos: fim.steps } });
  }
  return { total, steps: fim.steps };
}

/** Os agentes que o `bridge ask` sabe chamar — `agy` já chega aqui como `antigravity`. */
const ASK_AGENTS: ReadonlySet<string> = new Set(['claude', 'antigravity']);

/** Forma do id que o core dá a uma sessão (`newId('sess')`: prefixo + 6 bytes em hex). */
const SESSION_ID = /^sess_[0-9a-f]{12}$/;

/**
 * Depois do primeiro byte da TUI (`sawOutput`), o `ask` espera a tela PARAR de
 * mudar antes de digitar: o agente recém-aberto ainda está desenhando e engole
 * o que chega nesse meio-tempo. Um atraso fixo de 500 ms bastava pro Claude,
 * mas o agy 1.4.2 leva segundos (login, lista de modelos, aviso de novidade) e
 * comeu o prompt inteiro (medido em 21/10/2026). Quieto = o scrollback com o
 * mesmo tamanho por `ASK_QUIET_MS`; desiste em `ASK_READY_MAX_MS` e digita.
 *
 * casa: compara o TAMANHO do scrollback; num anel cheio o tamanho para de
 * crescer mesmo com a tela mudando — irrelevante num painel recém-aberto.
 */
const ASK_QUIET_MS = 1500;
const ASK_POLL_MS = 250;
const ASK_READY_MAX_MS = 30_000;

async function waitQuietScreen(ctx: Ctx, sessionId: string): Promise<void> {
  const deadline = Date.now() + ASK_READY_MAX_MS;
  let last = -1;
  let since = Date.now();
  while (Date.now() < deadline) {
    const { data } = await ctx.client.get<{ data: string }>(`/api/sessions/${sessionId}/scrollback`);
    if (data.length !== last) {
      last = data.length;
      since = Date.now();
    } else if (Date.now() - since >= ASK_QUIET_MS) {
      return;
    }
    await new Promise((res) => setTimeout(res, ASK_POLL_MS));
  }
}

/**
 * Marca (`Session.tag`) da sessão que um `bridge ask` abriu — o painel do
 * revisor. É a ÚNICA que o `ask` seguinte reaproveita: uma sessão
 * do mesmo agente sem a marca é a conversa de trabalho do dono, e mandar o
 * prompt pra ela misturaria a revisão no meio do contexto dele.
 */
const ASK_TAG = 'bridge-ask';

/** O que `GET /api/sessions/:id/reply` devolve. */
interface AskReply {
  sessionId: string;
  agent: string | null;
  state: string;
  text: string | null;
}

/**
 * Texto de OUTRO modelo indo pro terminal: cada linha passa pelo
 * `sanitizeDisplay` (escape, controle e caractere de formato saem), mas as
 * quebras de linha ficam — a resposta de um revisor é em parágrafos e lista,
 * e achatá-la numa linha só a tornaria ilegível. E os espaços também ficam
 * (`keepSpaces`): quem lê é outro agente que vai AGIR sobre o
 * código, e `+        return x` de um diff, uma tabela alinhada ou um
 * diagrama ASCII não podem chegar desmontados. A linha vai inteira pro
 * `sanitizeDisplay` — partir antes nos espaços quebraria uma OSC com espaço no
 * título, que aí escaparia da limpeza.
 */
function replyForTerminal(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => sanitizeDisplay(line, Number.MAX_SAFE_INTEGER, { keepSpaces: true }))
    .join('\n');
}

/**
 * Abre uma sessão `agent` nova ao lado do chamador e só devolve o id quando
 * ela já está pronta pra receber texto: o primeiro byte da TUI
 * (`sawOutput`) e depois a tela quieta (`waitQuietScreen`).
 *
 * O socket (`?events=session`) é aberto ANTES do split, pelo mesmo motivo do
 * envio do roteiro: o `session.created`/`session.updated` pode sair antes de a
 * resposta HTTP do `POST /api/sessions` chegar aqui. Os eventos são casados
 * pelo PAINEL novo — é o único dado conhecido antes da sessão existir, que é o
 * caso do lançamento enfileirado (202 do escalonador → `launch-now`).
 */
async function openAskSession(
  ctx: Ctx,
  state: HelloState,
  workspace: Workspace,
  agent: string,
  dir: 'v' | 'h',
): Promise<string> {
  // O painel dividido é o do chamador quando ele está neste workspace: o
  // colega abre do lado de quem pediu. Fora dele, o primeiro painel do workspace.
  const caller = state.sessions.find((s) => s.id === ctx.env.BRIDGE_SESSION);
  const basePaneId =
    caller && caller.workspaceId === workspace.id ? caller.paneId : firstTerminalPane(state, workspace).id;

  let paneId: string | undefined;
  let sessionId: string | undefined;
  let pronta = false;
  let morreu = false;
  let falha: unknown;
  /**
   * `true` encerra a espera: o primeiro byte (`sawOutput`, que chega num
   * `session.updated`) ou a sessão já nascida morta (o snapshot do POST).
   */
  const chegou = (s: Session): boolean => {
    if (s.paneId !== paneId) return false;
    sessionId = s.id;
    morreu = s.state === 'exited';
    pronta = s.sawOutput === true || morreu;
    return pronta;
  };
  /**
   * A morte NÃO vem num `session.updated`: o core a emite como
   * `session.exited { id }` (`Sessions.exited`), e um `SessionEnd` de hook
   * pode trocar o estado por `session.state { id, state: 'exited' }`. Sem
   * ouvir os dois, um agente que morre antes de falar deixava a espera
   * pendurada pra sempre. Casa pelo id, que o `session.created` (ou a
   * resposta do POST) já deu — esses eventos não trazem o painel.
   */
  const morreuAgora = (msg: Record<string, unknown>): boolean => {
    const morte = msg.type === 'session.exited' || (msg.type === 'session.state' && msg.state === 'exited');
    if (!morte || sessionId === undefined || msg.id !== sessionId) return false;
    morreu = true;
    pronta = true;
    return true;
  };

  await cmdWatch(
    resolveInstance(ctx.env),
    { events: 'session' },
    false,
    ctx.lang,
    { out: () => undefined, status: () => undefined },
    {
      onReady: async () => {
        try {
          const pane = await ctx.client.post<Pane>(`/api/panes/${basePaneId}/split`, { dir });
          paneId = pane.id;
          const created = await ctx.client.post<Session | QueuedLaunch>('/api/sessions', {
            paneId,
            kind: 'agent',
            agent,
            // "O painel do revisor": a marca é o que o PRÓXIMO `ask` procura
            // pra reaproveitar este painel em vez de abrir outro.
            tag: ASK_TAG,
          });
          if ('queued' in created) {
            // O `ask` é um pedido explícito de agora: furar a fila do
            // escalonador UMA vez é o que o botão "Lançar agora" da UI faz.
            await ctx.client.post('/api/launcher/launch-now', { id: created.id });
            return true;
          }
          // O evento pode ter chegado antes desta resposta; o snapshot dela vale igual.
          return !(pronta || chegou(created));
        } catch (err) {
          falha = err;
          return false;
        }
      },
      line: () => undefined,
      until: (msg) => {
        if (morreuAgora(msg)) return true;
        if (msg.type !== 'session.created' && msg.type !== 'session.updated') return false;
        const s = msg.session as Session | undefined;
        return s !== undefined && chegou(s);
      },
    },
  );

  if (falha) throw falha;
  if (!pronta || !sessionId) throw new CliError({ key: 'cli.watch.coreFechou' });
  // Morta antes de falar: a mesma saída do `ask` que vê a sessão morrer no
  // meio da espera — sem roteiro, sem resposta.
  if (morreu) throw new CliError({ key: 'cli.ask.abortado', params: { motivo: 'exited', passos: 0 } });
  await waitQuietScreen(ctx, sessionId);
  return sessionId;
}

/**
 * `bridge ask [--agent <claude|antigravity|agy>] [--session <id>] [--new]
 * [--workspace <ws>] [--split v|h] [<sessionId>] <prompt...>` — um agente
 * pedindo revisão a OUTRO e esperando a resposta, de dentro do próprio turno.
 *
 * Alvo explícito (`--session` ou um positional com forma de id de sessão) é
 * usado como está. Com `--agent`, reaproveita SÓ o painel do revisor que um
 * `ask` anterior abriu (`kind: 'agent'` com `tag: 'bridge-ask'`, livre em
 * `idle`/`done`, no workspace, nunca o chamador) — nem a conversa do dono,
 * nem um shell hospedando o agente —, e abre uma nova (split +
 * create, já marcada) quando não há, ou com `--new`. O prompt vai como um
 * roteiro de um passo com `waitFor: 'idle'` (aceita `done` E `idle`: um turno
 * cancelado no agy fecha em `idle`), que é o que dá a espera síncrona; a
 * sessão indo a `stuck`/`exited` no meio encerra com erro. Depois
 * a resposta vem do `GET /api/sessions/:id/reply`, com a forma.
 */
export async function cmdAsk(ctx: Ctx, positionals: string[], flags: Flags): Promise<CommandResult> {
  assertKnownFlags(flags, ['agent', 'session', 'new', 'workspace', 'split']);
  const dir = splitDir(flags);

  // `--agent` sem valor é erro de uso, não um agente chamado "". A caixa não
  // importa (`Claude`, `AGY`): o que vai pro core é sempre o `AgentId`.
  if (flags.agent === true) throw new CliError({ key: 'cli.uso.ask' });
  const agentRaw = flagString(flags, 'agent');
  const agent = agentRaw === undefined ? undefined : normalizeAgentFlag(agentRaw.toLowerCase());
  if (agentRaw !== undefined && (agent === undefined || !ASK_AGENTS.has(agent))) {
    throw new CliError({ key: 'cli.ask.agenteInvalido', params: { valor: agentRaw } });
  }

  let target = flagString(flags, 'session');
  let rest = positionals;
  if (target === undefined && positionals[0] !== undefined && SESSION_ID.test(positionals[0])) {
    target = positionals[0];
    rest = positionals.slice(1);
  }
  if (target === undefined && agent === undefined) throw new CliError({ key: 'cli.uso.ask' });

  // Uma linha só (cada quebra seria um Enter na TUI, e o schema do roteiro
  // recusa `\r`/`\n`) e sem controle nenhum — a mesma limpeza do texto que vai
  // pra tela serve pro texto que vai pro PTY. Sem teto aqui: o do core (4000)
  // responde com 400, em vez de um corte silencioso do que a pessoa pediu.
  const limpo = sanitizeDisplay(rest.join(' '), Number.MAX_SAFE_INTEGER);
  if (!limpo) throw new CliError({ key: 'cli.ask.semPrompt' });
  // No Claude Code um `!` no começo do prompt liga o modo bash: o texto viraria
  // comando de shell em vez de pedido. O espaço na frente desarma.
  const prompt = limpo.startsWith('!') ? ` ${limpo}` : limpo;

  let sessionId = target;
  if (sessionId === undefined && agent !== undefined) {
    const state = await ctx.client.get<HelloState>('/api/state');
    const workspace = targetWorkspace(ctx, state, flags);
    const livre = flagBool(flags, 'new')
      ? undefined
      : state.sessions.find(
          (s) =>
            s.kind === 'agent' &&
            s.tag === ASK_TAG &&
            s.agent === agent &&
            s.workspaceId === workspace.id &&
            s.id !== ctx.env.BRIDGE_SESSION &&
            (s.state === 'idle' || s.state === 'done'),
        );
    // casa: `Ctrl+C` durante o `openAskSession` só fecha o socket — o painel
    // dividido e a sessão criada ficam (aceito: é um colega
    // aberto à toa, não perda de nada; o dono fecha o painel).
    sessionId = livre?.id ?? (await openAskSession(ctx, state, workspace, agent, dir));
  }
  if (sessionId === undefined) throw new CliError({ key: 'cli.uso.ask' });

  /*
   * `Ctrl+C` no meio da espera: o `cmdWatch` fecha o socket sozinho, mas o
   * roteiro continuaria vivo no core — e o próximo `ask` pra esta sessão
   * levaria 409. O handler cancela o roteiro lá e existe SÓ durante a espera
   * (`SIGTERM` também: é o mesmo "pare", vindo de quem matou o processo).
   */
  const rotaScript = `/api/sessions/${encodeURIComponent(sessionId)}/script`;
  let interrompido = false;
  const cancelar = (): void => {
    interrompido = true;
    void ctx.client.del(rotaScript).catch(() => undefined);
  };
  process.on('SIGINT', cancelar);
  process.on('SIGTERM', cancelar);
  try {
    await runScriptAndWait(
      ctx,
      sessionId,
      { version: 1, steps: [{ prompt, typingMs: 0, pauseMs: 0, waitFor: 'idle' }] },
      { abortOn: ['stuck', 'exited'] },
    );
  } catch (err) {
    if (interrompido) throw new CliError({ key: 'cli.ask.abortado', params: { motivo: 'cancelled', passos: 0 } });
    throw err;
  } finally {
    process.off('SIGINT', cancelar);
    process.off('SIGTERM', cancelar);
  }

  const reply = await ctx.client.get<AskReply>(`/api/sessions/${encodeURIComponent(sessionId)}/reply`);
  const human =
    typeof reply.text !== 'string'
      ? t(ctx.lang, 'cli.ask.semResposta', { sessionId })
      : t(ctx.lang, 'cli.ask.cabecalho', {
          sessionId,
          agent: sanitizeDisplay(reply.agent ?? agent ?? '?'),
          texto: replyForTerminal(reply.text),
        });
  return { human, json: reply };
}

export async function cmdStatus(ctx: Ctx, flags: Flags): Promise<CommandResult> {
  assertKnownFlags(flags, []);
  const state = await ctx.client.get<HelloState>('/api/state');
  const port = ctx.client.port;
  return {
    human: t(ctx.lang, 'cli.status.ativo', {
      porta: port,
      sessoes: state.sessions.length,
      versao: state.version ?? CLI_VERSION,
    }),
    json: { alive: true, port, sessions: state.sessions.length, version: state.version ?? CLI_VERSION },
  };
}
