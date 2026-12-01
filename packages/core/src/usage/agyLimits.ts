/**
 * Os limites de cota do Antigravity.
 *
 * De onde vêm: `agy -p "/usage" --output-format json` (medição M4, 22/10). O
 * comando roda sem turno de modelo (`num_turns` 0, cerca de 1 s) e devolve
 * `command.data.groups[].buckets[]` com `remaining_fraction` (0–1) e
 * `reset_time` (ISO). Cada bucket vira uma `UsageLimitWindow` de chave
 * `agy:<bucket.id>`, que convive com as do Claude no mesmo `usage_limits`.
 *
 * O `agy` não grava a cota em disco, então a leitura é um processo: por isso a
 * agenda (`createAgyLimitsReader`) segura uma leitura em voo por vez e no
 * máximo uma a cada 60 s, por mais gatilhos que cheguem juntos.
 */
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { AGY_WINDOW_PREFIX, sanitizeDisplay, t, type Language, type UsageLimitWindow } from '@bridge/shared';
import { resolveSpawn } from '../pty.js';
import { clampPct } from './limits.js';

/** Mesmo teto de janelas do payload do Claude (`MAX_RATE_LIMIT_WINDOWS`). */
const MAX_AGY_WINDOWS = 16;
/** Intervalo mínimo entre leituras não forçadas. */
export const AGY_READ_MIN_MS = 60_000;
/** Os argumentos de M4. `--print-timeout` é o do `agy`; o nosso, duro, é o `AGY_RUN_TIMEOUT_MS`. */
export const AGY_USAGE_ARGS = ['-p', '/usage', '--output-format', 'json', '--print-timeout', '20s'] as const;
const AGY_RUN_TIMEOUT_MS = 25_000;
const AGY_STDOUT_MAX = 256 * 1024;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * O stdout do `/usage` virado em janelas, na ordem do payload.
 *
 * `null` = a LEITURA falhou (JSON inválido, `status` ≠ `SUCCESS`, sem
 * `command.data.groups`) e quem chamou mantém o último snapshot. Bucket fora
 * do formato sai sozinho — um grupo novo ou um campo ausente não pode apagar
 * os outros. O nome do grupo vem de fora e vai pra tela: sai sanitizado.
 */
export function parseAgyUsage(stdout: string, seenAt: number, lang: Language): UsageLimitWindow[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!isObject(parsed) || parsed.status !== 'SUCCESS') return null;
  const command = parsed.command;
  const data = isObject(command) ? command.data : undefined;
  const groups = isObject(data) ? data.groups : undefined;
  if (!Array.isArray(groups)) return null;

  const windows: UsageLimitWindow[] = [];
  for (const group of groups) {
    if (!isObject(group) || !Array.isArray(group.buckets)) continue;
    const name = sanitizeDisplay(group.name, 60);
    for (const bucket of group.buckets) {
      if (windows.length >= MAX_AGY_WINDOWS) return windows;
      if (!isObject(bucket) || typeof bucket.id !== 'string' || bucket.id.length === 0) continue;
      const fraction = bucket.remaining_fraction;
      if (typeof fraction !== 'number' || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) continue;
      const resetMs = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : NaN;
      if (!Number.isFinite(resetMs)) continue;
      windows.push({
        window: AGY_WINDOW_PREFIX + bucket.id,
        label: bucketLabel(bucket.window, bucket.id, lang),
        usedPct: clampPct((1 - fraction) * 100),
        resetsAt: Math.floor(resetMs / 1000),
        seenAt,
        agent: 'antigravity',
        ...(name ? { group: name } : {}),
      });
    }
  }
  return windows;
}

/** `5h`/`weekly` pelo catálogo; janela desconhecida sai com o valor cru, limpo. */
function bucketLabel(window: unknown, id: string, lang: Language): string {
  if (window === '5h') return t(lang, 'core.uso.janela.cincoHoras');
  if (window === 'weekly') return t(lang, 'core.uso.janela.semana');
  return sanitizeDisplay(typeof window === 'string' && window ? window : id, 64);
}

export interface AgyLimitsReaderDeps {
  run(): Promise<string>;
  now(): number;
  onLimits(windows: UsageLimitWindow[]): void;
  lang(): Language;
}

export interface AgyLimitsReader {
  /** `force=false` ignora o pedido se a última leitura tem menos de 60 s. Nunca rejeita. */
  read(force?: boolean): Promise<void>;
  /** Quando a última leitura COMEÇOU (0 = nunca leu). */
  lastReadAt(): number;
}

/**
 * A agenda de leitura. Quem chama (boot, `Stop`, timer de 5 min, rota de
 * refresh) não precisa coordenar nada: pedido com leitura em voo recebe a
 * mesma promise, e o intervalo de 60 s conta do COMEÇO da última tentativa —
 * inclusive a que falhou, pra um `agy` deslogado não virar um spawn por `Stop`.
 */
