/**
 * O ROTEIRO de uma sessão: uma lista de prompts que o core digita no agente,
 * um por vez, esperando ele terminar cada um. É por aqui que o `bridge ask`
 * manda o pedido ao outro agente — um roteiro de um passo.
 *
 * ## O que este módulo faz
 *
 * Ele DIGITA no PTY da sessão — o mesmo caminho do `POST
 * /api/sessions/:id/input`, caractere a caractere, com o intervalo que o passo
 * pediu — e depois ESPERA. A espera não é tempo: é o `session.state` do hook
 * do próprio agente chegando com `done`. É por isso que o runner assina o
 * `EventBus` em vez de contar segundos — o Bridge já sabe quando o agente
 * parou, e adivinhar seria pior do que perguntar.
 *
 * ## As três decisões que sustentam o resto
 *
 * 1. **Sem timeout no `waitFor`**. Um passo que demora
 *    vinte minutos é um passo que demora vinte minutos; desistir no meio
 *    deixaria o roteiro digitando o prompt seguinte por cima de um agente que
 *    ainda está trabalhando — o pior desfecho possível. Quem quer desistir
 *    tem o `DELETE`.
 * 2. **Só conta o `done` que chega DEPOIS do Enter.** O estado da sessão é um
 *    fato contínuo: se o passo anterior acabou de marcar `done`, esse `done`
 *    não é deste passo. Por isso a escuta só vale na fase `waiting`, que
 *    começa depois do `\r`.
 * 3. **Um ouvinte do bus, no construtor.** Assinar por passo (e desassinar no
 *    fim) dependeria de cada caminho de saída lembrar de limpar — e o caminho
 *    de saída inclui `cancel`, `session.exited` e o `dispose()` do core. Um
 *    ouvinte só, filtrando por `sessionId`, não tem como vazar.
 *
 * O runner NÃO apaga nada do terminal ao cancelar: o que já foi
 * digitado está na tela do agente, e "desdigitar" com backspace seria mais
 * estranho do que a linha pela metade que o dono vê.
 */
import type { ScriptInput } from './api/schemas.js';
import { ScriptRunningError } from './errors.js';
import type { EventBus } from './events.js';
import type { BridgeEvent, ScriptPhase, SessionState } from './model.js';

/** O que fazer depois do Enter de um passo. Ver `ScriptStep.waitFor`. */
export type WaitFor = 'done' | 'idle' | 'none';

/**
 * Intervalo padrão entre dois caracteres. 30 ms é o que parece digitação
 * humana rápida; `0` (um `write` só) parece colar, que é o que se quer quando
 * o prompt é longo.
 */
export const DEFAULT_TYPING_MS = 30;

/**
 * Pausa padrão entre dois passos. 1,5 s é o tempo de quem lê o que o agente
 * respondeu antes de mandar a próxima coisa — sem ela, o prompt seguinte
 * aparece no mesmo instante em que a resposta terminou.
 */
export const DEFAULT_PAUSE_MS = 1_500;

/** Um passo com TODOS os campos resolvidos (nada de `undefined` daqui pra frente). */
export interface ScriptStep {
  prompt: string;
  typingMs: number;
  pauseMs: number;
  /**
   * `'done'` espera o agente terminar o turno; `'idle'` aceita também a
   * sessão voltando pro repouso (é o passo que não provoca turno nenhum —
   * um `/clear`, por exemplo); `'none'` não espera, só pausa.
   */
  waitFor: WaitFor;
}

export interface Script {
  version: 1;
  /** O nome que o ARQUIVO de roteiro deu à sessão. O core não o usa. */
  session?: string;
  steps: ScriptStep[];
}

/**
 * O corpo validado vira roteiro: é aqui, e em nenhum outro lugar, que os
 * defaults existem. O runner trabalha só com passos resolvidos — assim
 * nenhuma decisão de tempo fica espalhada pelo caminho de execução.
 */
export function resolveScript(input: ScriptInput): Script {
  return {
    version: 1,
    session: input.session,
    steps: input.steps.map((step) => ({
      prompt: step.prompt,
      typingMs: step.typingMs ?? DEFAULT_TYPING_MS,
      pauseMs: step.pauseMs ?? DEFAULT_PAUSE_MS,
      waitFor: step.waitFor ?? 'done',
    })),
  };
}

