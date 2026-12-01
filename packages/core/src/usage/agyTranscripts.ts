/**
 * Tokens do Antigravity — o leitor do
 * `transcript_full.jsonl` do `agy` e das duas fontes de contexto dele: o
 * projeto da conversa e o modelo.
 *
 * O formato é outro que o do Claude: um passo por linha (`step_index`,
 * `type`, `created_at`…), e os tokens moram SÓ no `PLANNER_RESPONSE`
 * (`input_tokens`, `output_tokens`, `cache_read_tokens`). A linha não diz o
 * modelo nem o projeto:
 *
 * - modelo (medição M1): o último `<USER_SETTINGS_CHANGE>` ("changed setting
 *   `Model Selection` from X to Y") ANTES da resposta, no `content` de um
 *   `USER_INPUT` — aparece já no step 0. Sem bloco, `antigravity`;
 * - projeto: `conversation_summaries.db` (o `history.jsonl` não grava a
 *   conversa de 1 turno nem a de subagente), com o `history.jsonl` de reserva.
 *
 * O mesmo `.db` dá o ASSUNTO da conversa (`title`): o `agy` não escreve o
 * título no terminal (o OSC só traz o caminho do `agy.exe`), e sem isto a
 * sidebar mostrava só "antigravity".
 *
 * Nada aqui guarda conteúdo de conversa: sai número, nome de modelo, caminho
 * de projeto e o título — este último só pra sessão viva, nunca pro banco.
 */
import Database from 'better-sqlite3';
import { readFileSync, statSync } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeDisplay } from '@bridge/shared';
import { asRecord, asString } from '../adapters/payload.js';
import { isTranscriptPath, readTail, TRANSCRIPT_MAX_BYTES } from '../quota.js';
import { countOrUndefined, MAX_TRANSCRIPT_FILES, type UsageEntry } from './transcripts.js';

/** O modelo quando a conversa não trouxe `<USER_SETTINGS_CHANGE>` nenhum (M1). */
export const AGY_DEFAULT_MODEL = 'antigravity';

/** O SQLite de resumos do `agy`, na raiz do CLI. */
export const AGY_SUMMARIES_DB = 'conversation_summaries.db';

/** Teto do nome do modelo — o mesmo da statusline do Claude (`MAX_MODEL_LABEL`). */
const MAX_MODEL = 60;

/** Teto do caminho de projeto que vai pro banco e pra tela (o `MAX_PATH` do Windows). */
const MAX_PROJECT = 260;

/** Teto do `history.jsonl`: acima disso ele fica de fora, como o transcript grande (BR-08). */
const MAX_HISTORY_BYTES = TRANSCRIPT_MAX_BYTES;

/** O que a linha precisa saber e não carrega. */
export interface AgyLineCtx {
  conversationId: string;
  project: string;
  model: string;
}

/**
 * Uma linha do `transcript_full.jsonl` → `UsageEntry`, ou `undefined`.
 *
 * Só conta `PLANNER_RESPONSE` com pelo menos UM dos três contadores numérico
 * (o passo que não chamou o modelo não traz nenhum) e com `created_at` — sem
 * carimbo não há dia. Os contadores passam pelo mesmo teto do Claude (BU-08).
 * O `agy` não separa escrita de cache: `cacheWrite*` = 0.
 *
 * A chave é `<conversa>:<índice da linha>`: o passo não tem id próprio, e a
 * varredura nunca relê bytes antes do offset — o índice só precisa ser único
 * dentro da passada.
 */
