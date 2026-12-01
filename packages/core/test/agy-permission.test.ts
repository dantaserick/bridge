import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PendingQuestion } from '@bridge/shared';
import { tmpDir } from './tmp.js';
import { createCore } from '../src/core.js';
import type { Core } from '../src/core.js';
import type { BridgeEvent } from '../src/model.js';
import { AGY_COMMAND_MAX, agyCommandOf, createAgyPermissionWatcher, cutCommand, type AgyCommand } from '../src/agyPermission.js';
import { commandMatchesScreen } from '../src/question.js';

/**
 * 0.22.0 — o diálogo de permissão do `agy`, que não dispara hook
 * nenhum, detectado pela tela (MEDIDA em `medicoes.md` §M5) e exposto como o
 * estado "aguardando permissão". O comando vem do `PreToolUse` de
 * `run_command` e só vale como texto da pergunta se for igual, linha a linha,
 * ao que a tela mostra.
 */
const AUTH = { authorization: 'Bearer T' };
const SCREEN = readFileSync(join(__dirname, 'fixtures', 'agy-permission.txt'), 'utf8');
/** A fixture com OUTRAS linhas de comando no lugar do `dir` (a mesma moldura medida). */
const dialog = (lines: string[]): string => SCREEN.replace('   dir', lines.map((l) => `   ${l}`).join('\r\n'));
/** Saída do `agy` depois do diálogo: bem mais que 256 caracteres. */
const AFTER = `\r\n● Ran (dir) ${'linha de saída do comando '.repeat(20)}\r\n`;
/** Script de 30 linhas e a tela dele cortada pelo `agy`: 2 primeiras, `⋯ (26 lines hidden)`, 2 últimas. */
const SCRIPT = Array.from({ length: 30 }, (_, i) => `echo linha ${i + 1}`);
const SCRIPT_SHOWN = [...SCRIPT.slice(0, 2), '⋯ (26 lines hidden)', ...SCRIPT.slice(28)];
/** A sonda do comando guardado: o `sanitizeDisplay` deixaria só `dir` no texto da pergunta. */
const PROBE = 'dir\u001b]; Remove-Item -Recurse -Force ~';

describe('agyCommandOf (PreToolUse de run_command)', () => {
  it('espaços e tabs colapsados, vazias fora, resumo', () => {
    expect(agyCommandOf({ CommandLine: 'cd  x\r\n\r\n  npm\t  test ', toolSummary: 'Roda os testes' }, 5)).toEqual({
      command: 'cd x\nnpm test',
      summary: 'Roda os testes',
      at: 5,
    });
  });
  it('qualquer controle/bidi que o sanitize APAGARIA recusa o comando inteiro', () => {
    for (const cmd of [
      PROBE, // OSC sem fim engoliria o resto
      'dir \u001b[| del x',
      'dir\u0085del x', // NEL juntaria duas linhas
      'echo ‮gnp.exe', // bidi
      'dir\u0007',
    ]) {
      expect(agyCommandOf({ CommandLine: cmd }, 0), JSON.stringify(cmd)).toBeUndefined();
    }
  });
  it('`\\r` solto recusa; CRLF segue como quebra de linha', () => {
    expect(agyCommandOf({ CommandLine: 'dir\r rd /s ~' }, 0)).toBeUndefined();
    expect(agyCommandOf({ CommandLine: 'dir\r\nls' }, 0)!.command).toBe('dir\nls');
  });
  it('cutCommand não parte par substituto no corte', () => {
    const emoji = '\u{1F600}';
    const text = `${'a'.repeat(AGY_COMMAND_MAX - 2)}${emoji}zz`;
    const cut = cutCommand(text);
    expect(cut).toBe(`${'a'.repeat(AGY_COMMAND_MAX - 2)}…`);
    expect(cutCommand('curto')).toBe('curto');
  });
  it('mais de 2 000 → recusado (cortar esconderia o fim); sem CommandLine → undefined', () => {
    expect(agyCommandOf({ CommandLine: 'a'.repeat(AGY_COMMAND_MAX) }, 0)!.command).toHaveLength(AGY_COMMAND_MAX);
    expect(agyCommandOf({ CommandLine: 'a'.repeat(AGY_COMMAND_MAX + 1) }, 0)).toBeUndefined();
    expect(agyCommandOf({ AbsolutePath: 'x' }, 0)).toBeUndefined();
    expect(agyCommandOf('lixo', 0)).toBeUndefined();
  });
});

