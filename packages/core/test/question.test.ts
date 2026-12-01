import { readFileSync } from 'node:fs';
import WebSocket from 'ws';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QUESTION_MAX_OPTIONS, isDisplaySafe } from '@bridge/shared';
import type { PendingQuestion } from '@bridge/shared';
import { tmpDir } from './tmp.js';
import { createCore } from '../src/core.js';
import type { Core } from '../src/core.js';
import { EventBus } from '../src/events.js';
import { Sessions } from '../src/sessions.js';
import type { BridgeEvent, Session } from '../src/model.js';
import { claudeAdapter } from '../src/adapters/claude.js';
import { antigravityAdapter } from '../src/adapters/antigravity.js';
import { claudeDeclinedIn, inputKeepsQuestion, questionFromAgy, questionFromClaude } from '../src/question.js';

/**
 * 0.22.0 — a pergunta de múltipla escolha pendente (`AskUserQuestion` do
 * Claude, `ask_question` do `agy`), exposta como o estado "aguardando você".
 * Os formatos de entrada são os MEDIDOS em `medicoes.md` §M2.
 */
const PT = 'pt-BR' as const;
const AUTH = { authorization: 'Bearer T' };

/** Telas CRUAS medidas em M3 (bytes do PTY, ANSI inclusive; nome de usuário trocado por `dono`). */
const fixture = (name: string): string => readFileSync(join(__dirname, 'fixtures', name), 'utf8');
const SCREEN = {
  // "Qual cor?" aberta, e o MESMO fluxo depois do Esc no desktop (nenhum hook chegou).
  claudeEscBefore: fixture('claude-question-esc-before.raw'),
  claudeEscAfter: fixture('claude-question-esc-after.raw'),
};

// O `tool_input` do Claude na forma que o PreToolUse/PermissionRequest traz.
const claudeTwo = {
  questions: [
    {
      question: 'Quais frutas?',
      header: 'Frutas',
      multiSelect: true,
      options: [{ label: 'maçã', description: 'vermelha' }, { label: 'banana' }, { label: 'uva' }],
    },
    { question: 'Qual tamanho?', header: 'Tamanho', multiSelect: false, options: [{ label: 'P' }, { label: 'M' }, { label: 'G' }] },
  ],
};
const claudeOne = {
  questions: [{ question: 'Qual cor?', multiSelect: false, options: [{ label: 'vermelho' }, { label: 'verde' }, { label: 'azul' }] }],
};
// Fixtures de M2, verbatim.
const agyTwo = {
  questions: [
    { is_multi_select: true, options: ['maçã', 'banana', 'uva'], question: 'Quais frutas?' },
    { is_multi_select: false, options: ['P', 'M', 'G'], question: 'Qual tamanho?' },
  ],
};

