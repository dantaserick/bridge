/**
 * O roteiro (o caminho do `bridge ask`) — as três rotas contra o core de
 * verdade: o corpo que o zod recusa, a sessão que não existe, o shell que não
 * tem agente pra receber roteiro, o 202 com os eventos descendo pelo `/ws`, o
 * 409 do segundo pedido e o `DELETE` que sempre dá 204.
 *
 * O `claude` é falso (o de verdade não sobe em teste), mas o caminho do
 * terminal é o real: `POST /api/sessions` → PTY → `pty.write` do runner.
 */
import { join } from 'node:path';
import WebSocket from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { createCore } from '../src/core.js';
import type { Core } from '../src/core.js';
import type { BridgeEvent, Session } from '../src/model.js';
import { tmpDir } from './tmp.js';

const AUTH = { authorization: 'Bearer T' };
const fakeAgentPath = join(__dirname, 'fake-agent.cjs');

function tmp(): string {
  return tmpDir('bridge-script-api-');
}

/** O adaptador do `api-recap.test.ts`: um agente que sobe e fica vivo lendo stdin. */
function fakeClaude(core: Core): void {
  core.deps.adapters.claude = {
    id: 'claude',
    label: 'Claude falso',
    available: async () => ({ ok: true }),
    launch: () => ({
      bin: process.execPath,
      args: [fakeAgentPath],
      env: { ...process.env } as Record<string, string>,
      files: [],
    }),
    onHook: () => ({}),
  };
}

/**
 * Sessão registrada direto no `Sessions`, sem PTY: o roteiro escreve num
 * terminal que não existe (o `pty.write` é no-op pra sessão desconhecida) e o
 * que estes testes olham é o CONTRATO da rota — status, corpo e evento. Só o
 * teste do `/ws` paga o preço de subir um agente de verdade.
 */
function sessionSemPty(core: Core, kind: 'agent' | 'shell'): Session {
  const cwd = tmp();
  const { workspace, pane } = core.deps.layout.createWorkspace({ cwd });
  return core.deps.sessions.create({
    paneId: pane.id,
    workspaceId: workspace.id,
    kind,
    agent: kind === 'agent' ? 'claude' : undefined,
    cwd,
  });
}

function post(core: Core, sessionId: string, payload: Record<string, unknown>): Promise<{ statusCode: number; json(): unknown }> {
  return core.app.inject({ method: 'POST', url: `/api/sessions/${sessionId}/script`, headers: AUTH, payload });
}

/** Um roteiro que não espera nem pausa — o caso em que o teste controla o tempo. */
const CORRIDO = { version: 1, steps: [{ prompt: 'oi', typingMs: 0, pauseMs: 0, waitFor: 'none' }] };