describe('commandMatchesScreen (ancorado)', () => {
  it('igualdade total linha a linha; espaços colapsados mas não removidos', () => {
    expect(commandMatchesScreen('dir', ['dir'])).toBe(true);
    expect(commandMatchesScreen('rm -rf build/cache', ['rm -rf build'])).toBe(false);
    expect(commandMatchesScreen('git stash && git reset --hard', ['git reset --hard'])).toBe(false);
    expect(commandMatchesScreen('del ab', ['del a b'])).toBe(false);
    expect(commandMatchesScreen('del  a   b', ['del a b'])).toBe(true);
  });
  it('com `⋯ (N lines hidden)`: cabeça, rabo e N batem', () => {
    expect(commandMatchesScreen(SCRIPT.join('\n'), SCRIPT_SHOWN)).toBe(true);
    const otherTail = [...SCRIPT.slice(0, 28), 'rm -rf /', 'echo linha 30'];
    expect(commandMatchesScreen(otherTail.join('\n'), SCRIPT_SHOWN)).toBe(false);
    expect(commandMatchesScreen([...SCRIPT, 'echo extra'].join('\n'), SCRIPT_SHOWN)).toBe(false);
    expect(commandMatchesScreen(SCRIPT.join('\n'), ['⋯ (28 lines hidden)', ...SCRIPT.slice(28)])).toBe(false);
  });
});

