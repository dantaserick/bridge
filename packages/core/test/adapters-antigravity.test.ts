import Database from 'better-sqlite3';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { t } from '@bridge/shared';
import {
  ANTIGRAVITY_HOOK_WRAPPER,
  ANTIGRAVITY_PLAIN_EVENTS,
  ANTIGRAVITY_TOOL_EVENTS,
  antigravityAdapter,
  antigravityAvailableFor,
  ensureAntigravityBridgeHooks,
  pickAntigravityBin,
  resetAntigravityBinCache,
  resolveAntigravityBin,
  summarizeAntigravityTool,
} from '../src/adapters/antigravity.js';
import { claudeAdapter, detailDone, detailStuck, detailThinking } from '../src/adapters/claude.js';
import { PEER_SKILL, claudeConfigDir, ensureBridgePeerSkills } from '../src/adapters/peerSkill.js';
import type { LaunchCtx } from '../src/adapters/types.js';
import type { BridgeEvent, Session } from '../src/model.js';
import { createCore, type Core } from '../src/core.js';
import { tmpDir } from './tmp.js';

/** Idioma fixo: as asserções são sobre texto (mesma razão do teste do Claude). */
const PT = 'pt-BR' as const;

const SHIM = 'C:\\projetos\\bridge\\packages\\core\\bin\\bridge-hook.cjs';

const ctx: LaunchCtx = {
  sessionId: 'sess_agy1',
  cwd: 'C:\\projetos\\x',
  sessionDir: 'C:\\projetos\\x\\.bridge\\sess_agy1',
  port: 4560,
  token: 'tok123',
  shimPath: SHIM,
  cols: 80,
  rows: 24,
};

const session: Session = {
  id: 'sess_agy1',
  paneId: 'pane_1',
  workspaceId: 'ws_1',
  kind: 'agent',
  agent: 'antigravity',
  state: 'idle',
  startedAt: 0,
  stateSince: 0,
  consecutiveBlockedStops: 0,
  cwd: 'C:\\projetos\\x',
};

/**
 * Cada teste que GRAVA ganha a própria pasta de configuração: a do
 * `vitest.config.ts` é compartilhada pelo arquivo inteiro, e um teste de
 * "preserva o que já existia" não pode herdar o que o anterior gravou.
 */
const saved = {
  gemini: process.env.BRIDGE_GEMINI_CONFIG_DIR,
  claude: process.env.BRIDGE_CLAUDE_CONFIG_DIR,
};
let geminiDir = '';
let claudeDir = '';

beforeEach(() => {
  geminiDir = tmpDir('bridge-agy-gemini-');
  claudeDir = tmpDir('bridge-agy-claude-');
  process.env.BRIDGE_GEMINI_CONFIG_DIR = geminiDir;
  process.env.BRIDGE_CLAUDE_CONFIG_DIR = claudeDir;
});

afterEach(() => {
  process.env.BRIDGE_GEMINI_CONFIG_DIR = saved.gemini;
  process.env.BRIDGE_CLAUDE_CONFIG_DIR = saved.claude;
  resetAntigravityBinCache();
});

function readHooks(): any {
  return JSON.parse(readFileSync(join(geminiDir, 'hooks.json'), 'utf8'));
}

/** Marca o mtime no passado: se a chamada seguinte regravar, ele muda. */
function age(file: string): number {
  const old = new Date('2020-01-01T00:00:00Z');
  utimesSync(file, old, old);
  return old.getTime();
}

