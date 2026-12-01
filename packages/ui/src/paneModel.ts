/**
 * O que o painel decide sem desenhar: o que o painel VAZIO oferece de clique e
 * qual detalhe vai no cabeçalho. Está fora do `Pane.tsx` de propósito — são
 * decisões de produto (rótulo, tooltip, ordem, o "no shell" da hospedeira) e
 * são testadas direto, sem montar o React nem o xterm que o componente
 * arrasta junto.
 */
import type { AgentId, Keybindings, Language, LauncherStatus, Session, Tab } from '@bridge/shared';
import type { PopoverItem } from './components/sidebar/PopoverMenu.js';
import { tUi } from './i18n.js';
import { agentDisplayName, agentShortcut } from './restore.js';
import { hostedDetail } from './sidebarModel.js';

export type EmptyPaneActionId = 'shell' | 'claude' | 'antigravity' | 'close';

export interface EmptyPaneAction {
  id: EmptyPaneActionId;
  label: string;
  /** Tooltip: o que o botão faz + o atalho equivalente (ou por que está fora do ar). */
  title: string;
  /** Fora do ar por decisão do modelo (painel na fila), não pelo "nascendo". */
  disabled?: boolean;
}

/**
 * Os botões abaixo das dicas do painel vazio. A ordem é a do custo: o shell
 * (que o `Enter` também abre) primeiro, os agentes no meio (Claude Code, depois
 * o Antigravity), fechar o painel por último.
 *
 * `queuePosition`: o painel tem um agente
 * ENFILEIRADO no escalonador. O core recusa QUALQUER sessão nele (409
 * `pane-busy`, ver `createSession`), então shell e Claude Code saem do ar com
 * o motivo no tooltip — um botão ativo que só sabe falhar lê como bug. Fechar
 * continua: é o jeito de desistir, e o core tira o pendente da fila junto.
 */
export function emptyPaneActions(lang: Language, queuePosition?: number): EmptyPaneAction[] {
  const queued = queuePosition !== undefined;
  const blocked = queued ? { title: tUi(lang, 'pane.vazio.fila.titulo'), disabled: true } : {};
  return [
    { id: 'shell', label: tUi(lang, 'pane.vazio.shell'), title: tUi(lang, 'pane.vazio.shell.titulo'), ...blocked },
    { id: 'claude', label: tUi(lang, 'pane.vazio.claude'), title: tUi(lang, 'pane.vazio.claude.titulo'), ...blocked },
    {
      id: 'antigravity',
      label: tUi(lang, 'pane.vazio.antigravity'),
      title: tUi(lang, 'pane.vazio.antigravity.titulo'),
      ...blocked,
    },
    { id: 'close', label: tUi(lang, 'pane.vazio.fechar'), title: tUi(lang, 'pane.vazio.fechar.titulo') },
  ];
}

/**
 * A oferta da faixa do painel ENCERRADO: qual
 * agente subir de novo, com que teclas e com que frase. Até aqui era "Claude de
 * novo" com `Ctrl+Shift+C` fixo, inclusive num painel onde morreu um `agy`.
 *
 * O agente é o da sessão que encerrou (`agent` na de agente, `hosted.agent` no
 * shell que hospedava um); shell puro ou banco antigo oferece o Claude, como o
 * texto de sempre. As teclas são o atalho ATUAL da ação (`keybindings.json`),
 * partidas no `+` pra cada uma virar um `<kbd>`. O atalho vale aqui porque o
 * `openAgent` sobe o agente no próprio painel quando a sessão dele morreu.
 */
export function exitAgentHint(
  session: Session,
  lang: Language,
  keybindings?: Partial<Keybindings>,
): { agent: AgentId; keys: string[]; label: string } {
  const agent = session.agent ?? session.hosted?.agent ?? 'claude';
  return {
    agent,
    keys: agentShortcut(agent, keybindings).split('+'),
    label: tUi(lang, 'pane.saida.agente', { agente: agentDisplayName(lang, agent) }),
  };
}

/**
 * A posição do pendente DESTE painel na fila do escalonador, ou `undefined`.
 *
 * O `LauncherStatus` é agregado (é o que a sidebar conta), mas cada pendente
 * já leva o `paneId` — é por ele que o painel acha o que é seu. Sem status
 * ainda (antes do primeiro `GET /api/launcher`), ninguém está na fila.
 */