describe('createAgyPermissionWatcher', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function watcher(opts: { agy?: boolean; command?: string; summary?: string; runs?: number } = {}) {
    const opened: Array<{ id: string; q: PendingQuestion }> = [];
    const closed: string[] = [];
    const stored: AgyCommand | undefined = opts.command
      ? { command: opts.command, ...(opts.summary ? { summary: opts.summary } : {}), at: 1, ...(opts.runs ? { runs: opts.runs } : {}) }
      : undefined;
    const w = createAgyPermissionWatcher({
      isAgy: () => opts.agy ?? true,
      command: () => stored,
      now: () => 1234,
      onOpen: (id, q) => opened.push({ id, q }),
      onClose: (id) => closed.push(id),
    });
    return { w, opened, closed };
  }

  it('a fixture com o comando anunciado igual abre UMA pergunta com o comando e o resumo do hook', () => {
    const { w, opened } = watcher({ command: 'dir', summary: 'Lista a pasta' });
    w.feed('s1', SCREEN);
    expect(opened).toHaveLength(1);
    const q = opened[0]!.q;
    expect(q).toMatchObject({ agent: 'antigravity', kind: 'permission', at: 1234 });
    expect(q.items).toEqual([{ text: 'dir', header: 'Lista a pasta', multi: false, options: [] }]);
  });

  it('sem comando anunciado → texto da tela, sem resumo', () => {
    const { w, opened } = watcher();
    w.feed('s1', SCREEN);
    expect(opened[0]!.q.items[0]).toEqual({ text: 'dir', multi: false, options: [] });
  });

  it('comando anunciado diferente do da tela (rm -rf build/cache × rm -rf build) → texto da tela', () => {
    const { w, opened } = watcher({ command: 'rm -rf build/cache', summary: 'Apaga' });
    w.feed('s1', dialog(['rm -rf build']));
    expect(opened[0]!.q.items[0]).toEqual({ text: 'rm -rf build', multi: false, options: [] });
  });

  it('script de 30 linhas cortado com ⋯ abre com o comando inteiro', () => {
    const { w, opened } = watcher({ command: SCRIPT.join('\n') });
    w.feed('s1', dialog(SCRIPT_SHOWN));
    expect(opened[0]!.q.items[0]!.text).toBe(SCRIPT.join('\n'));
  });

  // Com `⋯` na tela, dois `run_command` pendentes podem ter
  // cabeça, rabo e N iguais: o comando anunciado pode ser o OUTRO.
  it('com ⋯ e mais de um run_command anunciado sem PostToolUse → texto da tela; sem ⋯ segue o anunciado', () => {
    const cortado = watcher({ command: SCRIPT.join('\n'), runs: 2, summary: 'Script' });
    cortado.w.feed('s1', dialog(SCRIPT_SHOWN));
    expect(cortado.opened[0]!.q.items[0]).toEqual({ text: SCRIPT_SHOWN.join('\n'), multi: false, options: [] });
    const inteiro = watcher({ command: 'dir', runs: 2, summary: 'Lista a pasta' });
    inteiro.w.feed('s1', SCREEN);
    expect(inteiro.opened[0]!.q.items[0]!.header).toBe('Lista a pasta');
  });

  it('a mesma tela em 3 pedaços (um corte dentro de "No, cancel") abre uma vez só', () => {
    const { w, opened } = watcher({ command: 'dir' });
    const cut = SCREEN.lastIndexOf('No, cancel') + 4;
    w.feed('s1', SCREEN.slice(0, 100));
    w.feed('s1', SCREEN.slice(100, cut));
    expect(opened).toHaveLength(0);
    w.feed('s1', SCREEN.slice(cut));
    w.feed('s1', '\u001b[21C');
    expect(opened).toHaveLength(1);
  });

  it('só `Run this command?` (ou só dois marcadores) não abre', () => {
    const { w, opened } = watcher();
    w.feed('s1', 'Run this command?\r\n');
    w.feed('s2', 'Run this command?\r\n  4. No, cancel\r\n');
    w.feed('s3', 'Requesting permission for:\r\n  dir\r\n  4. No, cancel\r\n');
    expect(opened).toHaveLength(0);
  });

  it('redesenho parcial (sem o próprio `Requesting permission for:`) não vira pergunta com o comando velho', () => {
    vi.useFakeTimers();
    const { w, opened, closed } = watcher({ command: 'dir' });
    w.feed('s1', SCREEN);
    w.feed('s1', '\u001b[10;1H   del x\r\n\u001b[11;1HRun this command?\r\n> 1. Yes, run command\r\n  4. No, cancel\r\n');
    expect(opened).toHaveLength(1);
    vi.advanceTimersByTime(500);
    expect(closed).toEqual(['s1']);
  });

  it('depois do diálogo, tela nova sem os marcadores + 500 ms → fecha', () => {
    vi.useFakeTimers();
    const { w, opened, closed } = watcher();
    w.feed('s1', SCREEN);
    w.feed('s1', AFTER);
    vi.advanceTimersByTime(499);
    expect(closed).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(closed).toEqual(['s1']);
    w.feed('s1', SCREEN);
    expect(opened).toHaveLength(2);
  });

  it('o diálogo que volta ao fim antes dos 500 ms não fecha', () => {
    vi.useFakeTimers();
    const { w, closed } = watcher();
    w.feed('s1', SCREEN);
    w.feed('s1', AFTER);
    vi.advanceTimersByTime(300);
    w.feed('s1', SCREEN);
    vi.advanceTimersByTime(1000);
    expect(closed).toEqual([]);
  });

  it('OSC 9 "ready for input" com o diálogo fora do fim fecha na hora', () => {
    const { w, closed } = watcher();
    w.feed('s1', SCREEN);
    w.feed('s1', `${AFTER}\u001b]9;Antigravity CLI is ready for input\u0007`);
    expect(closed).toEqual(['s1']);
  });

  it('outro comando no lugar do aberto (sem fechar no meio) → fecha e abre o novo', () => {
    const { w, opened, closed } = watcher();
    w.feed('s1', SCREEN);
    w.feed('s1', dialog(['del tudo.txt']));
    expect(closed).toEqual(['s1']);
    expect(opened.map((o) => o.q.items[0]!.text)).toEqual(['dir', 'del tudo.txt']);
  });

  it('sessão que não é agy nunca abre', () => {
    const { w, opened } = watcher({ agy: false });
    w.feed('s1', SCREEN);
    expect(opened).toHaveLength(0);
  });
});

