/**
 * O roteiro sem nenhum I/O: o `write` é um array, os
 * timers são uma fila que o teste roda na mão e o `EventBus` é o de verdade —
 * é ele que liga o `session.state` do hook ao passo que está esperando.
 *
 * O que estes testes existem pra travar: a ORDEM dos `write` (é ela que o
 * terminal do agente vê), o instante em que um `done` conta (o que chega ANTES
 * do Enter é do turno anterior, não deste passo) e o fato de que `cancel` e
 * `session.exited` não deixam mais nenhum caractere escapar depois.
 */
import { describe, expect, it } from 'vitest';
import { EventBus } from '../src/events.js';
import { ScriptRunningError } from '../src/errors.js';
import { ScriptRunner, resolveScript } from '../src/scriptRunner.js';
import type { Script, ScriptStep } from '../src/scriptRunner.js';
import type { BridgeEvent, SessionState } from '../src/model.js';

const SID = 'sess-1';

interface FakeTimer {
  id: number;
  ms: number;
  fn: () => void;
}

/** Um passo já resolvido, com os defaults do teste (nada de espera real). */
function step(prompt: string, over: Partial<ScriptStep> = {}): ScriptStep {
  return { prompt, typingMs: 0, pauseMs: 0, waitFor: 'done', ...over };
}

function script(...steps: ScriptStep[]): Script {
  return { version: 1, steps };
}

class Harness {
  readonly writes: string[] = [];
  readonly events: BridgeEvent[] = [];
  readonly bus = new EventBus(() => undefined);
  readonly runner: ScriptRunner;
  /** O que o `stateOf` responde — o estado da sessão AGORA, como o core vê. */
  state: SessionState | undefined = 'idle';
  /** A n-ésima escrita (1-based) lança em vez de escrever. */
  falharNoWrite: number | undefined;
  private timers: FakeTimer[] = [];
  private nextId = 1;

  constructor() {
    // ANTES do runner: assim o array de eventos guarda o `session.state` que
    // dispara e, logo em seguida, o `script.step` que ele provocou.
    this.bus.on((e) => this.events.push(e));
    this.runner = new ScriptRunner({
      write: (_sessionId, data) => {
        // O PTY morrendo no meio da digitação: `pty.write` lança em vez de
        // engolir. `falharNoWrite` é o número da chamada (1-based) que explode.
        if (this.falharNoWrite !== undefined && this.writes.length + 1 === this.falharNoWrite) {
          throw new Error('pty morreu');
        }
        this.writes.push(data);
      },
      bus: this.bus,
      setTimeout: (fn, ms) => {
        const id = this.nextId;
        this.nextId += 1;
        this.timers.push({ id, ms, fn });
        return id;
      },
      clearTimeout: (handle) => {
        this.timers = this.timers.filter((t) => t.id !== handle);
      },
      stateOf: () => this.state,
    });
  }

  /** Roda o timer mais antigo; `false` se não havia nenhum pendente. */
  tick(): boolean {
    const next = this.timers.shift();
    if (!next) return false;
    next.fn();
    return true;
  }

  /** Roda até a fila secar. O teto só existe pra um bug não travar a suíte. */
  drain(max = 500): void {
    for (let i = 0; i < max && this.tick(); i += 1);
  }

  /** Os prazos pendentes, em ms, na ordem em que foram agendados. */
  pending(): number[] {
    return this.timers.map((t) => t.ms);
  }

  emitState(state: SessionState, id = SID): void {
    this.bus.emit({ type: 'session.state', id, state, stateSince: 0 });
  }

  exited(id = SID): void {
    this.bus.emit({ type: 'session.exited', id, exitCode: 0 });
  }

  /** `0:typing`, `0:sent`, … — o que a UI/CLI enxerga, na ordem. */
  phases(): string[] {
    return this.events
      .filter((e): e is Extract<BridgeEvent, { type: 'script.step' }> => e.type === 'script.step')
      .map((e) => `${e.index}:${e.phase}`);
  }

  finished(): Extract<BridgeEvent, { type: 'script.finished' }>[] {
    return this.events.filter((e): e is Extract<BridgeEvent, { type: 'script.finished' }> => e.type === 'script.finished');
  }
}

describe('resolveScript — os defaults', () => {
  it('sem typingMs/pauseMs/waitFor: 30 ms, 1500 ms e esperar o done', () => {
    const resolved = resolveScript({ version: 1, steps: [{ prompt: 'oi' }] });
    expect(resolved).toEqual({ version: 1, session: undefined, steps: [{ prompt: 'oi', typingMs: 30, pauseMs: 1500, waitFor: 'done' }] });
  });

  it('o que veio no corpo manda — inclusive o zero, que não é "ausente"', () => {
    const resolved = resolveScript({
      version: 1,
      session: 'roteiro-do-dono',
      steps: [{ prompt: 'oi', typingMs: 0, pauseMs: 0, waitFor: 'none' }],
    });
    expect(resolved.session).toBe('roteiro-do-dono');
    expect(resolved.steps[0]).toEqual({ prompt: 'oi', typingMs: 0, pauseMs: 0, waitFor: 'none' });
  });
});