/** O que `GET /api/sessions/:id/script` devolve. Sem roteiro: tudo zerado. */
export interface ScriptStatus {
  running: boolean;
  index: number;
  total: number;
  phase?: ScriptPhase;
}

export interface ScriptRunnerDeps {
  /** O mesmo `pty.write` do `POST /sessions/:id/input`. */
  write(sessionId: string, data: string): void;
  bus: EventBus;
  /** Injetáveis pro teste: o roteiro inteiro é feito de prazos. */
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  /** O estado da sessão AGORA — só pra saber se já há turno em curso no passo 0. */
  stateOf(sessionId: string): SessionState | undefined;
}

/** O roteiro em curso de UMA sessão. */
interface Run {
  script: Script;
  index: number;
  phase: ScriptPhase;
  /**
   * O prompt do passo corrente quebrado em pontos de código — e não em
   * unidades UTF-16. Um emoji escrito pela metade chegaria ao terminal do
   * agente como dois caracteres inválidos.
   */
  chars: string[];
  /** Quantos caracteres do passo já saíram. */
  pos: number;
  /** Digitação ou pausa em voo. `undefined` enquanto o runner espera o agente. */
  timer?: unknown;
  /**
   * A espera é a do estado que JÁ estava em curso quando o roteiro começou, e
   * não a de um passo que este runner mandou (ver `start`). Quando ela sai, o
   * passo 0 começa a ser digitado em vez de ser dado por concluído.
   */
  preWait: boolean;
}

/** O estado da sessão libera a espera deste passo? */
function accepts(waitFor: WaitFor, state: SessionState): boolean {
  if (waitFor === 'done') return state === 'done';
  if (waitFor === 'idle') return state === 'done' || state === 'idle';
  return false;
}

export class ScriptRunner {
  private runs = new Map<string, Run>();
  private off?: () => void;

  constructor(private deps: ScriptRunnerDeps) {
    this.off = deps.bus.on((event) => this.onEvent(event));
  }

  /**
   * Começa o roteiro. Lança `ScriptRunningError` se esta sessão já tem um: dois
   * roteiros digitariam no mesmo terminal ao mesmo tempo.
   *
   * Sessão OCUPADA no passo 0 — `running`, `needs-input` ou `stuck` (o dono
   * mandou o roteiro com o agente no meio de um turno, ou com um prompt de
   * permissão na tela): o roteiro espera o turno acabar antes de digitar
   * qualquer coisa. Sem isso, o primeiro prompt entraria no meio da resposta
   * corrente — ou DENTRO do diálogo de permissão — e o `done` daquele turno
   * liberaria o passo 0 sem o agente ter visto o prompt.
   */
  start(sessionId: string, script: Script): void {
    // Invariante do core, não recusa de usuário: depois do `stop()` não há
    // mais ouvinte do bus, e um roteiro começado aqui digitaria pra sempre sem
    // nunca ver um `done`. Vira 500 + log, que é o certo pra um bug do Bridge.
    if (!this.off) throw new Error('ScriptRunner já foi descartado'); // i18n-ignore: invariante do core (500 + log)
    if (this.runs.has(sessionId)) throw new ScriptRunningError(sessionId);
    const first = script.steps[0];
    if (!first) {
      // Roteiro sem passo nenhum (o zod já barra isso na API) não é erro: ele
      // simplesmente já acabou. Sem o evento, quem chamou esperaria pra sempre
      // por um fim que nunca viria.
      this.deps.bus.emit({ type: 'script.finished', sessionId, steps: 0 });
      return;
    }
    const run: Run = { script, index: 0, phase: 'typing', chars: [], pos: 0, preWait: false };
    this.runs.set(sessionId, run);

    // A pré-espera NÃO emite `script.step`: pra quem escuta, um `waiting` no
    // índice 0 antes de qualquer `typing` seria indistinguível do `waiting` que
    // vem DEPOIS do Enter do passo 0 — e é por esses eventos que quem escuta
    // acompanha o roteiro. A sequência de um passo começa sempre em `typing`.
    // Quem quiser saber que o roteiro está segurando pergunta ao `status()`.
    // `running`, `needs-input` E `stuck`: a regra é "nunca se digita
    // em cima do agente", e o prompt de permissão (`needs-input`) é justamente
    // o caso em que digitar o prompt inteiro o joga DENTRO do diálogo — o
    // `stuck` é o mesmo turno que ainda não acabou. O que libera é o `done`
    // (ou o `idle`) que chega depois da resposta do dono, pelo mesmo `accepts`
    // de qualquer outro passo.
    const state = this.deps.stateOf(sessionId);
    const busy = state === 'running' || state === 'needs-input' || state === 'stuck';
    if (first.waitFor !== 'none' && busy) {
      run.preWait = true;
      run.phase = 'waiting';
      return;
    }
    this.beginStep(sessionId, run);
  }