export function paneQueuePosition(status: LauncherStatus | undefined, paneId: string): number | undefined {
  return status?.pending.find((p) => p.paneId === paneId)?.position;
}

/** "na fila do escalonador (posição N)" — o que o painel vazio diz no lugar do silêncio. */
export function paneQueueText(position: number, lang: Language): string {
  return tUi(lang, 'pane.vazio.fila', { n: position });
}

// ------------------------------------------------------- menu "Dividir"

/**
 * O que o menu "Dividir" do cabeçalho do painel pede: o split vazio de sempre
 * (`split:<dir>`) ou trazer uma aba já aberta pra dentro deste split
 * (`adopt:<dir>:<tabId>`). `v` é lado a lado, `h` é em cima/embaixo — a mesma
 * convenção da árvore do core.
 */
export type SplitMenuAction = 'split:v' | 'split:h' | `adopt:v:${string}` | `adopt:h:${string}`;

export interface AdoptableTab {
  id: string;
  /** Como a aba aparece no menu: "Terminal 2 · claude". */
  label: string;
}

/**
 * As abas que este painel pode adotar: as OUTRAS abas de terminal do mesmo
 * workspace, na ordem da barra (é o número que a pessoa vê lá), com o rótulo
 * da sessão que roda no primeiro painel delas quando há uma — todas se chamam
 * "Terminal", e sem isso o menu ofereceria três entradas iguais.
 */
export function adoptableTabs(
  tabs: readonly Tab[],
  currentTabId: string,
  firstSessionLabel: (tabId: string) => string | undefined,
  lang: Language,
): AdoptableTab[] {
  const out: AdoptableTab[] = [];
  tabs.forEach((tab, index) => {
    if (tab.kind !== 'terminal' || tab.id === currentTabId) return;
    const base = tUi(lang, 'pane.dividir.aba', { titulo: tab.title, n: index + 1 });
    const session = firstSessionLabel(tab.id);
    out.push({ id: tab.id, label: session ? `${base} · ${session}` : base });
  });
  return out;
}

/** As entradas do menu: dois splits vazios e, por aba adotável, as duas direções. */
export function splitMenuItems(tabs: readonly AdoptableTab[], lang: Language): PopoverItem<SplitMenuAction>[] {
  const items: PopoverItem<SplitMenuAction>[] = [
    { action: 'split:v', label: tUi(lang, 'pane.dividir.lado'), title: tUi(lang, 'pane.dividir.lado.titulo') },
    { action: 'split:h', label: tUi(lang, 'pane.dividir.abaixo'), title: tUi(lang, 'pane.dividir.abaixo.titulo') },
  ];
  for (const tab of tabs) {
    items.push(
      { action: `adopt:v:${tab.id}`, label: tUi(lang, 'pane.dividir.trazerLado', { aba: tab.label }), title: tUi(lang, 'pane.dividir.trazer.titulo') },
      { action: `adopt:h:${tab.id}`, label: tUi(lang, 'pane.dividir.trazerAbaixo', { aba: tab.label }), title: tUi(lang, 'pane.dividir.trazer.titulo') },
    );
  }
  return items;
}

export function parseSplitAction(action: SplitMenuAction): { dir: 'v' | 'h'; tabId?: string } {
  if (action === 'split:v' || action === 'split:h') return { dir: action.endsWith('v') ? 'v' : 'h' };
  const rest = action.slice('adopt:'.length);
  const dir = rest.startsWith('v:') ? 'v' : 'h';
  return { dir, tabId: rest.slice(2) };
}

/**
 * O detalhe que o cabeçalho do painel mostra ao lado do rótulo.
 *
 * Normalmente é o `detail` que o core mandou ("pensando…", "Edit · src"). A
 * exceção é a sessão de SHELL hospedando um Claude Code (0.12.0): enquanto ela
 * está parada, o cabeçalho diz "no shell" (spec §5) — a mesma palavra da linha
 * da sidebar, e a única coisa na tela que separa esse Claude do que o Bridge
 * subiu. Painel encerrado não repete nada: a faixa "encerrou · código N" já
 * ocupa esse lugar.
 */
export function paneDetail(session: Session | undefined, lang: Language): string | undefined {
  if (!session) return undefined;
  // O `detail` do core já vem traduzido — a UI não o retraduz.
  if (session.detail) return session.detail;
  if (session.hosted && session.state !== 'exited') return hostedDetail(lang);
  return undefined;
}
