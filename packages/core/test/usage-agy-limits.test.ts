/**
 * Os limites de cota do Antigravity: o `/usage` do
 * `agy` virando janelas `agy:`, a agenda de leitura (uma em voo, no máximo uma
 * a cada 60 s) e a convivência com as janelas do Claude no `lastLimits` e no
 * banco — um agente nunca apaga as janelas do outro.
 *
 * O `agy` real nunca roda aqui: os valores esperados saem da fixture gravada
 * em 22/10 (`fixtures/agy-usage.json`) e o `run` do leitor é uma função falsa.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import type { UsageLimitWindow } from '@bridge/shared';

/** As opções do último `spawn` do `runAgyUsage` — o spawn real continua rodando. */
const spawnSeen = vi.hoisted(() => ({ last: undefined as Record<string, unknown> | undefined }));
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  const spawn: typeof real.spawn = ((file: string, args: string[], opts: Record<string, unknown>) => {
    spawnSeen.last = opts;
    return real.spawn(file, args, opts);
  }) as typeof real.spawn;
  return { ...real, spawn };
});
import { tmpDir } from './tmp.js';
import { openDb } from '../src/db.js';
import { createLogger } from '../src/log.js';
import { quotaFromPayload } from '../src/quota.js';
import { AGY_USAGE_ARGS, createAgyLimitsReader, parseAgyUsage, runAgyUsage } from '../src/usage/agyLimits.js';
import { createUsage } from '../src/usage/index.js';
import { sortWindows, windowLabel } from '../src/usage/limits.js';

const FIXTURE = readFileSync(join(__dirname, 'fixtures', 'agy-usage.json'), 'utf8');
const tmp = (): string => tmpDir('bridge-agy-limits-');

/** Um payload mínimo no formato de M4, com os grupos passados. */
function payload(groups: unknown[]): string {
  return JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups } } });
}

describe('parseAgyUsage', () => {
  it('a fixture real vira 5 janelas, na ordem do payload', () => {
    const seenAt = 1_000;
    const w = parseAgyUsage(FIXTURE, seenAt, 'pt-BR');
    expect(w).not.toBeNull();
    expect(w!.map((x) => x.window)).toEqual([
      'agy:gemini-weekly',
      'agy:gemini-5h',
      'agy:3p-weekly',
      'agy:3p-5h',
      'agy:gemini-argon-wtu-weekly',
    ]);
    const argon = w!.find((x) => x.window === 'agy:gemini-argon-wtu-weekly')!;
    expect(argon.usedPct).toBeCloseTo((1 - 0.8562841415405273) * 100, 2);
    expect(argon.usedPct).toBeCloseTo(14.37, 2);
    expect(argon.group).toBe('Gemini 4 Argon');
    expect(argon.agent).toBe('antigravity');
    expect(argon.label).toBe('semana');
    const g5h = w!.find((x) => x.window === 'agy:gemini-5h')!;
    expect(g5h.usedPct).toBeCloseTo(4.54, 2);
    expect(g5h.resetsAt).toBe(Date.parse('2026-10-22T18:16:56Z') / 1000);
    expect(g5h.label).toBe('5h');
    expect(g5h.seenAt).toBe(seenAt);
    expect(w!.find((x) => x.window === 'agy:3p-weekly')!.usedPct).toBe(0);
  });

  it('bucket ruim sai e o resto fica', () => {
    const w = parseAgyUsage(
      payload([
        {
          name: 'G',
          buckets: [
            { id: 'a-weekly', window: 'weekly', remaining_fraction: 1.5, reset_time: '2026-10-29T13:16:56Z' },
            { id: 'b-5h', window: '5h', remaining_fraction: 0.5 },
            { id: 'c-5h', window: '5h', remaining_fraction: '0.5', reset_time: '2026-10-29T13:16:56Z' },
            { window: '5h', remaining_fraction: 0.5, reset_time: '2026-10-29T13:16:56Z' },
            { id: 'd-5h', window: '5h', remaining_fraction: 0.5, reset_time: 'amanhã' },
            { id: 'ok-5h', window: '5h', remaining_fraction: 0.25, reset_time: '2026-10-29T13:16:56Z' },
          ],
        },
        // Grupo novo com janela desconhecida aparece com o valor cru.
        { name: 'Novo', buckets: [{ id: 'n-monthly', window: 'monthly', remaining_fraction: 0, reset_time: '2026-11-01T00:00:00Z' }] },
      ]),
      1,
      'pt-BR',
    );
    expect(w!.map((x) => x.window)).toEqual(['agy:ok-5h', 'agy:n-monthly']);
    expect(w![0]!.usedPct).toBe(75);
    expect(w![1]!.label).toBe('monthly');
    expect(w![1]!.usedPct).toBe(100);
  });

  it('JSON inválido e status de erro são leitura falha; nome de grupo sai sanitizado', () => {
    expect(parseAgyUsage('{oops', 1, 'pt-BR')).toBeNull();
    expect(parseAgyUsage('{"status":"ERROR"}', 1, 'pt-BR')).toBeNull();
    expect(parseAgyUsage('{"status":"SUCCESS"}', 1, 'pt-BR')).toBeNull();
    const w = parseAgyUsage(
      payload([{ name: '\u001b[31mX', buckets: [{ id: 'x-5h', window: '5h', remaining_fraction: 1, reset_time: '2026-10-29T13:16:56Z' }] }]),
      1,
      'pt-BR',
    );
    expect(w![0]!.group).toBe('X');
  });

  it('teto de 16 janelas', () => {
    const buckets = Array.from({ length: 30 }, (_, i) => ({
      id: `b${i}-5h`,
      window: '5h',
      remaining_fraction: 1,
      reset_time: '2026-10-29T13:16:56Z',
    }));
    expect(parseAgyUsage(payload([{ name: 'G', buckets }]), 1, 'pt-BR')).toHaveLength(16);
  });
});

