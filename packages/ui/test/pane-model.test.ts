import { describe, expect, it } from 'vitest';
import type { LauncherStatus, Session, Tab } from '@bridge/shared';
import {
  adoptableTabs,
  emptyPaneActions,
  exitAgentHint,
  paneQueuePosition,
  paneQueueText,
  parseSplitAction,
  splitMenuItems,
} from '../src/paneModel.js';


/**
 * O idioma destes testes. Ele e EXPLICITO em cada chamada de modelo desde a
 * Task 3 do lote de idioma: as assercoes abaixo descrevem o pt-BR, e um
 * default escondido faria a suite depender da maquina de quem a roda.
 */
const PT = 'pt-BR' as const;
/**
 * Os testes de UI rodam em ambiente de nó (sem DOM): o que dá pra provar do
 * painel vazio é a LISTA de botões — rótulo, ordem e tooltip —, que é
 * exatamente o que o `Pane` mapeia pra um `<button>` cada.
 */
function tab(id: string, order = 0): Tab {
  return { id, workspaceId: 'ws-1', title: 'Terminal', kind: 'terminal', order };
}

/**
 * "Dividir com uma aba já aberta" (pedido do dono, 10/09/2026): o menu do
 * cabeçalho do painel oferece o split vazio de sempre e, por aba de terminal
 * do MESMO workspace, trazê-la pra dentro deste split.
 */
describe('adoptableTabs', () => {
  it('lista as outras abas de terminal do workspace, numeradas na ordem da barra e com a sessão que roda nelas', () => {
    const tabs = [tab('tab-1'), tab('tab-2', 1), tab('tab-3', 2)];
    const labels = (id: string): string | undefined => (id === 'tab-2' ? 'claude' : undefined);
    expect(adoptableTabs(tabs, 'tab-1', labels, PT)).toEqual([
      { id: 'tab-2', label: 'Terminal 2 · claude' },
      { id: 'tab-3', label: 'Terminal 3' },
    ]);
  });

  it('sem outra aba de terminal, não há o que trazer', () => {
    expect(adoptableTabs([tab('tab-1')], 'tab-1', () => undefined, PT)).toEqual([]);
  });
});

describe('splitMenuItems', () => {
  it('sempre oferece os dois splits vazios e, por aba, trazê-la pro lado ou pra baixo', () => {
    const items = splitMenuItems([{ id: 'tab-2', label: 'Terminal 2 · claude' }], PT);
    expect(items.map((i) => [i.action, i.label])).toEqual([
      ['split:v', 'Dividir ao lado'],
      ['split:h', 'Dividir abaixo'],
      ['adopt:v:tab-2', 'Trazer Terminal 2 · claude pro lado'],
      ['adopt:h:tab-2', 'Trazer Terminal 2 · claude pra baixo'],
    ]);
  });

  it('sem aba adotável, só os dois splits', () => {
    expect(splitMenuItems([], PT).map((i) => i.action)).toEqual(['split:v', 'split:h']);
  });
});

describe('parseSplitAction', () => {
  it('separa direção e aba', () => {
    expect(parseSplitAction('split:h')).toEqual({ dir: 'h' });
    expect(parseSplitAction('adopt:v:tab-2')).toEqual({ dir: 'v', tabId: 'tab-2' });
  });
});