describe('pickAntigravityBin / resolveAntigravityBin', () => {
  it('pega o primeiro .exe/.cmd na ordem do PATH e pula o que não tem extensão', () => {
    expect(pickAntigravityBin('C:\\a\\agy\r\nC:\\a\\agy.cmd\r\n')).toBe('C:\\a\\agy.cmd');
    expect(pickAntigravityBin('C:\\b\\agy.exe\r\nC:\\a\\agy.cmd\r\n')).toBe('C:\\b\\agy.exe');
  });

  it('nada: o literal relativo agy.cmd ("não tem agy", mesmo contrato do Claude)', () => {
    expect(pickAntigravityBin('')).toBe('agy.cmd');
  });

  it('where.exe vazio: cai no agy.exe do instalador oficial em %LOCALAPPDATA%\\agy\\bin quando ele existe', () => {
    const local = 'C:\\Users\\fulano\\AppData\\Local';
    const expected = join(local, 'agy', 'bin', 'agy.exe');
    const seen: string[] = [];
    const bin = resolveAntigravityBin({
      where: () => '',
      exists: (p) => {
        seen.push(p);
        return p === expected;
      },
      env: { LOCALAPPDATA: local },
    });
    expect(bin).toBe(expected);
    expect(seen).toEqual([expected]);
  });

  it('where.exe falhando e sem o agy.exe do instalador: agy.cmd', () => {
    const bin = resolveAntigravityBin({
      where: () => {
        throw new Error('INFO: Could not find files');
      },
      exists: () => false,
      env: { LOCALAPPDATA: 'C:\\Users\\fulano\\AppData\\Local' },
    });
    expect(bin).toBe('agy.cmd');
  });

  it('sem LOCALAPPDATA não monta caminho relativo pra conferir: agy.cmd direto', () => {
    const seen: string[] = [];
    const bin = resolveAntigravityBin({
      where: () => '',
      exists: (p) => {
        seen.push(p);
        return true;
      },
      env: {},
    });
    expect(bin).toBe('agy.cmd');
    expect(seen).toEqual([]);
  });

  it('o que o where.exe acha vence o fallback do instalador', () => {
    const bin = resolveAntigravityBin({ where: () => 'D:\\tools\\agy.exe\r\n', exists: () => true, env: { LOCALAPPDATA: 'C:\\L' } });
    expect(bin).toBe('D:\\tools\\agy.exe');
  });

  // O e2e (e qualquer suíte) nunca pode cair no `agy`
  // REAL instalado na máquina: a variável manda, sem `where.exe` nem instalador.
  it('BRIDGE_ANTIGRAVITY_BIN existente vence o where.exe e o instalador', () => {
    const seen: string[] = [];
    const bin = resolveAntigravityBin({
      where: () => 'D:\\tools\\agy.exe',
      exists: (p) => {
        seen.push(p);
        return true;
      },
      env: { BRIDGE_ANTIGRAVITY_BIN: 'C:\\falso\\agy.cmd', LOCALAPPDATA: 'C:\\L' },
    });
    expect(bin).toBe('C:\\falso\\agy.cmd');
    expect(seen).toEqual(['C:\\falso\\agy.cmd']);
  });

  it('BRIDGE_ANTIGRAVITY_BIN inexistente ou relativo: "não tem agy", sem consultar o where.exe nem o instalador', () => {
    const where = (): string => {
      throw new Error('where.exe não devia rodar');
    };
    const env = { LOCALAPPDATA: 'C:\\L' };
    expect(resolveAntigravityBin({ where, exists: () => false, env: { ...env, BRIDGE_ANTIGRAVITY_BIN: 'C:\\nada\\agy.exe' } })).toBe('agy.cmd');
    expect(resolveAntigravityBin({ where, exists: () => true, env: { ...env, BRIDGE_ANTIGRAVITY_BIN: 'agy.exe' } })).toBe('agy.cmd');
  });

  it('com dependências injetadas não envenena o cache da chamada real', () => {
    resolveAntigravityBin({ where: () => 'D:\\fake\\agy.exe', exists: () => false, env: {} });
    expect(resolveAntigravityBin()).not.toBe('D:\\fake\\agy.exe');
  });
});

describe('antigravityAdapter.available', () => {
  // Sem agy (bin resolvido com dependências injetadas — nada da máquina): o
  // literal relativo responde na hora, com o motivo do catálogo, sem `cmd.exe`.
  it('sem agy: ok false com "agy não encontrado no PATH"', async () => {
    const bin = resolveAntigravityBin({ where: () => '', exists: () => false, env: {} });
    const out = await antigravityAvailableFor(bin, PT);
    expect(out).toEqual({ ok: false, reason: t(PT, 'core.erro.binNaoEncontrado', { bin: 'agy' }) });
  });
});