export function parseAgyUsageLine(line: string, index: number, ctx: AgyLineCtx): UsageEntry | undefined {
  if (!line.includes('PLANNER_RESPONSE')) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  const record = asRecord(raw);
  if (asString(record.type) !== 'PLANNER_RESPONSE') return undefined;
  const input = countOrUndefined(record.input_tokens);
  const output = countOrUndefined(record.output_tokens);
  const cacheRead = countOrUndefined(record.cache_read_tokens);
  if (input === undefined && output === undefined && cacheRead === undefined) return undefined;
  const timestamp = asString(record.created_at);
  if (!timestamp) return undefined;
  return {
    key: `${ctx.conversationId}:${index}`,
    timestamp,
    model: ctx.model,
    project: ctx.project,
    input: input ?? 0,
    output: output ?? 0,
    cacheWrite: 0,
    cacheWrite1h: 0,
    cacheRead: cacheRead ?? 0,
  };
}

/**
 * A troca de modelo medida em M1. `[^\n<]` corta no fim da linha e na tag de
 * fechamento; o `from` não-guloso aceita "None" e nomes com espaço.
 */
const MODEL_CHANGE = /changed setting `Model Selection` from [^\n]*? to ([^\n<]+)/g;

/**
 * O modelo que uma linha `USER_INPUT` seleciona, ou `undefined` quando ela não
 * troca de modelo. Várias trocas no mesmo bloco: vale a ÚLTIMA.
 */
export function agyModelChange(line: string): string | undefined {
  if (!line.includes('USER_SETTINGS_CHANGE')) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  const record = asRecord(raw);
  if (asString(record.type) !== 'USER_INPUT') return undefined;
  const content = asString(record.content) ?? '';
  let last: string | undefined;
  for (const m of content.matchAll(MODEL_CHANGE)) last = m[1];
  if (last === undefined) return undefined;
  const model = sanitizeDisplay(last.trim().replace(/\.$/, ''), MAX_MODEL).trim();
  return model && model !== 'None' ? model : undefined;
}

