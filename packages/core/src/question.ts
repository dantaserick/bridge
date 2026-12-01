import { randomUUID } from 'node:crypto';
import {
  QUESTION_DESC_MAX,
  QUESTION_LABEL_MAX,
  QUESTION_MAX_ITEMS,
  QUESTION_MAX_OPTIONS,
  QUESTION_TEXT_MAX,
  sanitizeDisplay,
} from '@bridge/shared';
import type { AgentId, PendingQuestion, PendingQuestionItem, PendingQuestionOption } from './model.js';
import { asRecord } from './adapters/payload.js';

/**
 * 0.22.0 — a pergunta de múltipla escolha que o agente abriu no TUI
 * (`AskUserQuestion` do Claude, `ask_question` do `agy`), exposta como ESTADO
 * da sessão ("aguardando você"). Formatos de entrada MEDIDOS em
 * `medicoes.md` §M2 (22/10/2026).
 *
 * A pergunta só sai daqui quando dá pra espelhá-la 1:1 com o que o TUI
 * mostra: um item descartado no meio (ou a 5ª pergunta cortada) mostraria
 * uma pergunta que não é a da tela. Nesses casos a função devolve
 * `undefined` e a pergunta fica só no terminal.
 */

/** Um item já normalizado da entrada crua, antes da sanitização. */
interface RawItem {
  text: unknown;
  header?: unknown;
  /** Ausente = `false`; presente e não-boolean recusa a pergunta (a forma das teclas depende dele). */
  multi: unknown;
  options: Array<{ label: unknown; description?: unknown }>;
}

/**
 * Monta a pergunta, ou `undefined` se ela não puder ser espelhada (ver o
 * cabeçalho do arquivo). Opção a mais (além de `QUESTION_MAX_OPTIONS`) é
 * cortada, e só ela: as 8 primeiras são as que o TUI mostra primeiro.
 */
function build(agent: AgentId, raw: RawItem[] | undefined, now: number): PendingQuestion | undefined {
  if (!raw || raw.length === 0 || raw.length > QUESTION_MAX_ITEMS) return undefined;
  const items: PendingQuestionItem[] = [];
  for (const r of raw) {
    if (typeof r.text !== 'string' || r.options.length < 2) return undefined;
    const multi = r.multi ?? false;
    if (typeof multi !== 'boolean') return undefined;
    const options: PendingQuestionOption[] = [];
    for (const o of r.options.slice(0, QUESTION_MAX_OPTIONS)) {
      if (typeof o.label !== 'string') return undefined;
      const description = sanitizeDisplay(o.description, QUESTION_DESC_MAX);
      options.push({ label: sanitizeDisplay(o.label, QUESTION_LABEL_MAX), ...(description ? { description } : {}) });
    }
    const header = sanitizeDisplay(r.header, QUESTION_LABEL_MAX);
    items.push({ text: sanitizeDisplay(r.text, QUESTION_TEXT_MAX), ...(header ? { header } : {}), multi, options });
  }
  return { id: randomUUID(), agent, kind: 'choice', items, at: now };
}

function questionsOf(input: unknown): unknown[] | undefined {
  const questions = asRecord(input).questions;
  return Array.isArray(questions) ? questions : undefined;
}

/**
 * `tool_input` do `AskUserQuestion` (PreToolUse ou PermissionRequest):
 * `{ questions: [{ question, header?, multiSelect, options: [{ label, description? }] }] }`.
 * "Type something" e "Chat about this", que o TUI acrescenta, não vêm no
 * payload e não viram opção.
 */
export function questionFromClaude(toolInput: unknown, now: number): PendingQuestion | undefined {
  const raw = questionsOf(toolInput)?.map((q): RawItem => {
    const r = asRecord(q);
    const options = Array.isArray(r.options)
      ? r.options.map((o) => ({ label: asRecord(o).label, description: asRecord(o).description }))
      : [];
    return { text: r.question, header: r.header, multi: r.multiSelect, options };
  });
  return build('claude', raw, now);
}