describe('ScriptRunner — digitação', () => {
  it('typingMs > 0: um write por caractere, na ordem, e o \\r por último', () => {
    const h = new Harness();
    h.runner.start(SID, script(step('cri', { typingMs: 7, waitFor: 'none' })));
    h.drain();
    expect(h.writes).toEqual(['c', 'r', 'i', '\r']);
  });

  it('typingMs: 0 → o prompt inteiro num write só (o \\r continua à parte)', () => {
    const h = new Harness();
    h.runner.start(SID, script(step('cri', { waitFor: 'none' })));
    h.drain();
    expect(h.writes).toEqual(['cri', '\r']);
  });

  it('o intervalo agendado entre dois caracteres é o typingMs', () => {
    const h = new Harness();
    h.runner.start(SID, script(step('ab', { typingMs: 7, waitFor: 'none' })));
    expect(h.writes).toEqual(['a']);
    expect(h.pending()).toEqual([7]);
  });
});

describe('ScriptRunner — a espera do done', () => {
  it('done que chega ANTES do \\r não libera; o de depois libera', () => {
    const h = new Harness();
    h.runner.start(SID, script(step('ab', { typingMs: 7 })));
    expect(h.writes).toEqual(['a']);

    // O turno anterior terminando no meio da digitação: não é deste passo.
    h.emitState('done');
    h.drain();
    expect(h.phases()).toEqual(['0:typing', '0:sent', '0:waiting']);
    expect(h.finished()).toHaveLength(0);

    h.emitState('done');
    expect(h.phases()).toEqual(['0:typing', '0:sent', '0:waiting', '0:done']);
    expect(h.finished()).toEqual([{ type: 'script.finished', sessionId: SID, steps: 1 }]);
  });

  it("waitFor 'idle' aceita done E idle; waitFor 'done' ignora o idle", () => {
    const comIdle = new Harness();
    comIdle.runner.start(SID, script(step('a', { waitFor: 'idle' })));
    comIdle.drain();
    comIdle.emitState('idle');
    expect(comIdle.finished()).toHaveLength(1);

    const comDone = new Harness();
    comDone.runner.start(SID, script(step('a', { waitFor: 'done' })));
    comDone.drain();
    comDone.emitState('idle');
    expect(comDone.finished()).toHaveLength(0);
    comDone.emitState('done');
    expect(comDone.finished()).toHaveLength(1);
  });

  it('estado de OUTRA sessão não libera o passo', () => {
    const h = new Harness();
    h.runner.start(SID, script(step('a')));
    h.drain();
    h.emitState('done', 'sess-outra');
    expect(h.finished()).toHaveLength(0);
  });

  it("waitFor 'none' não espera nada: do sent vai direto pra pausa", () => {
    const h = new Harness();
    h.runner.start(SID, script(step('a', { waitFor: 'none', pauseMs: 900 }), step('b', { waitFor: 'none' })));
    expect(h.phases()).toEqual(['0:typing', '0:sent']);
    expect(h.pending()).toEqual([900]);
    expect(h.writes).toEqual(['a', '\r']);

    h.tick();
    expect(h.phases()).toEqual(['0:typing', '0:sent', '1:typing', '1:sent']);
    expect(h.writes).toEqual(['a', '\r', 'b', '\r']);
    expect(h.finished()).toEqual([{ type: 'script.finished', sessionId: SID, steps: 2 }]);
  });

  it('a pausa entre dois passos é o pauseMs do passo que acabou', () => {
    const h = new Harness();
    h.runner.start(SID, script(step('a', { pauseMs: 4200 }), step('b')));
    h.emitState('done');
    expect(h.pending()).toEqual([4200]);
    expect(h.writes).toEqual(['a', '\r']);

    h.tick();
    expect(h.writes).toEqual(['a', '\r', 'b', '\r']);
  });

  it('sessão JÁ running: espera o done corrente antes do passo 0', () => {
    const h = new Harness();
    h.state = 'running';
    h.runner.start(SID, script(step('a'), step('b')));

    // A pré-espera NÃO emite evento nenhum: um `waiting` no índice 0 antes de
    // qualquer `typing` seria indistinguível do `waiting` de depois do Enter,
    // e é por esses eventos que quem escuta acompanha o roteiro. Só o `status()`
    // conta que o roteiro está segurando.
    expect(h.writes).toEqual([]);
    expect(h.phases()).toEqual([]);
    expect(h.runner.status(SID)).toEqual({ running: true, index: 0, total: 2, phase: 'waiting' });

    h.emitState('done');
    expect(h.writes).toEqual(['a', '\r']);
    expect(h.phases()).toEqual(['0:typing', '0:sent', '0:waiting']);
  });

  it('sessão em needs-input: o roteiro NÃO digita dentro do prompt de permissão', () => {
    const h = new Harness();
    // O caso que motiva a regra: o agente parou pedindo permissão (`Bash: …?`) e o
    // dono manda o roteiro. Digitar aqui joga o prompt inteiro DENTRO do
    // diálogo — e o `done` do turno liberaria o passo 0 sem o agente ter
    // visto o prompt.
    h.state = 'needs-input';
    h.runner.start(SID, script(step('a'), step('b')));

    expect(h.writes).toEqual([]);
    expect(h.phases()).toEqual([]);
    expect(h.runner.status(SID)).toEqual({ running: true, index: 0, total: 2, phase: 'waiting' });

    // O dono responde, o agente termina o turno: é o `done` que libera, pelo
    // mesmo `accepts` de qualquer outro passo.
    h.emitState('done');
    expect(h.writes).toEqual(['a', '\r']);
    expect(h.phases()).toEqual(['0:typing', '0:sent', '0:waiting']);
  });

  it('sessão em stuck também pré-espera: é o mesmo turno que não acabou', () => {
    const h = new Harness();
    h.state = 'stuck';
    h.runner.start(SID, script(step('a')));
    expect(h.writes).toEqual([]);
    expect(h.runner.status(SID)).toEqual({ running: true, index: 0, total: 1, phase: 'waiting' });

    h.emitState('done');
    expect(h.writes).toEqual(['a', '\r']);
  });

  it('sessão idle não pré-espera: o passo 0 é digitado na hora', () => {
    const h = new Harness();
    h.state = 'idle';
    h.runner.start(SID, script(step('a')));
    expect(h.writes).toEqual(['a', '\r']);
  });

  it("sessão running com waitFor 'none' no passo 0 não espera ninguém", () => {
    const h = new Harness();
    h.state = 'running';
    h.runner.start(SID, script(step('a', { waitFor: 'none' })));
    expect(h.writes).toEqual(['a', '\r']);
  });
});