describe('ensureAntigravityBridgeHooks', () => {
  // O caminho do `%TEMP%` desta máquina não tem espaço; numa que tenha, o
  // caso "absoluto" não se aplica (o caso relativo abaixo cobre).
  it.skipIf(/\s/.test(tmpdir()))('grava a chave bridge com os 5 eventos, timeout 10 s, sem SessionStart — command = caminho ABSOLUTO do wrapper + evento, sem aspa', () => {
    expect(ensureAntigravityBridgeHooks(SHIM)).toBeUndefined();
    const bridge = readHooks().bridge;
    const wrapper = join(geminiDir, ANTIGRAVITY_HOOK_WRAPPER);

    expect(Object.keys(bridge).sort()).toEqual(['PostInvocation', 'PostToolUse', 'PreInvocation', 'PreToolUse', 'Stop']);
    expect(bridge.SessionStart).toBeUndefined();

    for (const event of ANTIGRAVITY_PLAIN_EVENTS) {
      expect(bridge[event]).toEqual([{ type: 'command', command: `${wrapper} ${event}`, timeout: 10 }]);
    }
    for (const event of ANTIGRAVITY_TOOL_EVENTS) {
      expect(bridge[event]).toEqual([{ matcher: '*', hooks: [{ type: 'command', command: `${wrapper} ${event}`, timeout: 10 }] }]);
    }
    expect(JSON.stringify(bridge)).not.toContain('\\"');
  });

  it('pasta com espaço: command = .\\<wrapper> RELATIVO + evento (cwd do hook = pasta do hooks.json)', () => {
    const spaced = tmpDir('bridge-agy com espaco-');
    process.env.BRIDGE_GEMINI_CONFIG_DIR = spaced;
    ensureAntigravityBridgeHooks(SHIM);
    const bridge = JSON.parse(readFileSync(join(spaced, 'hooks.json'), 'utf8')).bridge;
    expect(bridge.Stop).toEqual([{ type: 'command', command: `.\\${ANTIGRAVITY_HOOK_WRAPPER} Stop`, timeout: 10 }]);
    expect(bridge.PreToolUse[0].hooks[0].command).toBe('.\\bridge-hook.cmd PreToolUse');
  });

  it('grava o wrapper bridge-hook.cmd com CRLF: @setlocal DisableDelayedExpansion, depois @"<node>" "<shim>" @env %1', () => {
    ensureAntigravityBridgeHooks(SHIM);
    const content = readFileSync(join(geminiDir, ANTIGRAVITY_HOOK_WRAPPER), 'utf8');
    // A primeira linha desliga a expansão atrasada — com ela ligada
    // no registro do dono, um `!` no caminho do node ou do shim sumiria.
    expect(content).toBe(`@setlocal DisableDelayedExpansion\r\n@"${process.execPath}" "${SHIM}" @env %1\r\n`);
  });

  it('caminho com & (ou outro metacaractere do cmd) também vai pro command RELATIVO', () => {
    const amp = tmpDir('bridge-agy&x-');
    process.env.BRIDGE_GEMINI_CONFIG_DIR = amp;
    ensureAntigravityBridgeHooks(SHIM);
    const bridge = JSON.parse(readFileSync(join(amp, 'hooks.json'), 'utf8')).bridge;
    expect(bridge.Stop).toEqual([{ type: 'command', command: `.\\${ANTIGRAVITY_HOOK_WRAPPER} Stop`, timeout: 10 }]);
  });

  it('hooks.json com BOM (PowerShell 5) é lido, sem backup nem aviso', () => {
    const outro = { Stop: [{ type: 'command', command: 'echo dono', timeout: 5 }] };
    writeFileSync(join(geminiDir, 'hooks.json'), `﻿${JSON.stringify({ meuPlugin: outro })}`);
    expect(ensureAntigravityBridgeHooks(SHIM)).toBeUndefined();
    expect(existsSync(join(geminiDir, 'hooks.json.bridge-bak'))).toBe(false);
    expect(readHooks().meuPlugin).toEqual(outro);
  });

  it('wrapper: % no caminho sai dobrado (literal no .cmd)', () => {
    ensureAntigravityBridgeHooks('C:\\x\\100%\\bridge-hook.cjs');
    const content = readFileSync(join(geminiDir, ANTIGRAVITY_HOOK_WRAPPER), 'utf8');
    expect(content).toContain('"C:\\x\\100%%\\bridge-hook.cjs" @env %1');
  });

  /**
   * O caminho inteiro sem agy: `cmd.exe /c <command>` cru — sem
   * o Node citar nada (`windowsVerbatimArguments`), como o `cmd /c` clássico
   * — com o node de verdade (`process.execPath`, que costuma ter espaço) e um
   * shim de teste numa pasta COM espaço. O shim grava argv e `BRIDGE_SESSION`
   * num arquivo: se ele rodou com `@env` e o evento, o wrapper funcionou.
   */
  function runViaCmd(configDir: string): { command: string; status: number | null; stdout: string; seen: unknown } {
    const shimDir = tmpDir('bridge-agy shim teste-');
    const out = join(shimDir, 'argv.json');
    const fakeShim = join(shimDir, 'fake-hook.cjs');
    writeFileSync(
      fakeShim,
      "require('node:fs').writeFileSync(process.env.TEST_OUT, JSON.stringify({ argv: process.argv.slice(2), session: process.env.BRIDGE_SESSION })); process.stdout.write('{}');\n",
    );
    process.env.BRIDGE_GEMINI_CONFIG_DIR = configDir;
    ensureAntigravityBridgeHooks(fakeShim);
    const command: string = JSON.parse(readFileSync(join(configDir, 'hooks.json'), 'utf8')).bridge.PreToolUse[0].hooks[0].command;
    const res = spawnSync('cmd.exe', ['/c', command], {
      cwd: configDir,
      // `NoDefaultCurrentDirectoryInExePath` explícito: com ele o `cmd` não
      // procura executável no cwd — o `.\` do command tem que bastar.
      env: { ...process.env, BRIDGE_SESSION: 'sess-cmd', TEST_OUT: out, NoDefaultCurrentDirectoryInExePath: '1' },
      input: '{}',
      encoding: 'utf8',
      windowsHide: true,
      windowsVerbatimArguments: true,
      timeout: 15000,
    });
    const seen = existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : undefined;
    return { command, status: res.status, stdout: res.stdout, seen };
  }

  it('cmd.exe /c <command> executa o wrapper e chega ao shim — pasta com espaço (command relativo)', () => {
    const run = runViaCmd(tmpDir('bridge-agy cmd teste-'));
    expect(run.command).toBe('.\\bridge-hook.cmd PreToolUse');
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('{}');
    expect(run.seen).toEqual({ argv: ['@env', 'PreToolUse'], session: 'sess-cmd' });
  }, 20000);

  it.skipIf(/\s/.test(tmpdir()))('cmd.exe /c <command> executa o wrapper e chega ao shim — pasta sem espaço (command absoluto)', () => {
    const dir = tmpDir('bridge-agy-cmd-abs-');
    const run = runViaCmd(dir);
    expect(run.command).toBe(`${join(dir, ANTIGRAVITY_HOOK_WRAPPER)} PreToolUse`);
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('{}');
    expect(run.seen).toEqual({ argv: ['@env', 'PreToolUse'], session: 'sess-cmd' });
  }, 20000);

  it('cria a pasta quando ela não existe e grava JSON com 2 espaços e \\n final, sem sobrar o .tmp', () => {
    const nested = join(geminiDir, 'nao', 'existe');
    process.env.BRIDGE_GEMINI_CONFIG_DIR = nested;
    ensureAntigravityBridgeHooks(SHIM);
    const text = readFileSync(join(nested, 'hooks.json'), 'utf8');
    expect(text.endsWith('}\n')).toBe(true);
    expect(text).toContain('\n  "bridge": {');
    expect(existsSync(join(nested, 'hooks.json.tmp'))).toBe(false);
  });

  it('preserva as chaves de outros plugins/do dono e substitui só a bridge', () => {
    const outro = { PreToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: 'echo outro', timeout: 5 }] }] };
    writeFileSync(
      join(geminiDir, 'hooks.json'),
      JSON.stringify({ meuPlugin: outro, bridge: { Stop: [{ type: 'command', command: 'velho', timeout: 1 }] } }),
    );
    ensureAntigravityBridgeHooks(SHIM);
    const hooks = readHooks();
    expect(hooks.meuPlugin).toEqual(outro);
    expect(hooks.bridge.Stop[0].command).toMatch(/bridge-hook\.cmd Stop$/);
  });

  it('JSON inválido: guarda o original em hooks.json.bridge-bak, recupera com objeto limpo e devolve aviso', () => {
    writeFileSync(join(geminiDir, 'hooks.json.bridge-bak'), 'backup antigo');
    writeFileSync(join(geminiDir, 'hooks.json'), '{ isso não é json');
    let warning: string | undefined;
    expect(() => {
      warning = ensureAntigravityBridgeHooks(SHIM);
    }).not.toThrow();
    expect(Object.keys(readHooks())).toEqual(['bridge']);
    expect(readFileSync(join(geminiDir, 'hooks.json.bridge-bak'), 'utf8')).toBe('{ isso não é json');
    expect(warning).toContain('hooks.json.bridge-bak');
    // Já legível: a segunda chamada não avisa nem mexe no backup.
    expect(ensureAntigravityBridgeHooks(SHIM)).toBeUndefined();
  });

  it('JSON válido mas não-objeto (lista): também vai pro backup e vira objeto limpo', () => {
    writeFileSync(join(geminiDir, 'hooks.json'), '[1, 2]');
    expect(ensureAntigravityBridgeHooks(SHIM)).toBeDefined();
    expect(Object.keys(readHooks())).toEqual(['bridge']);
    expect(readFileSync(join(geminiDir, 'hooks.json.bridge-bak'), 'utf8')).toBe('[1, 2]');
  });

  it('rename recusado (hooks.json somente-leitura → EPERM no Windows): tenta de novo e falha com erro descritivo', () => {
    const file = join(geminiDir, 'hooks.json');
    writeFileSync(file, '{}');
    chmodSync(file, 0o444);
    try {
      const start = Date.now();
      expect(() => ensureAntigravityBridgeHooks(SHIM)).toThrow(/não foi possível substituir .*hooks\.json/);
      // A segunda tentativa espera 50 ms antes.
      expect(Date.now() - start).toBeGreaterThanOrEqual(45);
    } finally {
      chmodSync(file, 0o644);
    }
  });

  it('hooks.json que existe mas não se lê (aqui, uma PASTA → EISDIR): não grava nada e devolve aviso', () => {
    // Só a ausência (ENOENT) vira "arquivo novo". Qualquer outro erro de
    // leitura (EBUSY de outro processo, EACCES) regravaria o arquivo do dono
    // só com a chave `bridge`.
    const file = join(geminiDir, 'hooks.json');
    mkdirSync(file);
    let warning: string | undefined;
    expect(() => {
      warning = ensureAntigravityBridgeHooks(SHIM);
    }).not.toThrow();
    expect(warning).toContain('EISDIR');
    expect(statSync(file).isDirectory()).toBe(true);
    expect(existsSync(`${file}.tmp`)).toBe(false);
    expect(existsSync(`${file}.bridge-bak`)).toBe(false);
  });

  it('JSON válido: nenhum backup, nenhum aviso', () => {
    writeFileSync(join(geminiDir, 'hooks.json'), '{}');
    expect(ensureAntigravityBridgeHooks(SHIM)).toBeUndefined();
    expect(existsSync(join(geminiDir, 'hooks.json.bridge-bak'))).toBe(false);
  });

  it('idempotente: com o conteúdo já certo, não regrava o hooks.json nem o wrapper', () => {
    ensureAntigravityBridgeHooks(SHIM);
    const file = join(geminiDir, 'hooks.json');
    const wrapper = join(geminiDir, ANTIGRAVITY_HOOK_WRAPPER);
    const mtime = age(file);
    const wrapperMtime = age(wrapper);
    ensureAntigravityBridgeHooks(SHIM);
    expect(statSync(file).mtimeMs).toBe(mtime);
    expect(statSync(wrapper).mtimeMs).toBe(wrapperMtime);
  });
});