export function createAgyLimitsReader(deps: AgyLimitsReaderDeps): AgyLimitsReader {
  let inFlight: Promise<void> | undefined;
  let last: number | undefined;

  async function once(): Promise<void> {
    try {
      const windows = parseAgyUsage(await deps.run(), deps.now(), deps.lang());
      if (windows) deps.onLimits(windows);
    } catch {
      // `agy` ausente, deslogado ou estourou o prazo: fica o último snapshot.
    }
  }

  return {
    read(force = false): Promise<void> {
      if (inFlight) return inFlight;
      const now = deps.now();
      if (!force && last !== undefined && now - last < AGY_READ_MIN_MS) return Promise.resolve();
      last = now;
      inFlight = once().finally(() => {
        inFlight = undefined;
      });
      return inFlight;
    },
    lastReadAt: () => last ?? 0,
  };
}

/**
 * Roda o `/usage` do `agy` instalado e devolve o stdout.
 *
 * `.exe` direto e `.cmd`/`.bat` por `cmd.exe /c` com argv de verdade
 * (`resolveSpawn`, a regra do PTY) — nunca `shell: true` e nunca shell POSIX
 * (o MSYS do Git Bash troca `/usage` por um caminho, M4).
 * O env vai sem `BRIDGE_*`: esta chamada não é sessão do Bridge, e o hook do
 * `agy` não pode reportar um turno fantasma pro core. O cwd é o `%TEMP%` pra o
 * `agy` não abrir conversa no projeto de ninguém.
 *
 * SEM `windowsHide` (27/10/2026): no libuv ele vira `CREATE_NO_WINDOW`, que
 * aloca um console NOVO pro `agy` a cada poll; no Windows 11 esse console é
 * entregue ao Windows Terminal (terminal padrão), e na partida a frio ele
 * mostra a janela por ~60 ms — a "piscada a cada 5 min". Sem a flag o `agy`
 * herda o console oculto do core (o shell sobe o core com `windowsHide`, que
 * é um console sem janela): zero console novo, zero janela. Medido com um
 * vigia de janelas: 6 `conhost` filhos do `agy` e 1 janela visível em 5 polls
 * com a flag; nenhum dos dois sem ela. Pré-requisito: o core TER um console
 * (sidecar com `windowsHide`, ou um terminal no `dev:core`) — um core sem
 * console nenhum faria o `agy` abrir um console visível pelos 5 s inteiros.
 *
 * O que sobrou depois disso (0.22.2) era do próprio `agy`: o auto-updater em
 * background, a cada 15 min, roda `agy --version` num console novo (o
 * `conhost` nasce filho do `agy`, não nosso) — daí a piscada ter caído de 5
 * pra 15 min e não sumido. `AGY_CLI_DISABLE_AUTO_UPDATE=true` no env da
 * sonda desliga esse caminho; medido: zero `--bg-updater`, zero console,
 * zero Windows Terminal, com a saída do `/usage` igual.
 */
export function runAgyUsage(bin: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (!key.toUpperCase().startsWith('BRIDGE_')) env[key] = value;
    }
    // O auto-updater do `agy` acorda a cada 15 min em QUALQUER invocação e
    // roda `agy --version` num console novo, que o Windows Terminal pisca na
    // tela (27/10/2026). A sonda de cota não é hora de atualizar ninguém; o
    // `agy` interativo do usuário continua se atualizando sozinho. Só o
    // literal `true` é reconhecido (`1`/`TRUE` não seguram nada).
    env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
    // `.cmd`/`.bat` por `cmd.exe /c`: a mesma regra do PTY (`resolveSpawn`).
    const { file, args } = resolveSpawn({ bin, args: [...AGY_USAGE_ARGS], env: {}, files: [] });
    const child = spawn(file, args, {
      cwd: tmpdir(),
      env,
      timeout: AGY_RUN_TIMEOUT_MS,
      // stdin fechado: um `agy -p` que esperasse EOF ficaria parado até o
      // timeout. stderr descartado: um pipe que ninguém lê enche (~64 KB) e
      // trava o processo do mesmo jeito. Só o stdout interessa.
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    // Buffers, e não string por pedaço: um caractere multibyte cortado entre
    // dois `data` viraria `�` no nome do grupo.
    const chunks: Buffer[] = [];
    let bytes = 0;
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      // Passou do teto: não é o `/usage` que conhecemos. Mata e falha.
      if (bytes > AGY_STDOUT_MAX) {
        child.kill();
        return;
      }
      chunks.push(chunk);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0 && bytes <= AGY_STDOUT_MAX) resolve(Buffer.concat(chunks).toString('utf8'));
      // Diagnóstico de processo, não copy (mesmo critério do `cmdExeVersion`).
      else reject(new Error(`agy /usage exit ${code}`));
    });
  });
}