describe('ScriptRunner — interrupções', () => {
  it('cancel no meio: script.finished aborted cancelled e nenhum write depois', () => {
    const h = new Harness();
    h.runner.start(SID, script(step('abc', { typingMs: 7 }), step('d')));
    expect(h.writes).toEqual(['a']);

    expect(h.runner.cancel(SID)).toBe(true);
    expect(h.finished()).toEqual([{ type: 'script.finished', sessionId: SID, steps: 0, aborted: 'cancelled' }]);

    h.drain();
    h.emitState('done');
    h.drain();
    expect(h.writes).toEqual(['a']);
    expect(h.runner.status(SID)).toEqual({ running: false, index: 0, total: 0 });
  });

  it('cancel sem roteiro nenhum devolve false e não emite nada', () => {
    const h = new Harness();
    expect(h.runner.cancel(SID)).toBe(false);
    expect(h.events).toHaveLength(0);
  });

  it('session.exited: script.finished aborted exited, com os passos já concluídos', () => {
    const h = new Harness();
    h.runner.start(SID, script(step('a'), step('b')));
    h.emitState('done');
    h.tick();
    expect(h.writes).toEqual(['a', '\r', 'b', '\r']);

    h.exited();
    expect(h.finished()).toEqual([{ type: 'script.finished', sessionId: SID, steps: 1, aborted: 'exited' }]);

    h.emitState('done');
    h.drain();
    expect(h.writes).toEqual(['a', '\r', 'b', '\r']);
  });

  it('cancel DURANTE a pausa conta o passo que acabou: steps 1', () => {
    const h = new Harness();
    h.runner.start(SID, script(step('a', { pauseMs: 900 }), step('b')));
    h.emitState('done');
    // O passo 0 terminou e o roteiro está na pausa — nada foi digitado do 1.
    expect(h.writes).toEqual(['a', '\r']);

    expect(h.runner.cancel(SID)).toBe(true);
    expect(h.finished()).toEqual([{ type: 'script.finished', sessionId: SID, steps: 1, aborted: 'cancelled' }]);

    h.drain();
    expect(h.writes).toEqual(['a', '\r']);
  });

  it('session.exited durante a pausa também conta o passo concluído', () => {
    const h = new Harness();
    h.runner.start(SID, script(step('a', { pauseMs: 900 }), step('b')));
    h.emitState('done');
    h.exited();
    expect(h.finished()).toEqual([{ type: 'script.finished', sessionId: SID, steps: 1, aborted: 'exited' }]);
  });

  it('write que explode num timer: finished exited, e a sessão volta a aceitar roteiro', () => {
    const h = new Harness();
    h.falharNoWrite = 2;
    h.runner.start(SID, script(step('abc', { typingMs: 7 }), step('d')));
    expect(h.writes).toEqual(['a']);

    // O segundo caractere sai de dentro de um `setTimeout`: sem a cerca, esta
    // exceção não teria quem a pegasse e derrubaria o core inteiro.
    expect(() => h.drain()).not.toThrow();
    expect(h.finished()).toEqual([{ type: 'script.finished', sessionId: SID, steps: 0, aborted: 'exited' }]);
    expect(h.writes).toEqual(['a']);
    expect(h.runner.status(SID)).toEqual({ running: false, index: 0, total: 0 });

    // E o roteiro não ficou pendurado no mapa: um POST novo não bate em 409.
    h.falharNoWrite = undefined;
    h.runner.start(SID, script(step('d', { waitFor: 'none' })));
    expect(h.writes).toEqual(['a', 'd', '\r']);
  });

  it('write que explode na liberação da pré-espera não deixa o roteiro pendurado', () => {
    const h = new Harness();
    h.state = 'running';
    h.runner.start(SID, script(step('a')));
    h.falharNoWrite = 1;

    // Aqui a escrita sai de dentro do ouvinte do bus, cujo `try/catch` engoliria
    // a exceção e deixaria o roteiro preso em `typing` pra sempre.
    h.emitState('done');
    expect(h.finished()).toEqual([{ type: 'script.finished', sessionId: SID, steps: 0, aborted: 'exited' }]);
    expect(h.runner.status(SID).running).toBe(false);
  });

  it('roteiro sem passo nenhum já nasce terminado', () => {
    const h = new Harness();
    h.runner.start(SID, { version: 1, steps: [] });
    expect(h.finished()).toEqual([{ type: 'script.finished', sessionId: SID, steps: 0 }]);
    expect(h.runner.status(SID).running).toBe(false);
  });

  it('start depois do dispose é invariante quebrada, não recusa de usuário', () => {
    const h = new Harness();
    h.runner.dispose();
    expect(() => h.runner.start(SID, script(step('a')))).toThrow(/descartado/);
  });

  it('segundo start na MESMA sessão é recusado; noutra sessão roda em paralelo', () => {
    const h = new Harness();
    h.runner.start(SID, script(step('a')));
    let thrown: unknown;
    try {
      h.runner.start(SID, script(step('b')));
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ScriptRunningError);
    expect((thrown as ScriptRunningError).code).toBe('script-running');

    h.runner.start('sess-2', script(step('b', { waitFor: 'none' })));
    expect(h.writes).toEqual(['a', '\r', 'b', '\r']);
  });

  it('dispose: solta o ouvinte do bus e mata o timer em voo', () => {
    const h = new Harness();
    h.runner.start(SID, script(step('abc', { typingMs: 7 })));
    h.runner.dispose();

    h.drain();
    h.emitState('done');
    h.exited();
    expect(h.writes).toEqual(['a']);
    expect(h.finished()).toHaveLength(0);
  });
});

