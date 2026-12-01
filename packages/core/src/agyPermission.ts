import { randomUUID } from 'node:crypto';
import { QUESTION_LABEL_MAX, isDisplaySafe, sanitizeDisplay } from '@bridge/shared';
import type { PendingQuestion } from './model.js';
import { asString } from './adapters/payload.js';
import {
  agyPermissionAtEnd,
  commandMatchesScreen,
  hasHiddenLines,
  normalizeLine,
  screenLines,
  type AgyDialog,
} from './question.js';

/**
 * 0.22.0 — o diálogo de PERMISSÃO do `agy`, que não dispara hook
 * nenhum: o core o reconhece pela tela e o expõe como
 * pergunta pendente `kind: 'permission'` — o estado "aguardando permissão".
 *
 * O texto da pergunta é o comando que vai rodar:
 * - o comando vem do `PreToolUse` de `run_command` (bloqueante, chega
 *   imediatamente antes do diálogo — M5), guardado por sessão;
 * - ele só vale se for IGUAL, linha a linha, ao que o diálogo mostra
 *   (`commandMatchesScreen`); sem comando guardado ou sem igualdade, vale o
 *   texto da tela.
 *
 * casa: detecção por texto da tela; se o `agy` ganhar hook de permissão, troca
 * por ele.
 */

/** Teto do comando na pergunta. */
export const AGY_COMMAND_MAX = 2000;

/** O comando que o `PreToolUse` de `run_command` anunciou, já limpo (linhas separadas por `\n`). */
export interface AgyCommand {
  command: string;
  summary?: string;
  at: number;
  /**
   * Quantos `PreToolUse` de `run_command` chegaram sem
   * `PostToolUse` até este (ele incluso; quem conta é o core). Com mais de um
   * e a tela cortando o comando com `⋯`, cabeça, rabo e N podem ser os de
   * OUTRO comando pendente: aí o cartão sai só com "Negar".
   */
  runs?: number;
}

/**
 * `toolCall.args` do `run_command` → comando guardável, ou `undefined` (a
 * pergunta sai com o texto da tela). O comando é o que VAI RODAR,
 * então nada dele pode sumir no caminho até a pergunta — o `sanitizeDisplay`
 * apagaria um `ESC ]` com tudo que vem depois (`dir<ESC>]; Remove-Item …`
 * viraria `dir`, e o resto rodaria sem aparecer). Por isso: linha com QUALQUER caractere
 * que o `isDisplaySafe` recusa (C0/C1/DEL/NEL/bidi/largura zero; o tab vira
 * espaço antes) recusa o comando inteiro, e comando com mais de
 * `AGY_COMMAND_MAX` também (cortar esconderia o fim). Sobrando, só se
 * colapsam espaços (a mesma normalização da tela) e somem linhas vazias. A
 * quebra entre as linhas é nossa: a conferência é linha a linha e a pergunta
 * mostra o comando em bloco.
 */
export function agyCommandOf(args: unknown, now: number): AgyCommand | undefined {
  const record = typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : {};
  const raw = asString(record.CommandLine);
  // `\r` solto (sem `\n`) — fora do PowerShell o shell vê UMA linha
  // e a tela/cartão mostrariam duas. Recusa: só "Negar".
  if (!raw || /\r(?!\n)/.test(raw)) return undefined;
  const lines: string[] = [];
  for (const line of raw.split(/\r\n|\n|\r/)) {
    const spaced = line.replace(/\t/g, ' ');
    if (!isDisplaySafe(spaced)) return undefined;
    const clean = normalizeLine(spaced);
    if (clean) lines.push(clean);
  }
  const command = lines.join('\n');
  if (!command || command.length > AGY_COMMAND_MAX) return undefined;
  const summary = sanitizeDisplay(record.toolSummary, QUESTION_LABEL_MAX);
  return { command, ...(summary ? { summary } : {}), at: now };
}

/** Corta em `AGY_COMMAND_MAX` com `…`, sem partir um par substituto (o mesmo cuidado do `sanitizeDisplay`). */
export function cutCommand(text: string): string {
  if (text.length <= AGY_COMMAND_MAX) return text;
  const head = text.slice(0, AGY_COMMAND_MAX - 1);
  const last = head.charCodeAt(head.length - 1);
  return `${last >= 0xd800 && last <= 0xdbff ? head.slice(0, -1) : head}…`;
}

/** O OSC 9 que o `agy` manda quando fica livre (notificações ligadas, medido em 22/10). */
const READY_OSC = /\u001b\]9;Antigravity CLI is ready for input(?:\u0007|\u001b\\)/;

/** O que só existe com um diálogo de permissão chegando: a linha de negar ou o OSC 9 do pedido. */
const DIALOG_HINT = /No, cancel|\u001b\]9;Antigravity CLI needs tool confirmation/;