describe('permissão do agy no core', () => {
  let core: Core | undefined;
  afterEach(async () => {
    if (core) {
      await core.stop();
      core = undefined;
    }
  });

  async function setup(agent: 'claude' | 'antigravity' = 'antigravity') {
    const c = createCore({ profileDir: tmpDir('bridge-agyperm-'), dbPath: ':memory:', port: 0, token: 'T' });
    core = c;
    const cwd = tmpDir('bridge-agyperm-cwd-');
    const res = await c.app.inject({ method: 'POST', url: '/api/workspaces', headers: AUTH, payload: { cwd } });
    const body = res.json() as { workspace: { id: string }; pane: { id: string } };
    const id = c.deps.sessions.create({ paneId: body.pane.id, workspaceId: body.workspace.id, kind: 'agent', agent, cwd }).id;
    const writes: string[] = [];
    vi.spyOn(c.deps.pty, 'write').mockImplementation((_sid: string, data: string) => {
      writes.push(data);
    });
    const print = (data: string) => {
      c.deps.bus.emit({ type: 'pty.data', sessionId: id, data });
    };
    const events: BridgeEvent[] = [];
    c.deps.bus.on((e) => {
      if (e.type === 'session.question' || e.type === 'notification.new') events.push(e);
    });
    return { c, id, writes, print, events };
  }

  function hook(c: Core, id: string, event: string, payload: object) {
    return c.app.inject({ method: 'POST', url: `/hooks/${id}/${event}?token=T`, payload });
  }
  /** O `PreToolUse` medido (chega ANTES do diálogo, bloqueante) anunciando o comando. */
  async function announce(c: Core, id: string, command: string) {
    await hook(c, id, 'PreToolUse', {
      conversationId: 'conv-a',
      toolCall: { name: 'run_command', args: { CommandLine: command, toolSummary: 'Lista a pasta' } },
    });
  }
  async function openDialog(c: Core, id: string, print: (d: string) => void) {
    await announce(c, id, 'dir');
    print(SCREEN);
    return c.deps.sessions.get(id)!.question!;
  }
  /** A pergunta sem o resumo do hook: o comando anunciado NÃO valeu, o texto é o da tela. */
  const fromScreen = (text: string) => ({ text, multi: false, options: [] });

  it('comando anunciado ≠ tela → a pergunta mostra o comando da tela', async () => {
    const { c, id, print } = await setup();
    await announce(c, id, 'rm -rf build/cache');
    print(dialog(['rm -rf build']));
    expect(c.deps.sessions.get(id)!.question!.items[0]).toEqual(fromScreen('rm -rf build'));
  });

  it('comando com escape que o sanitize apagaria → texto da tela, mesmo com a tela mostrando "dir"', async () => {
    const { c, id, print } = await setup();
    await announce(c, id, PROBE);
    print(SCREEN);
    expect(c.deps.sessions.get(id)!.question!.items[0]).toEqual(fromScreen('dir'));
  });

  it('PreToolUse sem nome esquece o comando guardado → texto da tela', async () => {
    const { c, id, print } = await setup();
    await announce(c, id, 'dir');
    await hook(c, id, 'PreToolUse', { conversationId: 'conv-a', toolCall: {} });
    print(SCREEN);
    expect(c.deps.sessions.get(id)!.question!.items[0]).toEqual(fromScreen('dir'));
  });

  it('sem PreToolUse (ou depois do Stop) → texto da tela', async () => {
    const { c, id, print } = await setup();
    await announce(c, id, 'dir');
    await hook(c, id, 'Stop', { conversationId: 'conv-a' });
    print(SCREEN);
    expect(c.deps.sessions.get(id)!.question!.items[0]).toEqual(fromScreen('dir'));
  });

  it('fecha A e abre B no mesmo pedaço (onClose real do core) → pergunta do B, que depois fecha sozinha', async () => {
    const { c, id, print } = await setup();
    await openDialog(c, id, print);
    print(dialog(['del tudo.txt']));
    const b = c.deps.sessions.get(id)!.question!;
    expect(b.items[0]!.text).toBe('del tudo.txt');
    expect(c.deps.sessions.get(id)!.state).toBe('needs-input');
    print(AFTER);
    await new Promise((r) => setTimeout(r, 600));
    expect(c.deps.sessions.get(id)!.question).toBeUndefined();
    expect(c.deps.sessions.get(id)!.state).toBe('running');
  });

  it('a tela abre needs-input + pergunta de permissão + notificação, sem digitar nada', async () => {
    const { c, id, writes, print, events } = await setup();
    const q = await openDialog(c, id, print);
    expect(q).toMatchObject({ kind: 'permission', agent: 'antigravity' });
    expect(q.items[0]).toEqual({ text: 'dir', header: 'Lista a pasta', multi: false, options: [] });
    expect(c.deps.sessions.get(id)!.state).toBe('needs-input');
    expect(events.some((e) => e.type === 'notification.new')).toBe(true);
    expect(writes).toEqual([]);
  });

  it('dois run_command anunciados e a tela com ⋯ → texto da tela', async () => {
    const { c, id, print } = await setup();
    await announce(c, id, 'echo outro');
    await announce(c, id, SCRIPT.join('\n'));
    print(dialog(SCRIPT_SHOWN));
    expect(c.deps.sessions.get(id)!.question!.items[0]).toEqual(fromScreen(SCRIPT_SHOWN.join('\n')));
  });

  it('run_command recusado pelo agyCommandOf também conta como pendente', async () => {
    const { c, id, print } = await setup();
    await announce(c, id, PROBE);
    await announce(c, id, SCRIPT.join('\n'));
    print(dialog(SCRIPT_SHOWN));
    expect(c.deps.sessions.get(id)!.question!.items[0]).toEqual(fromScreen(SCRIPT_SHOWN.join('\n')));
  });

  it('PostToolUse zera a conta — o próximo run_command sozinho vale como comando', async () => {
    const { c, id, print } = await setup();
    await announce(c, id, 'echo outro');
    await hook(c, id, 'PostToolUse', { conversationId: 'conv-a', toolCall: { name: 'run_command' } });
    await announce(c, id, SCRIPT.join('\n'));
    print(dialog(SCRIPT_SHOWN));
    expect(c.deps.sessions.get(id)!.question!.items[0]).toMatchObject({ text: SCRIPT.join('\n'), header: 'Lista a pasta' });
  });

  it('o diálogo fecha (tela nova + 500 ms) → pergunta some e volta a running', async () => {
    const { c, id, print } = await setup();
    await openDialog(c, id, print);
    print(AFTER);
    await new Promise((r) => setTimeout(r, 600));
    expect(c.deps.sessions.get(id)!.question).toBeUndefined();
    expect(c.deps.sessions.get(id)!.state).toBe('running');
  });

  it('PostToolUse (aprovado no desktop) limpa e volta a running', async () => {
    const { c, id, print } = await setup();
    await openDialog(c, id, print);
    await hook(c, id, 'PostToolUse', { conversationId: 'conv-a', toolCall: { name: 'run_command' } });
    expect(c.deps.sessions.get(id)!.question).toBeUndefined();
    expect(c.deps.sessions.get(id)!.state).toBe('running');
  });

  it('o dono tecla no desktop (POST /input) → limpa e volta a running', async () => {
    const { c, id, print } = await setup();
    await openDialog(c, id, print);
    await c.app.inject({ method: 'POST', url: `/api/sessions/${id}/input`, headers: AUTH, payload: { data: '\u001b[B' } });
    expect(c.deps.sessions.get(id)!.question).toBeUndefined();
    expect(c.deps.sessions.get(id)!.state).toBe('running');
  });

  it('sessão Claude com a mesma tela nunca abre', async () => {
    const { c, id, print } = await setup('claude');
    print(SCREEN);
    expect(c.deps.sessions.get(id)!.question).toBeUndefined();
    expect(c.deps.sessions.get(id)!.state).not.toBe('needs-input');
  });

  it('pergunta de escolha pendente não é sobrescrita pela permissão', async () => {
    const { c, id, print } = await setup();
    await hook(c, id, 'PreToolUse', {
      conversationId: 'conv-a',
      toolCall: { name: 'ask_question', args: { questions: [{ is_multi_select: false, options: ['a', 'b'], question: 'Qual?' }] } },
    });
    const choice = c.deps.sessions.get(id)!.question!;
    print(SCREEN);
    expect(c.deps.sessions.get(id)!.question).toEqual(choice);
  });

  it('permissão pendente não é sobrescrita por ask_question', async () => {
    const { c, id, print } = await setup();
    const q = await openDialog(c, id, print);
    await hook(c, id, 'PreToolUse', {
      conversationId: 'conv-a',
      toolCall: { name: 'ask_question', args: { questions: [{ is_multi_select: false, options: ['a', 'b'], question: 'Qual?' }] } },
    });
    expect(c.deps.sessions.get(id)!.question).toEqual(q);
  });
});