describe('ScriptRunner — status', () => {
  it('sem roteiro: running false, index e total zerados', () => {
    const h = new Harness();
    expect(h.runner.status(SID)).toEqual({ running: false, index: 0, total: 0 });
  });

  it('em curso: acompanha índice e fase passo a passo', () => {
    const h = new Harness();
    h.runner.start(SID, script(step('a', { typingMs: 7 }), step('b')));
    expect(h.runner.status(SID)).toEqual({ running: true, index: 0, total: 2, phase: 'typing' });

    h.drain();
    expect(h.runner.status(SID)).toEqual({ running: true, index: 0, total: 2, phase: 'waiting' });

    // O `done` do passo 0 já faz o índice apontar pro passo 1: é ele que está
    // pendurado na pausa, e é o que um `cancel` agora contaria como concluído.
    h.emitState('done');
    expect(h.runner.status(SID)).toEqual({ running: true, index: 1, total: 2, phase: 'done' });

    h.tick();
    expect(h.runner.status(SID)).toEqual({ running: true, index: 1, total: 2, phase: 'waiting' });

    h.emitState('done');
    expect(h.runner.status(SID)).toEqual({ running: false, index: 0, total: 0 });
  });
});

describe('ScriptRunner — o passo carrega o total pra barra da UI', () => {
  it('index e total em todo script.step', () => {
    const h = new Harness();
    h.runner.start(SID, script(step('a', { waitFor: 'none' }), step('b', { waitFor: 'none' })));
    h.drain();
    const emitted = h.events.filter((e): e is Extract<BridgeEvent, { type: 'script.step' }> => e.type === 'script.step');
    expect(emitted.every((e) => e.total === 2 && e.sessionId === SID)).toBe(true);
    expect(emitted.map((e) => e.index)).toEqual([0, 0, 1, 1]);
  });
});