describe('ensureBridgePeerSkills', () => {
  it('grava o mesmo SKILL.md nas skills do Claude e do Antigravity, com os dois comandos', () => {
    ensureBridgePeerSkills();
    const claude = readFileSync(join(claudeDir, 'skills', 'bridge-peer-review', 'SKILL.md'), 'utf8');
    const agy = readFileSync(join(geminiDir, 'skills', 'bridge-peer-review', 'SKILL.md'), 'utf8');
    expect(agy).toBe(claude);
    expect(claude.startsWith('---\nname: bridge-peer-review\ndescription: ')).toBe(true);
    expect(claude).toContain('bridge ask --agent antigravity "');
    expect(claude).toContain('bridge ask --agent claude "');
    expect(claude).toContain('BRIDGE_SESSION');
    expect(claude).toContain('--new');
    expect(claude).toContain('--json');
  });

  it('o padrão é oculto (agy -p / claude -p em modo plan) e o bridge ask fica como painel sob pedido', () => {
    expect(PEER_SKILL).toContain('agy -p "<pedido>" --mode plan');
    expect(PEER_SKILL).toContain('claude -p "<pedido>" --permission-mode plan');
    expect(PEER_SKILL.indexOf('agy -p')).toBeLessThan(PEER_SKILL.indexOf('bridge ask --agent antigravity'));
    expect(PEER_SKILL).toContain('Só se o usuário pedir o painel');
    expect(PEER_SKILL).toContain('O modo oculto é o padrão; o painel só quando o usuário pedir.');
    // A skill vai pra máquina de todo usuário: regra neutra, sem "dono" nem data.
    expect(PEER_SKILL).not.toMatch(/\bdono\b|\d{2}\/\d{2}\/\d{4}/);
  });

  it('a skill manda rodar o bridge ask com timeout longo e diz que Ctrl+C/timeout cancela', () => {
    expect(PEER_SKILL).toContain('10 min');
    expect(PEER_SKILL).toContain('2 min');
    expect(PEER_SKILL).toContain('Ctrl+C');
  });

  it('sem BRIDGE_CLAUDE_CONFIG_DIR, respeita o CLAUDE_CONFIG_DIR do Claude Code (mesma ordem do monitor de uso)', () => {
    const savedCfg = process.env.CLAUDE_CONFIG_DIR;
    const outro = tmpDir('bridge-claude-config-dir-');
    try {
      process.env.CLAUDE_CONFIG_DIR = outro;
      // As duas: a do Bridge vence.
      expect(claudeConfigDir()).toBe(claudeDir);
      delete process.env.BRIDGE_CLAUDE_CONFIG_DIR;
      expect(claudeConfigDir()).toBe(resolve(outro));
      ensureBridgePeerSkills();
      expect(existsSync(join(outro, 'skills', 'bridge-peer-review', 'SKILL.md'))).toBe(true);
    } finally {
      if (savedCfg === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = savedCfg;
    }
  });

  it('não regrava quando o conteúdo é o mesmo', () => {
    ensureBridgePeerSkills();
    const file = join(claudeDir, 'skills', 'bridge-peer-review', 'SKILL.md');
    const mtime = age(file);
    ensureBridgePeerSkills();
    expect(statSync(file).mtimeMs).toBe(mtime);
  });

  it('nunca lança: destino impossível (um ARQUIVO no lugar da pasta) é engolido, e o outro destino segue', () => {
    const blocker = join(claudeDir, 'arquivo-no-caminho');
    writeFileSync(blocker, 'x');
    process.env.BRIDGE_CLAUDE_CONFIG_DIR = blocker;
    expect(() => ensureBridgePeerSkills()).not.toThrow();
    expect(existsSync(join(geminiDir, 'skills', 'bridge-peer-review', 'SKILL.md'))).toBe(true);
  });
});

describe('antigravityAdapter.launch', () => {
  it('sem resume: nenhum argumento; sem arquivos por sessão; env do Bridge', () => {
    const spec = antigravityAdapter.launch(ctx);
    expect(spec.args).toEqual([]);
    expect(spec.files).toEqual([]);
    expect(spec.env.BRIDGE_SESSION).toBe(ctx.sessionId);
    expect(spec.env.BRIDGE_PORT).toBe('4560');
    expect(spec.env.BRIDGE_TOKEN).toBe('tok123');
    expect(spec.bin).toBe(resolveAntigravityBin());
  });

  it('hooks.json ilegível NÃO derruba o launch (o aviso é da subida do core)', () => {
    writeFileSync(join(geminiDir, 'hooks.json'), '{ quebrado');
    expect(() => antigravityAdapter.launch(ctx)).not.toThrow();
    expect(existsSync(join(geminiDir, 'hooks.json.bridge-bak'))).toBe(true);
  });

  it('com resume: --conversation <id>', () => {
    const spec = antigravityAdapter.launch({ ...ctx, resume: 'conv-42' });
    expect(spec.args).toEqual(['--conversation', 'conv-42']);
  });

  it('ignora ctx.model: o CLI não tem --model', () => {
    const spec = antigravityAdapter.launch({ ...ctx, model: 'gemini-3-pro', resume: 'conv-42' });
    expect(spec.args).not.toContain('--model');
    expect(spec.args).toEqual(['--conversation', 'conv-42']);
  });

  it('garante o hooks.json e as skills antes de devolver o LaunchSpec', () => {
    antigravityAdapter.launch(ctx);
    expect(readHooks().bridge.PreInvocation[0].command).toMatch(/bridge-hook\.cmd PreInvocation$/);
    expect(existsSync(join(geminiDir, ANTIGRAVITY_HOOK_WRAPPER))).toBe(true);
    expect(existsSync(join(geminiDir, 'skills', 'bridge-peer-review', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(claudeDir, 'skills', 'bridge-peer-review', 'SKILL.md'))).toBe(true);
  });

  it('workspace WSL: lança (fora desta fase) e não grava nada', () => {
    expect(() =>
      antigravityAdapter.launch({ ...ctx, environment: { kind: 'wsl', distro: 'Ubuntu', cwdUnix: '/home/x' } as LaunchCtx['environment'] }),
    ).toThrow(/WSL/);
    expect(existsSync(join(geminiDir, 'hooks.json'))).toBe(false);
  });
});

describe('claudeAdapter.launch também sincroniza a skill', () => {
  it('grava o SKILL.md nos dois destinos', () => {
    claudeAdapter.launch({ ...ctx, sessionDir: tmpDir('bridge-agy-sess-') });
    expect(existsSync(join(claudeDir, 'skills', 'bridge-peer-review', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(geminiDir, 'skills', 'bridge-peer-review', 'SKILL.md'))).toBe(true);
  });
});

describe('summarizeAntigravityTool', () => {
  it('run_command → CommandLine', () => {
    expect(summarizeAntigravityTool('run_command', { CommandLine: 'npm   test', Cwd: 'C:\\x' })).toBe('run_command · npm test');
  });

  it('escrita → basename do TargetFile', () => {
    for (const tool of ['write_to_file', 'replace_file_content', 'multi_replace_file_content']) {
      expect(summarizeAntigravityTool(tool, { TargetFile: 'C:\\repo\\src\\app.ts' })).toBe(`${tool} · app.ts`);
    }
  });

  it('view_file → basename do AbsolutePath', () => {
    expect(summarizeAntigravityTool('view_file', { AbsolutePath: '/home/x/README.md' })).toBe('view_file · README.md');
  });

  it('ferramenta sem argumento conhecido: só o nome', () => {
    expect(summarizeAntigravityTool('search_web', { query: 'x' })).toBe('search_web');
  });

  it('sanitiza: sequência de controle do payload não chega na tela', () => {
    const out = summarizeAntigravityTool('run_command', { CommandLine: 'echo \u001b]0;pwned\u0007 ok' });
    expect(out).not.toMatch(/[\u0000-\u001f\u007f]/);
  });
});

describe('antigravityAdapter.onHook', () => {
  const running = { ...session, state: 'running' as const };

  it('PreInvocation → running, pensando, sem ferramenta', () => {
    const out = antigravityAdapter.onHook('PreInvocation', { conversationId: 'c1', invocationNum: 1 }, session, PT);
    expect(out.change).toEqual({ state: 'running', detail: detailThinking(PT), tool: null });
    expect(out.notification).toBeUndefined();
    expect(out.reply).toEqual({});
  });

  it('PreToolUse run_command → running com a ferramenta e o resumo', () => {
    const out = antigravityAdapter.onHook(
      'PreToolUse',
      { toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } }, stepIdx: 3 },
      running,
      PT,
    );
    expect(out.change).toEqual({ state: 'running', tool: 'run_command', detail: 'run_command · npm test' });
    expect(out.reply).toEqual({});
  });

  it('PreToolUse sem toolCall → running, pensando', () => {
    const out = antigravityAdapter.onHook('PreToolUse', {}, running, PT);
    expect(out.change).toEqual({ state: 'running', tool: null, detail: detailThinking(PT) });
  });

  it('PreToolUse ask_question → needs-input + notificação', () => {
    const out = antigravityAdapter.onHook('PreToolUse', { toolCall: { name: 'ask_question', args: {} } }, running, PT);
    expect(out.change?.state).toBe('needs-input');
    expect(out.notification).toEqual({ kind: 'needs-input', text: t(PT, 'core.notificacao.aguardando') });
    expect(out.reply).toEqual({});
  });

  it('PostToolUse e PostInvocation → running, pensando, sem ferramenta', () => {
    for (const event of ['PostToolUse', 'PostInvocation']) {
      const out = antigravityAdapter.onHook(event, {}, running, PT);
      expect(out.change).toEqual({ state: 'running', tool: null, detail: detailThinking(PT) });
      expect(out.notification).toBeUndefined();
    }
  });

  it('Stop NO_TOOL_CALL → done + notificação done', () => {
    const out = antigravityAdapter.onHook('Stop', { terminationReason: 'NO_TOOL_CALL', fullyIdle: true }, running, PT);
    expect(out.change).toEqual({ state: 'done', detail: detailDone(PT), tool: null });
    expect(out.notification).toEqual({ kind: 'done', text: t(PT, 'core.notificacao.terminou') });
    expect(out.reply).toEqual({});
  });

  it('Stop sem motivo → done (o default)', () => {
    const out = antigravityAdapter.onHook('Stop', {}, running, PT);
    expect(out.change?.state).toBe('done');
    expect(out.notification?.kind).toBe('done');
  });

  it('Stop USER_CANCELED → idle, sem notificação', () => {
    const out = antigravityAdapter.onHook('Stop', { terminationReason: 'USER_CANCELED' }, running, PT);
    expect(out.change).toEqual({ state: 'idle', detail: null, tool: null });
    expect(out.notification).toBeUndefined();
  });

  it('Stop ERROR / MAX_* → stuck + notificação stuck', () => {
    for (const reason of ['ERROR', 'MAX_INVOCATIONS', 'MAX_FORCED_INVOCATIONS', 'MAX_TOKEN_BUDGET_EXCEEDED']) {
      const out = antigravityAdapter.onHook('Stop', { terminationReason: reason }, running, PT);
      expect(out.change).toEqual({ state: 'stuck', detail: detailStuck(PT), tool: null });
      expect(out.notification).toEqual({ kind: 'stuck', text: t(PT, 'core.notificacao.parouSemTerminar') });
    }
  });

  it('Stop com fullyIdle false (tarefa em segundo plano) → running, pensando, sem notificação', () => {
    const out = antigravityAdapter.onHook('Stop', { terminationReason: 'NO_TOOL_CALL', fullyIdle: false }, running, PT);
    expect(out.change).toEqual({ state: 'running', detail: detailThinking(PT), tool: null });
    expect(out.notification).toBeUndefined();
  });

  it('evento que o Bridge não registra (SessionStart de versão futura) → nada', () => {
    expect(antigravityAdapter.onHook('SessionStart', {}, session, PT)).toEqual({});
  });
});

/**
 * 0.22.0 — a linha da sessão `agy` (contexto + modelo) e o assunto da conversa.
 * O `agy` não tem statusline nem escreve o assunto no título do terminal: o
 * core sintetiza o `session.quota` do `transcript_full.jsonl` no
 * `Stop`/`PostInvocation` e tira o título do `conversation_summaries.db`.
 */
describe('Stop/PostInvocation do agy: contexto e título da sessão', () => {
  const CONV = 'cccccccc-1111-2222-3333-444444444444';
  const savedHome = process.env.BRIDGE_ANTIGRAVITY_HOME;
  let core: Core | undefined;
  let agyHome = '';

  beforeEach(() => {
    agyHome = tmpDir('bridge-agy-home-');
    process.env.BRIDGE_ANTIGRAVITY_HOME = agyHome;
  });

  afterEach(async () => {
    await core?.stop();
    core = undefined;
    if (savedHome === undefined) delete process.env.BRIDGE_ANTIGRAVITY_HOME;
    else process.env.BRIDGE_ANTIGRAVITY_HOME = savedHome;
  });

  function transcript(): string {
    const dir = join(agyHome, 'brain', CONV, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'transcript_full.jsonl');
    const lines = [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-10-22T15:00:00Z',
        content: '<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Gemini 4 Argon (Medium)\n</USER_SETTINGS_CHANGE>',
      },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-10-22T15:01:00Z', input_tokens: 900, cache_read_tokens: 100, output_tokens: 3 },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-10-22T15:02:00Z', input_tokens: 4000, cache_read_tokens: 1000, output_tokens: 9 },
    ];
    writeFileSync(path, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
    return path;
  }

  function summaries(title: string): void {
    const db = new Database(join(agyHome, 'conversation_summaries.db'));
    db.exec(
      'CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, parent_conversation_id TEXT)',
    );
    db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?)').run(CONV, title, '[]', '');
    db.close();
  }

  function agySession(c: Core): string {
    const cwd = tmpDir('bridge-agy-cwd-');
    const { workspace, pane } = c.deps.layout.createWorkspace({ cwd });
    return c.deps.sessions.create({ paneId: pane.id, workspaceId: workspace.id, kind: 'agent', agent: 'antigravity', cwd }).id;
  }

  it('onHook Stop com transcriptPath → quota com input+cacheRead da última resposta e o modelo do M1', () => {
    const out = antigravityAdapter.onHook('Stop', { conversationId: CONV, transcriptPath: transcript() }, running(), PT);
    expect(out.quota).toEqual({
      model: 'Gemini 4 Argon (Medium)',
      contextTokens: 5000,
      rateLimits: [],
      line: '',
      at: Date.parse('2026-10-22T15:02:00Z'),
    });
  });

  it('hook Stop pela rota: session.quota, db.quota e session.title vindos do agy', async () => {
    summaries('Bridge Interface Test');
    core = createCore({ profileDir: tmpDir('bridge-agy-prof-'), dbPath: ':memory:', port: 0, token: 'T', claudeHome: tmpDir('bridge-agy-ch-') });
    const c = core;
    const id = agySession(c);
    const eventos: BridgeEvent[] = [];
    c.deps.bus.on((e) => eventos.push(e));

    const res = await c.app.inject({
      method: 'POST',
      url: `/hooks/${id}/Stop?token=T`,
      payload: { conversationId: CONV, transcriptPath: transcript(), terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
    });
    expect(res.statusCode).toBe(200);

    const s = c.deps.sessions.get(id)!;
    expect(s.quota?.contextTokens).toBe(5000);
    expect(s.quota?.model).toBe('Gemini 4 Argon (Medium)');
    expect(c.deps.db.quota.get(id)?.contextTokens).toBe(5000);
    expect(s.title).toBe('Bridge Interface Test');
    expect(eventos.some((e) => e.type === 'session.quota' && e.id === id)).toBe(true);
    expect(eventos.some((e) => e.type === 'session.updated' && e.session.title === 'Bridge Interface Test')).toBe(true);
  });

  it('PostInvocation sem .db: contexto sim, título não, e nenhum erro', async () => {
    core = createCore({ profileDir: tmpDir('bridge-agy-prof-'), dbPath: ':memory:', port: 0, token: 'T', claudeHome: tmpDir('bridge-agy-ch-') });
    const c = core;
    const id = agySession(c);
    const res = await c.app.inject({
      method: 'POST',
      url: `/hooks/${id}/PostInvocation?token=T`,
      payload: { conversationId: CONV, transcriptPath: transcript() },
    });
    expect(res.statusCode).toBe(200);
    const s = c.deps.sessions.get(id)!;
    expect(s.quota?.contextTokens).toBe(5000);
    expect(s.title).toBeUndefined();
  });

  it('PreInvocation com título já gerado: só o título (o contexto é do fim do turno)', async () => {
    summaries('Assunto da conversa');
    core = createCore({ profileDir: tmpDir('bridge-agy-prof-'), dbPath: ':memory:', port: 0, token: 'T', claudeHome: tmpDir('bridge-agy-ch-') });
    const c = core;
    const id = agySession(c);
    await c.app.inject({ method: 'POST', url: `/hooks/${id}/PreInvocation?token=T`, payload: { conversationId: CONV, transcriptPath: transcript() } });
    const s = c.deps.sessions.get(id)!;
    expect(s.title).toBe('Assunto da conversa');
    expect(s.quota).toBeUndefined();
  });
});

function running(): Session {
  return { ...session, state: 'running' };
}