  /** `true` se havia roteiro. O caractere em voo termina; nenhum outro sai. */
  cancel(sessionId: string): boolean {
    const run = this.runs.get(sessionId);
    if (!run) return false;
    this.finish(sessionId, run, 'cancelled');
    return true;
  }

  /**
   * `index` é o passo que está sendo DIGITADO/esperado; depois que um passo
   * termina (fase `done`, ou `sent` num `waitFor: 'none'`) ele já aponta pro
   * PRÓXIMO — o que vai ser digitado quando a pausa acabar.
   */
  status(sessionId: string): ScriptStatus {
    const run = this.runs.get(sessionId);
    if (!run) return { running: false, index: 0, total: 0 };
    return { running: true, index: run.index, total: run.script.steps.length, phase: run.phase };
  }

  /**
   * Solta o ouvinte do bus e mata os prazos em voo — o core chama no `stop()`.
   * NÃO emite `script.finished`: quem está desligando é o Bridge inteiro, e o
   * WS que receberia o evento está fechando junto.
   */
  dispose(): void {
    this.off?.();
    this.off = undefined;
    for (const run of this.runs.values()) this.clearTimer(run);
    this.runs.clear();
  }

  private onEvent(event: BridgeEvent): void {
    if (event.type === 'session.exited') {
      const run = this.runs.get(event.id);
      if (run) this.finish(event.id, run, 'exited');
      return;
    }
    if (event.type !== 'session.state') return;
    const run = this.runs.get(event.id);
    // Fase que não é `waiting` = este estado é de outro turno (o anterior, ou
    // o `running` que o próprio prompt acabou de provocar).
    if (!run || run.phase !== 'waiting') return;
    const step = run.script.steps[run.index];
    if (!step || !accepts(step.waitFor, event.state)) return;

    if (run.preWait) {
      run.preWait = false;
      this.beginStep(event.id, run);
      return;
    }
    run.phase = 'done';
    this.emitStep(event.id, run);
    this.afterStep(event.id, run);
  }

  private beginStep(sessionId: string, run: Run): void {
    const step = run.script.steps[run.index];
    if (!step) return;
    run.phase = 'typing';
    run.chars = [...step.prompt];
    run.pos = 0;
    this.emitStep(sessionId, run);

    // `typingMs: 0` não é "digitar rápido", é colar: um `write` só, que o PTY
    // entrega ao agente num pedaço em vez de em N interrupções.
    if (step.typingMs === 0) {
      if (!this.write(sessionId, run, step.prompt)) return;
      this.send(sessionId, run);
      return;
    }
    this.typeNext(sessionId, run);
  }

  /**
   * Um caractere agora, o próximo daqui a `typingMs`. O prazo DEPOIS do último
   * caractere também existe — é o intervalo entre a última letra e o Enter, e
   * sem ele o `\r` sairia colado na letra final.
   */
  private typeNext(sessionId: string, run: Run): void {
    const step = run.script.steps[run.index];
    if (!step) return;
    const char = run.chars[run.pos];
    if (char !== undefined) {
      if (!this.write(sessionId, run, char)) return;
      run.pos += 1;
    }
    run.timer = this.deps.setTimeout(() => {
      run.timer = undefined;
      // O roteiro pode ter sido cancelado (ou a sessão ter morrido) entre o
      // agendamento e agora: aí este `run` não é mais o desta sessão.
      if (this.runs.get(sessionId) !== run) return;
      if (run.pos >= run.chars.length) this.send(sessionId, run);
      else this.typeNext(sessionId, run);
    }, step.typingMs);
  }