/** Quanto do fluxo CRU cada sessão guarda: o ANSI do `agy` infla o texto algumas vezes. */
const RAW_TAIL = 16 * 1024;

export interface AgyPermissionWatcherDeps {
  isAgy(id: string): boolean;
  /** O comando do último `PreToolUse` de `run_command` ainda sem `PostToolUse`/`Stop`. */
  command(id: string): AgyCommand | undefined;
  now(): number;
  onOpen(id: string, q: PendingQuestion): void;
  onClose(id: string): void;
  settleMs?: number;
}

interface WatchState {
  buf: string;
  /** As linhas do comando do diálogo aberto (`\n`); `undefined` = fechado. */
  open?: string;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * O detector, alimentado pelo `pty.data` do bus.
 *
 * - Abre quando os três marcadores estão no fim do buffer
 *   (`agyPermissionAtEnd`), uma vez por diálogo.
 * - Fecha quando o diálogo sai do fim e FICA fora por `settleMs` (500 ms):
 *   desvio aceito do "500 ms sem saída nova" — o spinner do `agy`
 *   não para de mandar saída enquanto o comando roda. Voltar ao fim antes do
 *   prazo = segue aberto.
 * - O OSC 9 "is ready for input" com o diálogo fora do fim fecha na hora.
 *   casa: o OSC é procurado por pedaço; cortado entre dois, se perde e quem
 *   fecha é o prazo de 500 ms.
 * - Outro comando no lugar do aberto, sem fechar no meio: fecha e abre o novo.
 *
 * O `onClose` pode chamar `forget` (o core chama em toda resolução): o estado
 * é relido depois dele, então um diálogo novo no mesmo pedaço não se perde.
 */
export function createAgyPermissionWatcher(deps: AgyPermissionWatcherDeps): {
  feed(id: string, data: string): void;
  forget(id: string): void;
} {
  const settleMs = deps.settleMs ?? 500;
  const states = new Map<string, WatchState>();

  function clearTimer(s: WatchState): void {
    if (s.timer) clearTimeout(s.timer);
    s.timer = undefined;
  }

  function question(id: string, shown: AgyDialog): PendingQuestion {
    const stored = deps.command(id);
    // Só o comando anunciado pelo hook E igual ao da tela vira o texto — e,
    // com a tela cortando com `⋯`, só se ele for o ÚNICO `run_command`
    // pendente.
    const ambiguous = (stored?.runs ?? 1) > 1 && hasHiddenLines(shown.command);
    const trusted = stored && !ambiguous && commandMatchesScreen(stored.command, shown.command) ? stored : undefined;
    const text = cutCommand(trusted?.command ?? shown.command.join('\n'));
    return {
      id: randomUUID(),
      agent: 'antigravity',
      kind: 'permission',
      at: deps.now(),
      items: [{ text, ...(trusted?.summary ? { header: trusted.summary } : {}), multi: false, options: [] }],
    };
  }
  return {
    feed(id, data) {
      if (!deps.isAgy(id)) return;
      let s = states.get(id);
      if (!s) {
        s = { buf: '' };
        states.set(id, s);
      }
      s.buf = (s.buf + data).slice(-RAW_TAIL);
      // casa: sem diálogo aberto, só reprocessa (até 16 KB de ANSI) quando o
      // pedaço novo — com uns bytes de antes, pro texto partido entre dois
      // pedaços — traz algo que só o diálogo tem. Aberto, todo pedaço paga,
      // mas aí o `agy` está parado esperando. Upgrade: buffer achatado
      // incremental.
      if (s.open === undefined && !DIALOG_HINT.test(s.buf.slice(-(data.length + 64)))) return;
      const shown = agyPermissionAtEnd(screenLines(s.buf));
      if (shown !== undefined) {
        // A chave é o comando: um redesenho que só mexa nas opções não abre
        // outra pergunta.
        const key = shown.command.join('\n');
        clearTimer(s);
        if (s.open === key) return;
        if (s.open !== undefined) {
          s.open = undefined;
          deps.onClose(id);
          // O `onClose` pode ter esquecido a sessão: o estado volta, com o buffer.
          states.set(id, s);
        }
        s.open = key;
        deps.onOpen(id, question(id, shown));
        return;
      }
      if (s.open === undefined) return;
      if (READY_OSC.test(data)) {
        clearTimer(s);
        s.open = undefined;
        deps.onClose(id);
        return;
      }
      if (s.timer) return;
      const state = s;
      s.timer = setTimeout(() => {
        state.timer = undefined;
        if (states.get(id) !== state || state.open === undefined) return;
        if (agyPermissionAtEnd(screenLines(state.buf)) !== undefined) return;
        state.open = undefined;
        deps.onClose(id);
      }, settleMs);
      s.timer.unref?.();
    },
    forget(id) {
      const s = states.get(id);
      if (s) clearTimer(s);
      states.delete(id);
    },
  };
}