describe('questionFromClaude / questionFromAgy', () => {
  it('Claude: 2 perguntas (uma multi) viram 2 itens, kind choice', () => {
    const q = questionFromClaude(claudeTwo, 123)!;
    expect(q.agent).toBe('claude');
    expect(q.kind).toBe('choice');
    expect(q.at).toBe(123);
    expect(q.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(q.items).toEqual([
      {
        text: 'Quais frutas?',
        header: 'Frutas',
        multi: true,
        options: [{ label: 'maçã', description: 'vermelha' }, { label: 'banana' }, { label: 'uva' }],
      },
      { text: 'Qual tamanho?', header: 'Tamanho', multi: false, options: [{ label: 'P' }, { label: 'M' }, { label: 'G' }] },
    ]);
  });

  it('sem `questions` (ou formato estranho) → undefined', () => {
    expect(questionFromClaude({}, 1)).toBeUndefined();
    expect(questionFromClaude(undefined, 1)).toBeUndefined();
    expect(questionFromClaude({ questions: 'x' }, 1)).toBeUndefined();
    expect(questionFromClaude({ questions: [] }, 1)).toBeUndefined();
    expect(questionFromAgy({}, 1)).toBeUndefined();
  });

  it('texto com ANSI/OSC sai limpo', () => {
    const q = questionFromClaude(
      { questions: [{ question: '\x1b]0;pwn\x07Qual?\x1b[31m', multiSelect: false, options: [{ label: '\x1b[2Jsim' }, { label: 'não\x07' }] }] },
      1,
    )!;
    expect(q.items[0]!.text).toBe('Qual?');
    expect(q.items[0]!.options.map((o) => o.label)).toEqual(['sim', 'não']);
    for (const o of q.items[0]!.options) expect(isDisplaySafe(o.label)).toBe(true);
  });

  it('9 opções → 8 (QUESTION_MAX_OPTIONS)', () => {
    const options = Array.from({ length: 9 }, (_, i) => ({ label: `op${i + 1}` }));
    const q = questionFromClaude({ questions: [{ question: 'Qual?', multiSelect: false, options }] }, 1)!;
    expect(q.items[0]!.options).toHaveLength(QUESTION_MAX_OPTIONS);
    expect(q.items[0]!.options[7]!.label).toBe('op8');
  });

  /*
   * A pergunta espelha o TUI 1:1: descartar um item do meio (ou cortar a 5ª
   * pergunta) mostraria uma pergunta que não é a da tela — então a pergunta
   * inteira fica de fora.
   */
  it('item que não dá pra espelhar 1:1 → a pergunta inteira fica de fora', () => {
    const good = { question: 'Ok?', multiSelect: false, options: [{ label: 'a' }, { label: 'b' }] };
    expect(questionFromClaude({ questions: [{ question: 'Só uma?', options: [{ label: 'a' }] }, good] }, 1)).toBeUndefined();
    expect(questionFromClaude({ questions: [good, good, good, good, good] }, 1)).toBeUndefined();
    expect(questionFromClaude({ questions: [{ question: 'x', options: [{ label: 1 }, { label: 'b' }] }] }, 1)).toBeUndefined();
    expect(questionFromAgy({ questions: [{ question: 'x', options: ['a'] }] }, 1)).toBeUndefined();
  });

  it('multiSelect/is_multi_select presente e não-boolean → a pergunta inteira fica de fora', () => {
    const opts = [{ label: 'a' }, { label: 'b' }];
    expect(questionFromClaude({ questions: [{ question: 'x', multiSelect: 'true', options: opts }] }, 1)).toBeUndefined();
    expect(questionFromClaude({ questions: [{ question: 'x', multiSelect: 1, options: opts }] }, 1)).toBeUndefined();
    expect(questionFromAgy({ questions: [{ question: 'x', is_multi_select: 'yes', options: ['a', 'b'] }] }, 1)).toBeUndefined();
    // Ausente continua sendo single.
    expect(questionFromAgy({ questions: [{ question: 'x', options: ['a', 'b'] }] }, 1)?.items[0]!.multi).toBe(false);
  });

  it('agy: fixture de M2 (multi + single), sem description e sem o Write-in', () => {
    const q = questionFromAgy(agyTwo, 7)!;
    expect(q.agent).toBe('antigravity');
    expect(q.kind).toBe('choice');
    expect(q.items).toEqual([
      { text: 'Quais frutas?', multi: true, options: [{ label: 'maçã' }, { label: 'banana' }, { label: 'uva' }] },
      { text: 'Qual tamanho?', multi: false, options: [{ label: 'P' }, { label: 'M' }, { label: 'G' }] },
    ]);
  });
});

describe('claudeDeclinedIn', () => {
  it('acha a frase com avanço de cursor no lugar do espaço', () => {
    expect(claudeDeclinedIn(SCREEN.claudeEscAfter.slice(SCREEN.claudeEscBefore.length))).toBe(true);
    expect(claudeDeclinedIn(SCREEN.claudeEscBefore)).toBe(false);
  });
});

describe('inputKeepsQuestion', () => {
  it('foco e movimento SGR sem botão (com ou sem modificador) não são ação do dono', () => {
    expect(inputKeepsQuestion('\x1b[I')).toBe(true);
    expect(inputKeepsQuestion('\x1b[O\x1b[I')).toBe(true);
    expect(inputKeepsQuestion('\x1b[<35;10;5M')).toBe(true);
    expect(inputKeepsQuestion('\x1b[<39;10;5M\x1b[<51;1;1M\x1b[I')).toBe(true);
  });
  it('tecla, clique, soltura, arrasto e roda invalidam', () => {
    expect(inputKeepsQuestion('2')).toBe(false);
    expect(inputKeepsQuestion('\x1b[<0;10;5M')).toBe(false); // botão 0 pressionado
    expect(inputKeepsQuestion('\x1b[<0;10;5m')).toBe(false); // soltura
    expect(inputKeepsQuestion('\x1b[<32;10;5M')).toBe(false); // movimento COM botão 0 (arrasto)
    expect(inputKeepsQuestion('\x1b[<64;10;5M')).toBe(false); // roda
    expect(inputKeepsQuestion('\x1b[<35;10;5M2')).toBe(false); // movimento + tecla na mesma mensagem
    expect(inputKeepsQuestion('\x1b[I\r')).toBe(false);
  });
});

const base: Session = {
  id: 'sess_abc',
  paneId: 'pane_1',
  workspaceId: 'ws_1',
  kind: 'agent',
  agent: 'claude',
  state: 'running',
  startedAt: 0,
  stateSince: 0,
  consecutiveBlockedStops: 0,
  cwd: 'C:\\projetos\\x',
};

describe('adaptadores — a pergunta nos hooks', () => {
  it('Claude PreToolUse AskUserQuestion → needs-input + question', () => {
    const out = claudeAdapter.onHook('PreToolUse', { tool_name: 'AskUserQuestion', tool_input: claudeTwo }, base, PT);
    expect(out.change?.state).toBe('needs-input');
    expect(out.question?.items).toHaveLength(2);
  });
  it('Claude PreToolUse AskUserQuestion sem questions → needs-input, sem question', () => {
    const out = claudeAdapter.onHook('PreToolUse', { tool_name: 'AskUserQuestion', tool_input: {} }, base, PT);
    expect(out.change?.state).toBe('needs-input');
    expect(out.question).toBeUndefined();
  });
  it('Claude PermissionRequest AskUserQuestion também traz a pergunta', () => {
    const out = claudeAdapter.onHook('PermissionRequest', { tool_name: 'AskUserQuestion', tool_input: claudeOne }, base, PT);
    expect(out.change?.state).toBe('needs-input');
    expect(out.question?.items[0]!.text).toBe('Qual cor?');
  });
  it('Claude Notification idle_prompt com pergunta pendente não mexe no estado', () => {
    const pending = { ...base, state: 'needs-input' as const, question: questionFromClaude(claudeOne, 1) };
    const out = claudeAdapter.onHook('Notification', { message: 'Claude is waiting for your input', notification_type: 'idle_prompt' }, pending, PT);
    expect(out.change).toBeUndefined();
  });
  it('Claude PostToolUse de OUTRA ferramenta com pergunta pendente não limpa', () => {
    const pending = { ...base, state: 'needs-input' as const, question: questionFromClaude(claudeOne, 1) };
    expect(claudeAdapter.onHook('PostToolUse', { tool_name: 'Read' }, pending, PT).change).toBeUndefined();
    expect(claudeAdapter.onHook('PostToolUse', { tool_name: 'AskUserQuestion' }, pending, PT).change?.state).toBe('running');
    // Sem nome, limpa: na dúvida, a pergunta sai em vez de ficar presa.
    expect(claudeAdapter.onHook('PostToolUse', {}, pending, PT).change?.state).toBe('running');
  });
  /*
   * A permissão de um subagente já está na
   * tela e a pergunta da principal entra na fila atrás dela. A pergunta agora
   * diria que a tela é a da escolha, e ela é a do Bash.
   */
  it('Claude: AskUserQuestion com outro diálogo já aberto não abre a pergunta', () => {
    const bashDialog = { ...base, state: 'needs-input' as const, tool: 'Bash' };
    const pre = claudeAdapter.onHook('PreToolUse', { tool_name: 'AskUserQuestion', tool_input: claudeOne }, bashDialog, PT);
    expect(pre.question).toBeUndefined();
    expect(pre.change).toBeUndefined();
    const perm = claudeAdapter.onHook('PermissionRequest', { tool_name: 'AskUserQuestion', tool_input: claudeOne }, bashDialog, PT);
    expect(perm.question).toBeUndefined();
  });
  it('Claude: PermissionRequest de OUTRA ferramenta por cima da pergunta → question null e tool marcado', () => {
    const pending = { ...base, state: 'needs-input' as const, tool: 'AskUserQuestion', question: questionFromClaude(claudeOne, 1) };
    const bash = claudeAdapter.onHook('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'ls' } }, pending, PT);
    expect(bash.question).toBeNull();
    expect(bash.change?.tool).toBe('Bash');
    // O PermissionRequest da própria pergunta chegando DEPOIS do Bash não a abre.
    const afterBash = { ...pending, tool: 'Bash', question: undefined };
    expect(claudeAdapter.onHook('PermissionRequest', { tool_name: 'AskUserQuestion', tool_input: claudeOne }, afterBash, PT).question).toBeUndefined();
    const unnamed = claudeAdapter.onHook('PermissionRequest', {}, pending, PT);
    expect(unnamed.question).toBeNull();
    // Sem nome, a marca é genérica — o que importa é não ser AskUserQuestion.
    expect(unnamed.change?.tool).toBe('unknown');
    // Sem pergunta pendente, nada a limpar.
    expect(claudeAdapter.onHook('PermissionRequest', { tool_name: 'Bash' }, base, PT).question).toBeUndefined();
  });
  it('agy PreToolUse ask_question com a fixture de M2 → question', () => {
    const out = antigravityAdapter.onHook('PreToolUse', { toolCall: { name: 'ask_question', args: agyTwo } }, { ...base, agent: 'antigravity' }, PT);
    expect(out.change?.state).toBe('needs-input');
    expect(out.question?.agent).toBe('antigravity');
    expect(out.question?.items).toHaveLength(2);
  });
});

describe('Sessions.setQuestion', () => {
  function setup(): { s: Sessions; events: BridgeEvent[]; id: string } {
    const bus = new EventBus();
    const events: BridgeEvent[] = [];
    bus.on((e) => events.push(e));
    const s = new Sessions(bus);
    const id = s.create({ paneId: 'p', workspaceId: 'w', kind: 'agent', agent: 'claude', cwd: 'C:\\x' }).id;
    return { s, events, id };
  }
  const questionEvents = (events: BridgeEvent[]) => events.filter((e) => e.type === 'session.question');

  it('grava, emite, e a mesma pergunta de novo mantém o id e não emite', () => {
    const { s, events, id } = setup();
    s.apply(id, { state: 'needs-input' });
    const first = questionFromClaude(claudeOne, 1)!;
    s.setQuestion(id, first);
    s.setQuestion(id, questionFromClaude(claudeOne, 2)!);
    expect(s.get(id)?.question?.id).toBe(first.id);
    expect(questionEvents(events)).toEqual([{ type: 'session.question', id, question: first }]);
  });

  it('sair de needs-input limpa e emite null; ficar em needs-input não', () => {
    const { s, events, id } = setup();
    s.apply(id, { state: 'needs-input' });
    s.setQuestion(id, questionFromClaude(claudeOne, 1)!);
    s.apply(id, { state: 'needs-input', detail: 'outro' });
    expect(s.get(id)?.question).toBeDefined();
    s.apply(id, { state: 'running' });
    expect(s.get(id)?.question).toBeUndefined();
    expect(questionEvents(events).at(-1)).toEqual({ type: 'session.question', id, question: null });
  });

  it('a saída da sessão limpa', () => {
    const { s, events, id } = setup();
    s.apply(id, { state: 'needs-input' });
    s.setQuestion(id, questionFromClaude(claudeOne, 1)!);
    s.exited(id, 0);
    expect(s.get(id)?.question).toBeUndefined();
    expect(questionEvents(events).at(-1)).toEqual({ type: 'session.question', id, question: null });
  });
});

describe('pergunta pendente no core', () => {
  let core: Core | undefined;
  afterEach(async () => {
    if (core) {
      await core.stop();
      core = undefined;
    }
  });

  async function setup(agent: 'claude' | 'antigravity' = 'claude'): Promise<{ c: Core; id: string; writes: string[] }> {
    const c = createCore({ profileDir: tmpDir('bridge-q-'), dbPath: ':memory:', port: 0, token: 'T' });
    core = c;
    const cwd = tmpDir('bridge-q-cwd-');
    const res = await c.app.inject({ method: 'POST', url: '/api/workspaces', headers: AUTH, payload: { cwd } });
    const body = res.json() as { workspace: { id: string }; pane: { id: string } };
    const id = c.deps.sessions.create({ paneId: body.pane.id, workspaceId: body.workspace.id, kind: 'agent', agent, cwd }).id;
    // PTY falso: o que chega ao terminal fica nesta lista, em ordem.
    const writes: string[] = [];
    vi.spyOn(c.deps.pty, 'write').mockImplementation((_sid: string, data: string) => {
      writes.push(data);
    });
    return { c, id, writes };
  }

  function hook(c: Core, id: string, event: string, payload: object) {
    return c.app.inject({ method: 'POST', url: `/hooks/${id}/${event}?token=T`, payload });
  }
  async function askClaude(c: Core, id: string, toolInput: object): Promise<PendingQuestion> {
    await hook(c, id, 'PreToolUse', { session_id: 'conv1', tool_name: 'AskUserQuestion', tool_input: toolInput });
    await hook(c, id, 'PermissionRequest', { session_id: 'conv1', tool_name: 'AskUserQuestion', tool_input: toolInput });
    return c.deps.sessions.get(id)!.question!;
  }
  function questionEvents(c: Core): unknown[] {
    const seen: unknown[] = [];
    c.deps.bus.on((e) => {
      if (e.type === 'session.question') seen.push(e.question);
    });
    return seen;
  }

  it('PreToolUse grava a pergunta e emite session.question; o PermissionRequest não troca o id', async () => {
    const { c, id } = await setup();
    const seen = questionEvents(c);
    await hook(c, id, 'PreToolUse', { session_id: 'conv1', tool_name: 'AskUserQuestion', tool_input: claudeTwo });
    const first = c.deps.sessions.get(id)!.question!;
    expect(first.items).toHaveLength(2);
    await hook(c, id, 'PermissionRequest', { session_id: 'conv1', tool_name: 'AskUserQuestion', tool_input: claudeTwo });
    expect(c.deps.sessions.get(id)!.question!.id).toBe(first.id);
    expect(c.deps.sessions.get(id)!.state).toBe('needs-input');
    expect(seen).toHaveLength(1);
  });

  it('PostToolUse da própria pergunta (respondida no desktop) limpa e volta a running', async () => {
    const { c, id } = await setup();
    await askClaude(c, id, claudeOne);
    const seen = questionEvents(c);
    await hook(c, id, 'PostToolUse', { session_id: 'conv1', tool_name: 'AskUserQuestion' });
    expect(c.deps.sessions.get(id)!.question).toBeUndefined();
    expect(c.deps.sessions.get(id)!.state).toBe('running');
    expect(seen).toEqual([null]);
  });

  it('Esc no desktop: a frase no pty.data limpa a pergunta na hora (emite null)', async () => {
    const { c, id } = await setup();
    const q = await askClaude(c, id, claudeOne);
    expect(q).toBeDefined();
    const seen = questionEvents(c);
    // Saída comum não limpa.
    c.deps.bus.emit({ type: 'pty.data', sessionId: id, data: 'qualquer coisa' });
    expect(c.deps.sessions.get(id)!.question?.id).toBe(q.id);
    c.deps.bus.emit({ type: 'pty.data', sessionId: id, data: SCREEN.claudeEscAfter.slice(SCREEN.claudeEscBefore.length) });
    expect(c.deps.sessions.get(id)!.question).toBeUndefined();
    expect(seen).toEqual([null]);
  });

  it('Claude: subagente com permissão aberta e AskUserQuestion depois → sem pergunta', async () => {
    const { c, id, writes } = await setup();
    await hook(c, id, 'PreToolUse', { session_id: 'conv1', tool_name: 'Bash', tool_input: { command: 'ls' } });
    await hook(c, id, 'PermissionRequest', { session_id: 'conv1', tool_name: 'Bash', tool_input: { command: 'ls' } });
    await hook(c, id, 'PreToolUse', { session_id: 'conv1', tool_name: 'AskUserQuestion', tool_input: claudeOne });
    await hook(c, id, 'PermissionRequest', { session_id: 'conv1', tool_name: 'AskUserQuestion', tool_input: claudeOne });
    expect(c.deps.sessions.get(id)!.question).toBeUndefined();
    expect(writes).toEqual([]);
  });

  /*
   * A entrada do dono pelo terminal (`noteUserInput`): o Claude
   * redesenha só as células que mudam, então a tela não diz se a tecla dele
   * já marcou opção ou avançou o diálogo. Qualquer ação do dono (terminal
   * desktop pelo `/ws`, ou `POST /input` da CLI) apaga a pergunta; foco da
   * janela e mouse andando sem botão não são ação dele.
   */
  async function wsOpen(c: Core): Promise<WebSocket> {
    const { port, token } = await c.start();
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
    await new Promise<void>((res, rej) => {
      socket.once('open', () => res());
      socket.once('error', rej);
    });
    return socket;
  }
  /** Manda pelo `/ws` e espera o core repassar ao PTY (falso): daí a entrada já foi tratada. */
  async function wsInput(socket: WebSocket, writes: string[], sessionId: string, data: string): Promise<void> {
    const before = writes.length;
    socket.send(JSON.stringify({ type: 'input', sessionId, data }));
    for (let i = 0; i < 100 && writes.length === before; i += 1) await new Promise((res) => setTimeout(res, 10));
    expect(writes.length).toBe(before + 1);
  }

  it('dono tecla "2" no terminal desktop (/ws) → question null, e a tecla chega ao PTY', async () => {
    const { c, id, writes } = await setup();
    await askClaude(c, id, claudeTwo);
    const seen = questionEvents(c);
    const socket = await wsOpen(c);
    try {
      await wsInput(socket, writes, id, '2');
    } finally {
      socket.close();
    }
    expect(seen).toEqual([null]);
    expect(c.deps.sessions.get(id)!.question).toBeUndefined();
    expect(writes).toEqual(['2']);
  });

  it('dono manda "2" pelo POST /input → question null, e a tecla chega ao PTY', async () => {
    const { c, id, writes } = await setup();
    await askClaude(c, id, claudeTwo);
    const seen = questionEvents(c);
    const res = await c.app.inject({ method: 'POST', url: `/api/sessions/${id}/input`, headers: AUTH, payload: { data: '2' } });
    expect(res.statusCode).toBe(200);
    expect(seen).toEqual([null]);
    expect(c.deps.sessions.get(id)!.question).toBeUndefined();
    expect(writes).toEqual(['2']);
  });

  it('foco da janela e mouse andando sem botão (/ws) não invalidam', async () => {
    const { c, id, writes } = await setup();
    const q = await askClaude(c, id, claudeTwo);
    const seen = questionEvents(c);
    const socket = await wsOpen(c);
    try {
      await wsInput(socket, writes, id, '\x1b[I');
      await wsInput(socket, writes, id, '\x1b[O');
      // Modo 1003 + SGR: 35 = movimento (32) sem botão (3); 39 = o mesmo com Shift.
      await wsInput(socket, writes, id, '\x1b[<35;10;5M\x1b[<35;11;5M');
      await wsInput(socket, writes, id, '\x1b[I\x1b[<39;12;6M');
    } finally {
      socket.close();
    }
    expect(seen).toEqual([]);
    expect(c.deps.sessions.get(id)!.question?.id).toBe(q.id);
    expect(c.deps.sessions.get(id)!.state).toBe('needs-input');
  });

  it('clique (botão 0 pressionado) pelo /ws invalida: clique no diálogo escolhe opção', async () => {
    const { c, id, writes } = await setup();
    await askClaude(c, id, claudeTwo);
    const seen = questionEvents(c);
    const socket = await wsOpen(c);
    try {
      await wsInput(socket, writes, id, '\x1b[<0;10;5M');
    } finally {
      socket.close();
    }
    expect(seen).toEqual([null]);
    expect(c.deps.sessions.get(id)!.question).toBeUndefined();
  });

  it('entrada pra uma sessão que não existe não quebra nem apaga a pergunta de outra', async () => {
    const { c, id } = await setup();
    const q = await askClaude(c, id, claudeTwo);
    c.deps.noteUserInput('sess_naoexiste', '2');
    expect(c.deps.sessions.get(id)!.question?.id).toBe(q.id);
  });

  /*
   * O outro escritor do PTY. O roteiro (`waitFor: 'none'`)
   * digita por cima do diálogo: apaga a pergunta antes da primeira tecla.
   */
  it('roteiro waitFor none sobre pergunta pendente → [null] antes de digitar', async () => {
    const { c, id, writes } = await setup();
    await askClaude(c, id, claudeTwo);
    const seen = questionEvents(c);
    const res = await c.app.inject({
      method: 'POST',
      url: `/api/sessions/${id}/script`,
      headers: AUTH,
      payload: { version: 1, steps: [{ prompt: 'oi', typingMs: 0, pauseMs: 0, waitFor: 'none' }] },
    });
    expect(res.statusCode).toBe(202);
    for (let i = 0; i < 100 && writes.length === 0; i += 1) await new Promise((r) => setTimeout(r, 10));
    expect(writes.length).toBeGreaterThan(0);
    expect(seen).toEqual([null]);
  });
});