describe('rótulo e ordem das janelas agy:', () => {
  it('windowLabel reconhece agy: pelo sufixo do id', () => {
    expect(windowLabel('agy:gemini-5h', 'pt-BR')).toBe('5h');
    expect(windowLabel('agy:gemini-argon-wtu-weekly', 'pt-BR')).toBe('semana');
    expect(windowLabel('agy:n-monthly', 'pt-BR')).toBe('n-monthly');
  });

  it('sortWindows mantém as agy: na ordem recebida, depois das do Claude', () => {
    const ws = ['agy:z-weekly', 'seven_day', 'agy:a-5h', 'five_hour'].map((window) => ({ window }));
    expect(sortWindows(ws).map((w) => w.window)).toEqual(['five_hour', 'seven_day', 'agy:z-weekly', 'agy:a-5h']);
  });
});

describe('createAgyLimitsReader', () => {
  function reader(run: () => Promise<string>) {
    let agora = 1_000_000;
    const recebidos: UsageLimitWindow[][] = [];
    let chamadas = 0;
    const r = createAgyLimitsReader({
      run: () => {
        chamadas += 1;
        return run();
      },
      now: () => agora,
      onLimits: (w) => recebidos.push(w),
      lang: () => 'pt-BR',
    });
    return {
      r,
      recebidos,
      chamadas: () => chamadas,
      avanca: (ms: number) => {
        agora += ms;
      },
    };
  }

  it('uma leitura em voo por vez e no máximo uma a cada 60 s', async () => {
    const t = reader(async () => FIXTURE);
    await Promise.all([t.r.read(false), t.r.read(false)]);
    expect(t.chamadas()).toBe(1);
    expect(t.recebidos).toHaveLength(1);
    expect(t.recebidos[0]).toHaveLength(5);
    t.avanca(30_000);
    await t.r.read(false);
    expect(t.chamadas()).toBe(1);
    t.avanca(31_000);
    await t.r.read(false);
    expect(t.chamadas()).toBe(2);
    // `force` ignora o intervalo (é o boot).
    await t.r.read(true);
    expect(t.chamadas()).toBe(3);
  });

  it('run rejeitando ou saída ruim: onLimits não é chamado e nada estoura', async () => {
    const falha = reader(async () => {
      throw new Error('agy deslogado');
    });
    await expect(falha.r.read(true)).resolves.toBeUndefined();
    expect(falha.recebidos).toHaveLength(0);
    const lixo = reader(async () => '{"status":"ERROR"}');
    await lixo.r.read(true);
    expect(lixo.recebidos).toHaveLength(0);
  });
});