  /** O Enter, e a decisão de esperar ou não. */
  private send(sessionId: string, run: Run): void {
    const step = run.script.steps[run.index];
    if (!step) return;
    if (!this.write(sessionId, run, '\r')) return;
    run.phase = 'sent';
    this.emitStep(sessionId, run);

    if (step.waitFor === 'none') {
      this.afterStep(sessionId, run);
      return;
    }
    run.phase = 'waiting';
    this.emitStep(sessionId, run);
  }

  /**
   * Pausa e vai pro próximo — ou acaba, se este era o último.
   *
   * O índice anda AQUI, antes da pausa, e não quando o próximo passo começa a
   * ser digitado: o passo que acabou de terminar está CONCLUÍDO, e um `cancel`
   * (ou a morte da sessão) durante os `pauseMs` tem que contá-lo no
   * `script.finished`. Com o incremento do outro lado da pausa, um roteiro
   * cancelado 1 s depois do `done` do passo 1 relatava `steps: 0`.
   */
  private afterStep(sessionId: string, run: Run): void {
    const step = run.script.steps[run.index];
    if (!step) return;
    run.index += 1;
    if (run.index >= run.script.steps.length) {
      this.finish(sessionId, run);
      return;
    }
    run.timer = this.deps.setTimeout(() => {
      run.timer = undefined;
      if (this.runs.get(sessionId) !== run) return;
      this.beginStep(sessionId, run);
    }, step.pauseMs);
  }

  /**
   * Escreve no PTY, e devolve `false` quando a escrita FALHOU — aí o roteiro
   * acabou aqui mesmo, como `aborted: 'exited'`.
   *
   * Sem esta cerca, um `pty.write` que lança (o processo do agente morrendo no
   * meio da digitação: o `PtyHost` só passa a ignorar a sessão depois do
   * `onExit`, que é assíncrono em relação à morte) tinha dois desfechos, os
   * dois ruins. De dentro de um `setTimeout` a exceção não tem quem a pegue e
   * derruba o CORE no meio do roteiro; de dentro do ouvinte do bus ela é
   * engolida pelo `try/catch` do `EventBus` e o roteiro fica pendurado no mapa
   * pra sempre — sem timer, sem `script.finished`, e todo `POST` seguinte
   * batendo em 409 até alguém mandar o `DELETE`.
   *
   * O erro NÃO é relançado de propósito: quem chamaria de volta é um timer do
   * Node. O que quem escuta precisa saber já vai no `script.finished`.
   */
  private write(sessionId: string, run: Run, data: string): boolean {
    try {
      this.deps.write(sessionId, data);
      return true;
    } catch {
      this.finish(sessionId, run, 'exited');
      return false;
    }
  }

  private finish(sessionId: string, run: Run, aborted?: 'cancelled' | 'exited'): void {
    this.clearTimer(run);
    this.runs.delete(sessionId);
    // Passos CONCLUÍDOS: num fim normal é o roteiro inteiro; abortado, é o
    // `index`, que já anda no fim de cada passo (ver `afterStep`) — o passo em
    // curso não conta, e o que terminou e está na pausa conta.
    const steps = aborted ? run.index : run.script.steps.length;
    this.deps.bus.emit({ type: 'script.finished', sessionId, steps, ...(aborted ? { aborted } : {}) });
  }

  private clearTimer(run: Run): void {
    if (run.timer === undefined) return;
    this.deps.clearTimeout(run.timer);
    run.timer = undefined;
  }

  private emitStep(sessionId: string, run: Run): void {
    this.deps.bus.emit({
      type: 'script.step',
      sessionId,
      index: run.index,
      total: run.script.steps.length,
      phase: run.phase,
    });
  }
}