/** `<home>/brain/<id>/.system_generated/logs/transcript_full.jsonl`. */
function transcriptOf(home: string, id: string): string {
  return join(home, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl');
}

/** O id da conversa a partir do caminho do transcript (a pasta em `brain/`). */
export function agyConversationId(transcriptPath: string): string {
  return basename(dirname(dirname(dirname(transcriptPath))));
}

/**
 * Todo `transcript_full.jsonl` sob `<home>/brain/`. Pasta ausente = lista
 * vazia (quem nunca rodou o `agy`); link simbólico é ignorado pelo mesmo
 * motivo do `listTranscripts`. Cede o event loop a cada 500 pastas.
 */
export async function listAgyTranscripts(home: string): Promise<string[]> {
  let dirs;
  try {
    dirs = await readdir(join(home, 'brain'), { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  let seen = 0;
  for (const dir of dirs) {
    if (out.length >= MAX_TRANSCRIPT_FILES) break;
    if (++seen % 500 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    if (!dir.isDirectory() || dir.isSymbolicLink()) continue;
    const path = transcriptOf(home, dir.name);
    try {
      if ((await stat(path)).isFile()) out.push(path);
    } catch {
      // Conversa sem transcript (ainda) — a próxima passada vê.
    }
  }
  return out;
}

/** `file:///C:/x` (às vezes `c%3A`) → `C:\x`; o que não é URI vale como veio. */
function workspacePath(raw: string): string {
  let path = raw.trim();
  if (/^file:/i.test(path)) {
    try {
      path = fileURLToPath(path);
    } catch {
      return '';
    }
  }
  return sanitizeDisplay(path, MAX_PROJECT).trim();
}

/** O primeiro de `workspace_uris` (texto JSON de lista), já como caminho. */
function firstWorkspace(uris: unknown): string {
  const text = asString(uris);
  if (!text) return '';
  try {
    const list: unknown = JSON.parse(text);
    const first = Array.isArray(list) ? asString(list[0]) : undefined;
    return first ? workspacePath(first) : '';
  } catch {
    return '';
  }
}

/**
 * `conversationId` → `workspace` do `history.jsonl` — a fonte de RESERVA (ele
 * não grava a conversa de 1 turno). Linha inválida é ignorada; vale a última
 * linha de cada conversa.
 */
export function agyProjects(home: string): Map<string, string> {
  const map = new Map<string, string>();
  const file = join(home, 'history.jsonl');
  let text: string;
  try {
    if (statSync(file).size > MAX_HISTORY_BYTES) return map;
    text = readFileSync(file, 'utf8');
  } catch {
    return map;
  }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const record = asRecord(JSON.parse(line));
      const id = asString(record.conversationId)?.trim();
      const workspace = workspacePath(asString(record.workspace) ?? '');
      if (id && workspace) map.set(id, workspace);
    } catch {
      // linha quebrada: as outras seguem.
    }
  }
  return map;
}

/** O `.db` de resumos aberto só pra leitura, ou `undefined` (ausente, travado, corrompido). */
function openSummaries(home: string): Database.Database | undefined {
  try {
    return new Database(join(home, AGY_SUMMARIES_DB), { readonly: true, fileMustExist: true });
  } catch {
    return undefined;
  }
}

/** Profundidade máxima da cadeia subagente → pai (um ciclo no `.db` não vira laço). */
const MAX_PARENT_DEPTH = 8;

/**
 * O projeto de cada conversa: o 1º `workspace_uris` do `.db` (uma abertura
 * por chamada — a varredura chama uma vez por passada), o `history.jsonl`
 * onde o `.db` não tem a conversa, e o subagente herdando o projeto do pai
 * (`parent_conversation_id`). Conversa fora dos dois não entra no mapa: quem
 * lê cai no balde "sem projeto".
 */
export function agyConversationProjects(home: string): Map<string, string> {
  const projects = agyProjects(home);
  const db = openSummaries(home);
  if (!db) return projects;
  const parents = new Map<string, string>();
  try {
    const rows = db
      .prepare('SELECT conversation_id AS id, workspace_uris AS uris, parent_conversation_id AS parent FROM conversation_summaries')
      .all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      const id = asString(row.id)?.trim();
      if (!id) continue;
      const workspace = firstWorkspace(row.uris);
      if (workspace) projects.set(id, workspace);
      const parent = asString(row.parent)?.trim();
      if (parent) parents.set(id, parent);
    }
  } catch {
    // Esquema diferente do medido: fica o `history.jsonl`.
  } finally {
    db.close();
  }
  for (const id of parents.keys()) {
    let root = id;
    for (let i = 0; i < MAX_PARENT_DEPTH; i++) {
      const parent = parents.get(root);
      if (!parent) break;
      root = parent;
    }
    const inherited = projects.get(root);
    if (inherited) projects.set(id, inherited);
  }
  return projects;
}

/** O que a varredura precisa lembrar de um transcript entre uma passada e outra. */
export interface AgyFileState {
  model: string;
  /** Quantas linhas já foram lidas — o próximo índice da chave. */
  lines: number;
}

/**
 * Reconstrói o estado de um transcript lido até `upTo` bytes: quantas linhas
 * havia e o último modelo selecionado. Só roda quando o core subiu de novo e
 * o arquivo já tinha offset (o estado vive em memória).
 *
 * casa: lê o prefixo inteiro de uma vez (até `TRANSCRIPT_MAX_BYTES`); acima
 * disso o modelo volta ao default. Se transcript do `agy` desse tamanho
 * aparecer, o upgrade é guardar o modelo em `usage_files` junto do offset.
 */
export async function agyPrefixState(path: string, upTo: number): Promise<AgyFileState> {
  const state: AgyFileState = { model: AGY_DEFAULT_MODEL, lines: 0 };
  if (upTo <= 0 || upTo > TRANSCRIPT_MAX_BYTES) return state;
  let handle;
  try {
    handle = await open(path, 'r');
  } catch {
    return state;
  }
  try {
    const buffer = Buffer.allocUnsafe(upTo);
    const { bytesRead } = await handle.read(buffer, 0, upTo, 0);
    const lines = buffer.subarray(0, bytesRead).toString('utf8').split('\n');
    state.lines = lines.length - 1;
    for (const line of lines) state.model = agyModelChange(line) ?? state.model;
  } catch {
    // Leitura interrompida: fica o default.
  } finally {
    await handle.close().catch(() => undefined);
  }
  return state;
}

/**
 * A linha de contexto da sessão `agy`: o último `PLANNER_RESPONSE` com tokens
 * (`input_tokens + cache_read_tokens`, o que ocupou a janela), o carimbo dele
 * e o modelo do último `<USER_SETTINGS_CHANGE>` anterior a ele.
 *
 * O caminho vem do PAYLOAD do hook, por isso a mesma forma exigida do
 * `contextFromTranscript` (`isTranscriptPath`) e a mesma leitura só da cauda.
 *
 * casa: o modelo só sai se o bloco estiver no último 1 MiB (`readTail`); numa
 * conversa longa ele fica de fora e a linha mostra só o contexto. Upgrade:
 * pegar o modelo do estado da varredura (`AgyFileState`).
 */
export function lastAgyContext(transcriptPath: string): { contextTokens: number; at: number; model?: string } | undefined {
  if (!isTranscriptPath(transcriptPath)) return undefined;
  let text: string;
  try {
    const info = statSync(transcriptPath);
    if (!info.isFile() || info.size > TRANSCRIPT_MAX_BYTES) return undefined;
    text = readTail(transcriptPath, info.size);
  } catch {
    return undefined;
  }
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const entry = parseAgyUsageLine(lines[i]!, i, { conversationId: '', project: '', model: '' });
    if (!entry) continue;
    let model: string | undefined;
    for (let j = i - 1; j >= 0 && model === undefined; j--) model = agyModelChange(lines[j]!);
    const at = Date.parse(entry.timestamp);
    return {
      contextTokens: entry.input + entry.cacheRead,
      at: Number.isFinite(at) ? at : Date.now(),
      ...(model ? { model } : {}),
    };
  }
  return undefined;
}

/** Assinatura do `.db` (+ `-wal`): muda quando o `agy` grava. */
function summariesSignature(file: string): string | undefined {
  try {
    const main = statSync(file);
    let wal = '';
    try {
      const w = statSync(`${file}-wal`);
      wal = `${w.mtimeMs}:${w.size}`;
    } catch {
      // sem WAL
    }
    return `${main.mtimeMs}:${main.size}:${wal}`;
  } catch {
    return undefined;
  }
}

/** Teto do cache de títulos: uma entrada por conversa vista nos hooks. */
const TITLE_CACHE_MAX = 256;
const titleCache = new Map<string, { sig: string; title: string | undefined }>();

/**
 * O assunto da conversa (`conversation_summaries.title`), ou `undefined`
 * quando o `.db` não existe ou o `agy` ainda não gerou o título (ele escreve
 * no fim do 1º turno). Volta CRU: quem grava na sessão
 * (`Sessions.noteAgentTitle`) limpa e corta como faz com o OSC do Claude.
 *
 * Roda em três hooks por turno, então o resultado fica em cache por conversa
 * até o `.db` mudar (assinatura de `mtime`/tamanho do arquivo e do `-wal`).
 */
export function agyConversationTitle(home: string, conversationId: string): string | undefined {
  const file = join(home, AGY_SUMMARIES_DB);
  const sig = summariesSignature(file);
  if (sig === undefined) return undefined;
  const key = `${file}\n${conversationId}`;
  const hit = titleCache.get(key);
  if (hit && hit.sig === sig) return hit.title;
  const db = openSummaries(home);
  if (!db) return undefined;
  let title: string | undefined;
  try {
    const row = db.prepare('SELECT title FROM conversation_summaries WHERE conversation_id = ?').get(conversationId);
    title = asString(asRecord(row).title)?.trim() || undefined;
  } catch {
    title = undefined;
  } finally {
    db.close();
  }
  if (titleCache.size >= TITLE_CACHE_MAX) titleCache.clear();
  titleCache.set(key, { sig, title });
  return title;
}