describe('POST /api/sessions/:id/script', () => {
  let core: Core | undefined;

  afterEach(async () => {
    if (core) {
      await core.stop();
      core = undefined;
    }
  });

  it('prompt com quebra de linha: 400 dizendo steps.0.prompt', async () => {
    core = createCore({ profileDir: tmp(), dbPath: ':memory:', port: 0, token: 'T' });
    const session = sessionSemPty(core, 'agent');

    const res = await post(core, session.id, { version: 1, steps: [{ prompt: 'oi\nmundo' }] });

    expect(res.statusCode).toBe(400);
    const body = res.json() as { error: string };
    expect(body.error).toContain('steps.0.prompt');
    expect(body.error).toContain('quebra de linha');
  });

  it('sessão inexistente: 404 session-not-found', async () => {
    core = createCore({ profileDir: tmp(), dbPath: ':memory:', port: 0, token: 'T' });

    const res = await post(core, 'sess-que-nao-existe', CORRIDO);

    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'session-not-found' });
  });

  it('shell puro: 422 not-an-agent, e nada de roteiro em curso', async () => {
    core = createCore({ profileDir: tmp(), dbPath: ':memory:', port: 0, token: 'T' });
    const session = sessionSemPty(core, 'shell');

    const res = await post(core, session.id, CORRIDO);

    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ code: 'not-an-agent' });
    expect(core.deps.scriptRunner.status(session.id).running).toBe(false);
  });

  it('roteiro já em curso: 409 script-running (o primeiro segue esperando)', async () => {
    core = createCore({ profileDir: tmp(), dbPath: ':memory:', port: 0, token: 'T' });
    const c = core;
    const session = sessionSemPty(c, 'agent');

    const primeiro = await post(c, session.id, { version: 1, steps: [{ prompt: 'oi', typingMs: 0, waitFor: 'done' }] });
    expect(primeiro.statusCode).toBe(202);
    expect(c.deps.scriptRunner.status(session.id)).toEqual({ running: true, index: 0, total: 1, phase: 'waiting' });

    const segundo = await post(c, session.id, CORRIDO);
    expect(segundo.statusCode).toBe(409);
    expect(segundo.json()).toMatchObject({ code: 'script-running' });
    expect(c.deps.scriptRunner.status(session.id).running).toBe(true);
  });

  it('o Stop do agente libera o passo: GET vira parado e sai script.finished', async () => {
    core = createCore({ profileDir: tmp(), dbPath: ':memory:', port: 0, token: 'T' });
    const c = core;
    const session = sessionSemPty(c, 'agent');
    const eventos: BridgeEvent[] = [];
    c.deps.bus.on((e) => eventos.push(e));

    const res = await post(c, session.id, { version: 1, steps: [{ prompt: 'oi', typingMs: 0, waitFor: 'done' }] });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ total: 1 });

    const status = await c.app.inject({ method: 'GET', url: `/api/sessions/${session.id}/script`, headers: AUTH });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toEqual({ running: true, index: 0, total: 1, phase: 'waiting' });

    // O hook do Claude Code chegando pelo shim: é ele, e não um relógio, que
    // diz que o passo acabou.
    await c.app.inject({
      method: 'POST',
      url: `/hooks/${session.id}/Stop?token=T`,
      payload: { session_id: 'abc', hook_event_name: 'Stop', stop_hook_active: false },
    });

    expect(eventos.filter((e) => e.type === 'script.finished')).toEqual([
      { type: 'script.finished', sessionId: session.id, steps: 1 },
    ]);
    const depois = await c.app.inject({ method: 'GET', url: `/api/sessions/${session.id}/script`, headers: AUTH });
    expect(depois.json()).toEqual({ running: false, index: 0, total: 0 });
  });

  it('DELETE devolve 204 com roteiro e sem roteiro; com roteiro, aborta cancelled', async () => {
    core = createCore({ profileDir: tmp(), dbPath: ':memory:', port: 0, token: 'T' });
    const c = core;
    const session = sessionSemPty(c, 'agent');
    const eventos: BridgeEvent[] = [];
    c.deps.bus.on((e) => eventos.push(e));

    const vazio = await c.app.inject({ method: 'DELETE', url: `/api/sessions/${session.id}/script`, headers: AUTH });
    expect(vazio.statusCode).toBe(204);
    expect(eventos.filter((e) => e.type === 'script.finished')).toHaveLength(0);

    await post(c, session.id, { version: 1, steps: [{ prompt: 'oi', typingMs: 0, waitFor: 'done' }] });
    const comRoteiro = await c.app.inject({ method: 'DELETE', url: `/api/sessions/${session.id}/script`, headers: AUTH });

    expect(comRoteiro.statusCode).toBe(204);
    expect(eventos.filter((e) => e.type === 'script.finished')).toEqual([
      { type: 'script.finished', sessionId: session.id, steps: 0, aborted: 'cancelled' },
    ]);
  });
});

describe('o roteiro num agente de verdade, com os eventos descendo pelo /ws', () => {
  let core: Core | undefined;

  afterEach(async () => {
    if (core) {
      await core.stop();
      core = undefined;
    }
  });

  it('202 { total } e script.step/script.finished em /ws?events=script', async () => {
    core = createCore({ profileDir: tmp(), dbPath: ':memory:', port: 0, token: 'T', claudeHome: tmp() });
    const c = core;
    fakeClaude(c);
    const { port, token } = await c.start();

    const ws = await c.app.inject({ method: 'POST', url: '/api/workspaces', headers: AUTH, payload: { cwd: tmp() } });
    const paneId = (ws.json() as { pane: { id: string } }).pane.id;
    const criada = await c.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: AUTH,
      payload: { paneId, kind: 'agent', agent: 'claude' },
    });
    expect(criada.statusCode).toBe(201);
    const sessionId = (criada.json() as { id: string }).id;

    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}&events=script`);
    const recebidos: BridgeEvent[] = [];
    socket.on('message', (raw: Buffer) => recebidos.push(JSON.parse(raw.toString('utf8')) as BridgeEvent));
    await new Promise<void>((res, rej) => {
      socket.once('open', () => res());
      socket.once('error', rej);
    });

    const res = await c.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/script`,
      headers: AUTH,
      payload: { version: 1, steps: [{ prompt: 'oi', typingMs: 1, pauseMs: 0, waitFor: 'none' }] },
    });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ total: 1 });

    for (let i = 0; i < 100 && !recebidos.some((e) => e.type === 'script.finished'); i += 1) {
      await new Promise((done) => setTimeout(done, 20));
    }
    socket.close();

    // O `hello` passa mesmo com filtro (R7); depois dele, só `script.*`.
    expect(recebidos.map((e) => e.type)).toEqual(['hello', 'script.step', 'script.step', 'script.finished']);
    expect(recebidos[1]).toEqual({ type: 'script.step', sessionId, index: 0, total: 1, phase: 'typing' });
    expect(recebidos[3]).toEqual({ type: 'script.finished', sessionId, steps: 1 });
  }, 30_000);
});