describe('emptyPaneActions', () => {
  it('traz os quatro botões pedidos, nesta ordem (o Antigravity logo depois do Claude Code)', () => {
    expect(emptyPaneActions(PT).map((a) => a.label)).toEqual([
      'Abrir shell',
      'Abrir Claude Code',
      'Abrir Antigravity',
      'Fechar painel',
    ]);
  });

  /**
   * Desde a 0.11.2 o painel vazio não desenha mais as duas linhas de `<kbd>`
   * ("Enter abre um shell aqui"): o tooltip destes botões é o único lugar do
   * painel onde a combinação aparece, então ele TEM que trazê-la.
   */
  it('cada botão tem id único e tooltip com o atalho equivalente', () => {
    const actions = emptyPaneActions(PT);
    expect(new Set(actions.map((a) => a.id)).size).toBe(actions.length);
    expect(actions.find((a) => a.id === 'shell')?.title).toContain('Enter');
    expect(actions.find((a) => a.id === 'claude')?.title).toContain('Ctrl+Shift+C');
    expect(actions.find((a) => a.id === 'antigravity')?.title).toContain('Ctrl+Shift+A');
    expect(actions.find((a) => a.id === 'close')?.title).toContain('Ctrl+Shift+X');
  });

  /**
   * Painel com agente ENFILEIRADO. O core recusa
   * qualquer sessão nele (409), então abrir shell ou Claude Code aqui seria
   * um botão que só sabe falhar. Fechar continua: é o jeito de desistir, e o
   * core tira o pendente da fila junto.
   */
  it('com o painel na fila, shell e Claude Code saem do ar e o tooltip diz por quê; fechar continua', () => {
    const actions = emptyPaneActions(PT, 2);
    const byId = Object.fromEntries(actions.map((a) => [a.id, a]));
    expect(byId.shell?.disabled).toBe(true);
    expect(byId.claude?.disabled).toBe(true);
    expect(byId.antigravity?.disabled).toBe(true);
    expect(byId.close?.disabled).toBeFalsy();
    expect(byId.claude?.title).toContain('fila');
    expect(byId.antigravity?.title).toContain('fila');
    expect(emptyPaneActions(PT).every((a) => !a.disabled)).toBe(true);
  });

  it('é pt-BR sem emoji (DESIGN.md)', () => {
    for (const action of emptyPaneActions(PT)) {
      expect(action.label).toMatch(/^[A-Za-zÀ-ÿ ]+$/);
    }
  });
});

describe('paneQueuePosition / paneQueueText', () => {
  const status = (pending: Array<{ paneId: string; position: number }>): LauncherStatus => ({
    enabled: true,
    maxConcurrent: 1,
    active: 1,
    serverLimited: 0,
    spacingMs: 500,
    pending: pending.map((p, i) => ({ id: `lnch_${i}`, workspaceId: 'ws-1', agent: 'claude', requestedAt: 0, ...p })),
  });

  it('acha o pendente DESTE painel no status agregado e devolve a posição dele', () => {
    const s = status([
      { paneId: 'pane-a', position: 1 },
      { paneId: 'pane-b', position: 2 },
    ]);
    expect(paneQueuePosition(s, 'pane-b')).toBe(2);
    expect(paneQueuePosition(s, 'pane-c')).toBeUndefined();
    // Antes do primeiro `GET /api/launcher`, ninguém está na fila.
    expect(paneQueuePosition(undefined, 'pane-a')).toBeUndefined();
  });

  it('o texto do painel diz a posição, nos dois idiomas', () => {
    expect(paneQueueText(3, PT)).toBe('na fila do escalonador (posição 3)');
    expect(paneQueueText(3, 'en')).toBe('in the scheduler queue (position 3)');
  });
});

describe('exitAgentHint — faixa do painel encerrado', () => {
  const ended = (over: Partial<Session>): Session =>
    ({ id: 's', paneId: 'p', kind: 'agent', state: 'exited', cwd: 'C:\a', createdAt: 1, ...over }) as Session;

  it('sessão do Antigravity oferece o Antigravity com o atalho atual', () => {
    const hint = exitAgentHint(ended({ agent: 'antigravity' }), PT, { 'agent.antigravity': 'Ctrl+Alt+G' });
    expect(hint).toEqual({ agent: 'antigravity', keys: ['Ctrl', 'Alt', 'G'], label: 'Antigravity de novo' });
  });

  it('shell que hospedava o Antigravity também oferece o Antigravity', () => {
    const hint = exitAgentHint(ended({ kind: 'shell', hosted: { agent: 'antigravity', since: 1 } }), PT);
    expect(hint.label).toBe('Antigravity de novo');
    expect(hint.keys).toEqual(['Ctrl', 'Shift', 'A']);
  });

  it('shell puro ou sessão sem agente cai no Claude Code, com o atalho de hoje', () => {
    expect(exitAgentHint(ended({ kind: 'shell' }), PT)).toEqual({
      agent: 'claude',
      keys: ['Ctrl', 'Shift', 'C'],
      label: 'Claude Code de novo',
    });
    expect(exitAgentHint(ended({ kind: 'shell' }), 'en').label).toBe('Claude Code again');
  });
});