/**
 * `toolCall.args` do `ask_question` (M2):
 * `{ questions: [{ question, options: string[], is_multi_select? }] }` — sem
 * descrição, e sem o "Write-in" que o TUI põe no fim (ele não vira botão).
 */
export function questionFromAgy(args: unknown, now: number): PendingQuestion | undefined {
  const raw = questionsOf(args)?.map((q): RawItem => {
    const r = asRecord(q);
    const options = Array.isArray(r.options) ? r.options.map((label: unknown) => ({ label })) : [];
    return { text: r.question, multi: r.is_multi_select, options };
  });
  return build('antigravity', raw, now);
}

/** A mesma pergunta (o PermissionRequest repete a do PreToolUse): mantém o `id` da primeira. */
export function sameQuestion(a: PendingQuestion, b: PendingQuestion): boolean {
  return a.agent === b.agent && a.kind === b.kind && JSON.stringify(a.items) === JSON.stringify(b.items);
}

/** O nome da ferramenta que abre a pergunta, por agente — o `PostToolUse` dela é que limpa. */
export const QUESTION_TOOL: Partial<Record<AgentId, string>> = { claude: 'AskUserQuestion', antigravity: 'ask_question' };

/**
 * O `PostToolUse` desta ferramenta deixa a pergunta pendente de pé? Só quando
 * é OUTRA ferramenta, com nome conhecido, e a pendente é de escolha. Sem nome,
 * limpa: na dúvida, "aguardando você" sumindo cedo é melhor que preso.
 */
export function keepsQuestion(pending: PendingQuestion | undefined, tool: string | undefined): boolean {
  if (!pending || pending.kind !== 'choice' || tool === undefined) return false;
  return tool !== QUESTION_TOOL[pending.agent];
}

/** Quanto do fim do terminal a leitura de tela olha (texto já sem ANSI). */
export const SCREEN_TAIL_CHARS = 4096;

/**
 * Até onde a âncora do diálogo pode estar do fim da tela, em caracteres sem
 * espaço. Nas telas medidas o rodapé é a última coisa ou só tem a
 * linha de status atrás (`agy`, ~35): o diálogo já respondido continua no
 * fluxo de bytes até saída nova empurrá-lo, e a distância do fim é o que o
 * distingue do aberto.
 */
export const FOOTER_MAX_FROM_END = 256;

/**
 * O fim do terminal como TEXTO comparável: o "avança N colunas" (CSI `C`),
 * que o Claude usa no lugar de espaço, vira espaço; o resto do ANSI sai pelo
 * `sanitizeDisplay` (que também troca quebra de linha por espaço); e todo
 * espaço some, porque o TUI quebra o texto em linhas e indenta onde quer.
 */