describe('usage.noteAgyLimits convivendo com noteLimits', () => {
  function abre(path: string) {
    const db = openDb(path);
    const usage = createUsage({
      db,
      log: createLogger({ path: join(tmp(), 'core.log') }),
      config: () => ({ dayBoundary: 'local', showCost: true, terminalStatusLine: false }),
      claudeHome: tmp(),
      language: () => 'pt-BR',
      now: () => 1_000_000,
    });
    return { db, usage };
  }
  const claude = () =>
    quotaFromPayload({ rate_limits: { five_hour: { used_percentage: 10, resets_at: 2_000_000_000 } } }, 1_000_000);
  const agy = () => parseAgyUsage(FIXTURE, 1_000_000, 'pt-BR')!;
  const ordemEsperada = [
    'five_hour',
    'agy:gemini-weekly',
    'agy:gemini-5h',
    'agy:3p-weekly',
    'agy:3p-5h',
    'agy:gemini-argon-wtu-weekly',
  ];

  for (const ordem of ['claude-primeiro', 'agy-primeiro'] as const) {
    it(`${ordem}: as janelas dos dois agentes ficam, também no banco reaberto`, () => {
      const path = join(tmp(), 'bridge.db');
      const a = abre(path);
      if (ordem === 'claude-primeiro') {
        a.usage.noteLimits(claude());
        expect(a.usage.noteAgyLimits(agy())?.map((w) => w.window)).toEqual(ordemEsperada);
      } else {
        a.usage.noteAgyLimits(agy());
        expect(a.usage.noteLimits(claude())?.map((w) => w.window)).toEqual(ordemEsperada);
      }
      expect(a.usage.limits().map((w) => w.window)).toEqual(ordemEsperada);
      // Uma foto nova do Claude não apaga o Antigravity (e vice-versa).
      a.usage.noteLimits(
        quotaFromPayload({ rate_limits: { five_hour: { used_percentage: 20, resets_at: 2_000_000_000 } } }, 1_000_000),
      );
      expect(a.usage.limits().map((w) => w.window)).toEqual(ordemEsperada);
      a.usage.stop();
      a.db.close();

      const b = abre(path);
      const lidas = b.usage.limits();
      expect(lidas.map((w) => w.window)).toEqual(ordemEsperada);
      const argon = lidas.find((w) => w.window === 'agy:gemini-argon-wtu-weekly')!;
      expect(argon.group).toBe('Gemini 4 Argon');
      expect(argon.agent).toBe('antigravity');
      expect(argon.label).toBe('semana');
      expect(lidas[0]!.agent).toBeUndefined();
      b.usage.stop();
      b.db.close();
    });
  }
});

describe('migração de usage_limits', () => {
  it('banco antigo sem group_label/ord abre, migra e devolve group', () => {
    const path = join(tmp(), 'antigo.db');
    const old = new Database(path);
    old.exec(`CREATE TABLE usage_limits ("window" TEXT PRIMARY KEY, used_pct REAL NOT NULL, resets_at INTEGER, seen_at INTEGER NOT NULL);
      INSERT INTO usage_limits VALUES ('five_hour', 12, NULL, 1);`);
    old.close();
    const db = openDb(path);
    expect(db.usage.limits('pt-BR').map((w) => w.window)).toEqual(['five_hour']);
    db.usage.setLimits(parseAgyUsage(FIXTURE, 1, 'pt-BR')!);
    const argon = db.usage.limits('pt-BR').find((w) => w.window === 'agy:gemini-argon-wtu-weekly');
    expect(argon?.group).toBe('Gemini 4 Argon');
    expect(db.usage.limits('pt-BR').some((w) => w.window === 'five_hour')).toBe(true);
    db.close();
  });
});

/**
 * O spawn real do `runAgyUsage` contra um `agy` FALSO: um `.cmd` que chama o
 * Node de quem roda a suíte (`process.execPath`) com um script. Passa pelo
 * `cmd.exe /c` do `resolveSpawn`, como um `agy.cmd` passaria. O script confere
 * os argumentos (o `/usage` tem que chegar cru) e só responde depois que o
 * stdin fecha, ou depois de encher o stderr: com stdin em pipe aberto ou stderr
 * em pipe sem leitor, os dois casos só voltariam no timeout de 25 s.
 */