function flatten(raw: string): string {
  const spaced = raw.replace(/\u001b\[(\d*)C/g, (_m, n: string) => ' '.repeat(Math.min(Number(n || 1), 200)));
  return sanitizeDisplay(spaced, Number.MAX_SAFE_INTEGER).replace(/\s+/g, '');
}

/** O que o Claude imprime quando o dono cancela a pergunta no desktop (Esc), achatado. Nenhum hook chega. */
export const CLAUDE_DECLINED = 'Userdeclinedtoanswerquestions';

/** O pedaço de saída do PTY traz o "User declined to answer questions" do Claude? */
export function claudeDeclinedIn(chunk: string): boolean {
  return flatten(chunk).includes(CLAUDE_DECLINED);
}

/**
 * Os marcadores do diálogo de PERMISSÃO do `agy` (M5), no texto de LINHAS
 * (`screenLines`: espaços colapsados). A tela: `Requesting permission for:` /
 * comando / `Run this command?` / `> 1. Yes, run command` … `4. No, cancel` /
 * `↑/↓ Navigate · tab Amend · ctrl+g …`.
 */
export const AGY_PERMISSION = {
  request: 'Requesting permission for:',
  run: 'Run this command?',
  cancel: '4. No, cancel',
  /** O que o `agy` imprime quando o dono nega (`'4'`). */
  declined: 'User declined the tool call',
} as const;

/** Uma linha comparável: espaços colapsados em um (nunca removidos) e as pontas aparadas. */
export function normalizeLine(line: string): string {
  return line.replace(/\s+/g, ' ').trim();
}

/**
 * O fim do terminal como LINHAS de texto: posicionamento
 * de cursor (CSI `H`, que o `agy` usa pra pular de linha no redesenho) e as
 * quebras viram `\n`; o "avança N colunas" vira espaço; o resto do ANSI sai
 * pelo `sanitizeDisplay`, linha a linha; linha vazia some.
 *
 * casa: é o FLUXO de bytes, não a tela emulada. Se o `agy` passar a redesenhar
 * o diálogo por diff (só a linha que muda, sem reemitir os marcadores), o
 * detector deixa de ver o diálogo — o estado "aguardando permissão" não
 * acende. Upgrade: emular o grid do terminal no core.
 */
export function screenLines(raw: string): string {
  return raw
    .slice(-SCREEN_TAIL_CHARS * 8)
    .replace(/\u001b\[\d*(?:;\d*)?[Hf]/g, '\n')
    .replace(/\u001b\[(\d*)C/g, (_m, n: string) => ' '.repeat(Math.min(Number(n || 1), 200)))
    .split(/\r\n|\n|\r/)
    .map((line) => normalizeLine(sanitizeDisplay(line, Number.MAX_SAFE_INTEGER)))
    .filter(Boolean)
    .join('\n');
}

/** O diálogo de permissão lido da tela: as linhas do comando. */
export interface AgyDialog {
  command: string[];
}

/**
 * O ÚLTIMO diálogo de permissão do `agy` no fim do texto de linhas
 * (`screenLines`): devolve as linhas do comando que ele mostra (não vazias),
 * ou `undefined`.
 *
 * A âncora — a linha `4. No, cancel`, com `Run this command?` e
 * `Requesting permission for:` antes dela — tem de estar a até
 * `FOOTER_MAX_FROM_END` caracteres (sem espaço) do fim: o scrollback é fluxo
 * de bytes, e o diálogo já respondido continua nos últimos 4 KB até saída
 * nova empurrá-lo. O diálogo começa DEPOIS da âncora anterior: um redesenho
 * parcial, sem o próprio `Requesting permission for:`, nunca pega o do
 * diálogo velho. A frase de "negado" depois da âncora derruba.
 */
export function agyPermissionAtEnd(text: string): AgyDialog | undefined {
  const P = AGY_PERMISSION;
  const at = text.lastIndexOf(P.cancel);
  if (at < 0) return undefined;
  const after = text.slice(at + P.cancel.length);
  if (after.replace(/\s+/g, '').length > FOOTER_MAX_FROM_END || after.includes(P.declined)) return undefined;
  const previous = at > 0 ? text.lastIndexOf(P.cancel, at - 1) : -1;
  const start = previous < 0 ? 0 : previous + P.cancel.length;
  const run = text.lastIndexOf(P.run, at);
  if (run < start) return undefined;
  const request = text.lastIndexOf(P.request, run);
  if (request < start) return undefined;
  const command = text
    .slice(request + P.request.length, run)
    .split('\n')
    .map(normalizeLine)
    .filter(Boolean);
  if (command.length === 0) return undefined;
  return { command };
}

/** A linha com que o `agy` corta comando multilinha: `⋯ (N lines hidden)`. */
const HIDDEN_LINES = /^⋯ \((\d+) lines? hidden\)$/;

/** A tela escondeu linhas do comando (`⋯ (N lines hidden)`)? */
export function hasHiddenLines(shown: readonly string[]): boolean {
  return shown.some((l) => HIDDEN_LINES.test(l));
}

/**
 * O comando que a tela mostra (`shown`, linhas já normalizadas) é o comando
 * anunciado pelo hook (`command`, linhas separadas por `\n`)? Ancorado:
 * - sem `⋯ (N lines hidden)`: igualdade total, linha a linha;
 * - com ele: as linhas antes são as PRIMEIRAS do comando, as depois são as
 *   ÚLTIMAS, e as escondidas somam exatamente N;
 * - qualquer outra coisa (`…` de corte, linha quebrada pela largura): não casa.
 *
 * casa: comando longo que o `agy` quebre em várias linhas de tela não casa —
 * a pergunta sai com o texto da tela. Upgrade: medir a quebra do `agy` e
 * comparar ignorando as quebras de largura.
 */
export function commandMatchesScreen(command: string, shown: string[]): boolean {
  const lines = command.split('\n').map(normalizeLine).filter(Boolean);
  if (lines.length === 0 || shown.length === 0) return false;
  if (lines.length === shown.length && lines.every((l, i) => l === shown[i])) return true;
  const h = shown.findIndex((l) => HIDDEN_LINES.test(l));
  if (h < 1) return false;
  const hidden = Number(HIDDEN_LINES.exec(shown[h]!)![1]);
  const head = shown.slice(0, h);
  const tail = shown.slice(h + 1);
  if (tail.some((l) => HIDDEN_LINES.test(l))) return false;
  if (head.length + hidden + tail.length !== lines.length) return false;
  return head.every((l, i) => l === lines[i]) && tail.every((l, i) => l === lines[lines.length - tail.length + i]);
}

/**
 * As respostas que o PRÓPRIO terminal da UI manda pelo `input` do `/ws`, sem
 * o dono tocar em nada: foco (`ESC[I`/`ESC[O` — o ConPTY liga o modo 1004 em
 * toda sessão, então cada troca de foco da janela gera um par), CPR
 * (`ESC[n;mR`), DSR (`ESC[0n`), DA1/DA2/DA3 (`ESC[?…c`, `ESC[>…c`, `ESC[=…c`),
 * DECRPM (`ESC[?…$y`), relatórios de janela (`ESC[…t`), e as respostas OSC
 * (cor de fundo/frente) e DCS (XTVERSION, DECRQSS).
 */
const TERMINAL_REPORT =
  /^(?:\x1b\[[IO]|\x1b\[\d+;\d+R|\x1b\[\d*n|\x1b\[[?>=][\d;]*c|\x1b\[\??[\d;]*\$y|\x1b\[\d+(?:;\d+)*t|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\)+$/;

/**
 * A entrada é SÓ relatório do terminal — não é o dono mexendo no diálogo.
 * Qualquer outra coisa na mesma mensagem (uma tecla, um colar) é o dono.
 *
 * casa: o `Ctrl/Shift+F3` do xterm (`ESC[1;5R`) tem a forma exata de um CPR e
 * passa como relatório. Separar exigiria saber se houve um `ESC[6n` pendente;
 * só vale se aparecer no uso.
 */
function isTerminalReport(data: string): boolean {
  return TERMINAL_REPORT.test(data);
}

/**
 * Movimento de mouse SGR (modo 1003 + 1006) SEM botão: bit 32 (movimento) com
 * botão 3 (nenhum), e Shift/Meta/Ctrl (4/8/16) à vontade — 35, 39, 43, 51….
 */
const SGR_MOUSE = /\x1b\[<(\d+);\d+;\d+([Mm])/g;

/**
 * Esta entrada do terminal deixa a pergunta pendente de pé? Só
 * quando é FEITA de relatório do terminal (foco `ESC[I`/`ESC[O`, CPR, DA…;
 * `isTerminalReport`) e de mouse andando sem botão — nada disso mexe no
 * diálogo. Tecla, clique (escolhe opção), soltura, arrasto e roda: é o dono
 * agindo, e a tela deixa de ser a da pergunta.
 */
export function inputKeepsQuestion(data: string): boolean {
  const rest = data.replace(SGR_MOUSE, (m, b: string, end: string) => (end === 'M' && (Number(b) & ~28) === 35 ? '' : m));
  return rest === '' || isTerminalReport(rest);
}