describe.runIf(process.platform === 'win32')('runAgyUsage (agy falso)', () => {
  function fakeAgy(body: string): string {
    const dir = tmp();
    const script = join(dir, 'fake-agy.cjs');
    writeFileSync(
      script,
      `const want = ${JSON.stringify(AGY_USAGE_ARGS)};
if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(want)) { process.stderr.write('args'); process.exit(3); }
const out = ${JSON.stringify(FIXTURE)};
${body}
`,
      'utf8',
    );
    const bin = join(dir, 'agy.cmd');
    writeFileSync(bin, `@"${process.execPath}" "${script}" %*\r\n`, 'utf8');
    return bin;
  }

  it('não espera o stdin fechar', async () => {
    const bin = fakeAgy(`process.stdin.on('data', () => {});
process.stdin.on('end', () => process.stdout.write(out));
process.stdin.resume();`);
    const t0 = Date.now();
    expect(await runAgyUsage(bin)).toBe(FIXTURE);
    expect(Date.now() - t0).toBeLessThan(10_000);
  }, 20_000);

  it('stderr volumoso não trava a leitura', async () => {
    const bin = fakeAgy(`process.stderr.write('x'.repeat(2 * 1024 * 1024), () => process.stdout.write(out));`);
    const t0 = Date.now();
    expect(await runAgyUsage(bin)).toBe(FIXTURE);
    expect(Date.now() - t0).toBeLessThan(10_000);
  }, 20_000);

  it('saída com erro rejeita', async () => {
    const bin = fakeAgy('process.exit(2);');
    await expect(runAgyUsage(bin)).rejects.toThrow(/exit 2/);
  }, 20_000);

  /**
   * Sem `windowsHide`: ele vira `CREATE_NO_WINDOW`, que aloca um console NOVO
   * pro `agy` a cada poll — e no Windows 11 esse console é entregue ao Windows
   * Terminal, que na partida a frio mostra a janela por ~60 ms (a "piscada a
   * cada 5 min", 27/10/2026). Herdando o console oculto do core, não há
   * console novo, logo não há janela nenhuma.
   */
  it('herda o console do core em vez de abrir um novo (sem windowsHide)', async () => {
    const bin = fakeAgy('process.stdout.write(out);');
    expect(await runAgyUsage(bin)).toBe(FIXTURE);
    expect(spawnSeen.last).toBeDefined();
    expect(spawnSeen.last?.windowsHide).toBeUndefined();
  }, 20_000);

  /**
   * O `agy` tem um auto-updater em background que acorda a cada 15 min em
   * QUALQUER invocação, inclusive num `-p /usage`: ele roda `agy --version`
   * num console novo, que o Windows Terminal pisca na tela (27/10/2026, 0.22.2).
   * A sonda de cota não é hora de atualizar ninguém: a variável segura o
   * updater, e só o valor literal `true` é reconhecido (`1`/`TRUE` não).
   */
  it('desliga o auto-updater do agy na sonda (AGY_CLI_DISABLE_AUTO_UPDATE=true)', async () => {
    const bin = fakeAgy('process.stdout.write(out);');
    expect(await runAgyUsage(bin)).toBe(FIXTURE);
    const env = spawnSeen.last?.env as Record<string, string | undefined> | undefined;
    expect(env?.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true');
  }, 20_000);
});

/**
 * 12/12/2026 — a porcentagem "voltava": cada Claude Code guarda a última
 * resposta da API que ELE recebeu, e toda statusline redesenhada regrava a
 * foto. Medido no banco: `seven_day` 62 → 47 → 62 em 8 s, mesmo `resets_at`.
 * Dentro da mesma janela o uso só sobe; a foto menor é de uma sessão parada.
 */
describe('usage.noteLimits com sessões em fotos diferentes', () => {
  const AGORA = 1_797_000_000_000;
  function abre() {
    const db = openDb(join(tmp(), 'bridge.db'));
    const usage = createUsage({
      db,
      log: createLogger({ path: join(tmp(), 'core.log') }),
      config: () => ({ dayBoundary: 'local', showCost: true, terminalStatusLine: false }),
      claudeHome: tmp(),
      language: () => 'pt-BR',
      now: () => AGORA,
    });
    return { db, usage };
  }
  const foto = (rate: Record<string, { used_percentage: number; resets_at: number }>) =>
    quotaFromPayload({ rate_limits: rate }, AGORA);
  const pct = (u: ReturnType<typeof abre>['usage'], w: string) => u.limits().find((l) => l.window === w)?.usedPct;

  it('mesma janela, percentual menor: é sessão parada, a foto maior fica', () => {
    const { db, usage } = abre();
    usage.noteLimits(foto({ seven_day: { used_percentage: 62, resets_at: 1_797_100_000 } }));
    expect(usage.noteLimits(foto({ seven_day: { used_percentage: 47, resets_at: 1_797_100_000 } }))).toBeUndefined();
    expect(pct(usage, 'seven_day')).toBe(62);
    usage.noteLimits(foto({ seven_day: { used_percentage: 63, resets_at: 1_797_100_000 } }));
    expect(pct(usage, 'seven_day')).toBe(63);
    usage.stop();
    db.close();
  });

  it('janela renovada (reset mais adiante) aceita o percentual menor', () => {
    const { db, usage } = abre();
    usage.noteLimits(foto({ seven_day: { used_percentage: 62, resets_at: 1_797_100_000 } }));
    usage.noteLimits(foto({ seven_day: { used_percentage: 3, resets_at: 1_797_704_800 } }));
    expect(pct(usage, 'seven_day')).toBe(3);
    // E a sessão parada, ainda na janela antiga, não traz os 62 de volta.
    usage.noteLimits(foto({ seven_day: { used_percentage: 62, resets_at: 1_797_100_000 } }));
    expect(pct(usage, 'seven_day')).toBe(3);
    usage.stop();
    db.close();
  });

  it('foto sem uma janela que ainda não venceu não apaga essa janela', () => {
    const { db, usage } = abre();
    usage.noteLimits(
      foto({
        five_hour: { used_percentage: 30, resets_at: 1_797_100_000 },
        seven_day: { used_percentage: 62, resets_at: 1_797_100_000 },
      }),
    );
    usage.noteLimits(foto({ seven_day: { used_percentage: 62, resets_at: 1_797_100_000 } }));
    expect(pct(usage, 'five_hour')).toBe(30);
    usage.stop();
    db.close();
  });
});
