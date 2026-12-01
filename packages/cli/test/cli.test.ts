/**
 * `bridge` fim-a-fim: sobe um core real (Fase 1-3, em memória) e roda o
 * binário BUILDADO (`bin/bridge.cjs`, gerado pelo `pretest` do
 * `package.json` — `npm run build && vitest run`) como processo filho, do
 * jeito que um usuário rodaria. Nenhuma chamada HTTP direta daqui: quem fala
 * com o core é sempre o binário, exatamente como em produção.
 */
import { execFileSync, spawn } from 'node:child_process';
import { NOTIFY_TEXT_MAX, truncateNotifyText } from '../src/commands.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import type { HelloState, Session } from '@bridge/shared';
import { createCore } from '../../core/src/core.js';
import type { Core } from '../../core/src/core.js';

const here = dirname(fileURLToPath(import.meta.url));
const binPath = join(here, '..', 'bin', 'bridge.cjs');
/** O `.cmd` é o que o Windows resolve como `bridge` — `where bridge` acha ELE. */
const cmdPath = join(here, '..', 'bin', 'bridge.cmd');

/** Pausa síncrona curta (git local é rápido; usada só pro retry do `git`). */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Mesmo cuidado do `api-tasks.test.ts` do core: antivírus/indexador do Windows às vezes segura o `.git` recém-criado. */
function git(cwd: string, args: string[]): string {
  let last: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
      });
    } catch (err) {
      last = err;
      sleepSync(150);
    }
  }
  throw last;
}

/** Todo diretório temporário nasce aqui — `afterAll` limpa a lista inteira (fix round 1, best effort). */
const trees: string[] = [];

function tmpTree(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  trees.push(dir);
  return dir;
}

/** Repo git temporário com um commit inicial — mesma receita do core (pasta com espaço, fora do repo do Bridge). */
function makeRepo(): string {
  const root = join(tmpTree('bridge cli tasks '), 'meu repo');
  mkdirSync(root);
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.name', 'Bridge CLI Test']);
  git(root, ['config', 'user.email', 'test@bridge.local']);
  git(root, ['config', 'commit.gpgsign', 'false']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['config', 'core.safecrlf', 'false']);
  writeFileSync(join(root, 'leiame.md'), 'ola\n', 'utf8');
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'inicial']);
  return root;
}

function waitFor(check: () => boolean, timeoutMs = 15000, intervalMs = 50): Promise<void> {
  return new Promise((res, rej) => {
    const start = Date.now();
    const tick = (): void => {
      if (check()) return res();
      if (Date.now() - start > timeoutMs) return rej(new Error('timeout esperando condição'));
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

interface CliRun {
  status: number;
  stdout: string;
  stderr: string;
}

/**
 * `spawnSync` NÃO SERVE aqui: ele bloqueia o event loop do processo que o
 * chama até o filho sair — e o core (Fastify) roda `in-process`, no MESMO
 * worker do vitest que chamaria `spawnSync`. `bridge notify` (o filho) fica
 * esperando a resposta HTTP do core; o core fica preso porque o loop que
 * processaria a request está congelado esperando o filho — dois lados
 * travados um no outro pra sempre. `spawn` assíncrono mantém o loop vivo.
 */
function runCli(args: string[], env: NodeJS.ProcessEnv, timeoutMs = 15000): Promise<CliRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [binPath, ...args], { env });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`bridge ${args.join(' ')} não terminou em ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ status: code ?? -1, stdout, stderr });
    });
  });
}

/**
 * Ambiente pro `.cmd`: PATH controlado (só o System32, pra `where.exe`
 * existir) e sem duplicar a chave `Path`/`PATH` — no Windows as duas seriam a
 * mesma variável, e passar as duas pro filho é comportamento indefinido.
 */
function envWithPath(base: NodeJS.ProcessEnv, path: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (/^path$/i.test(key)) continue;
    env[key] = value;
  }
  env.Path = path;
  return env;
}

const SYSTEM32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');

/** Roda o `bridge.cmd` pelo cmd.exe, como um terminal do usuário faria. */
function runCmd(args: string[], env: NodeJS.ProcessEnv, timeoutMs = 15000): Promise<CliRun> {
  return new Promise((resolve, reject) => {
    // Args separados (nada de montar a linha na mão): o `cmd /c` com a linha
    // inteira entre aspas ainda passa pelo escape do `spawn` e vira lixo.
    const child = spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', cmdPath, ...args], {
      env,
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`bridge.cmd ${args.join(' ')} não terminou em ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ status: code ?? -1, stdout, stderr });
    });
  });
}

let core: Core;
let profileDir: string;
let port: number;
let token: string;
let baseEnv: NodeJS.ProcessEnv;
let workspaceId: string;
let workspaceName: string;
let tabId: string;
let paneId: string;
let sessionId: string;

beforeAll(async () => {
  profileDir = tmpTree('bridge-cli-profile-');
  core = createCore({ profileDir, dbPath: ':memory:', port: 0 });
  // Idioma FIXO (spec §13): estes testes afirmam TEXTO, e o default do
  // produto é `'system'`. Sem fixar os dois lados — o do core, que a CLI
  // pergunta, e o `BRIDGE_LANG`, que vale com o core fechado — a suíte
  // falharia numa máquina em inglês por um motivo que não é o dela.
  core.updateConfig({ ui: { language: 'pt-BR' } });
  const started = await core.start();
  port = started.port;
  token = started.token;

  baseEnv = { ...process.env, BRIDGE_PROFILE_DIR: profileDir, BRIDGE_LANG: 'pt-BR' };
  delete baseEnv.BRIDGE_PORT;
  delete baseEnv.BRIDGE_TOKEN;
  delete baseEnv.BRIDGE_SESSION;

  const wsDir = tmpTree('bridge-cli-ws-');
  const created = await core.createWorkspace({ cwd: wsDir });
  workspaceId = created.workspace.id;
  workspaceName = created.workspace.name;
  tabId = created.tab.id;
  paneId = created.pane.id;

  const session = await core.createSession({ paneId, kind: 'shell' });
  sessionId = session.id;
});

afterAll(async () => {
  await core.stop();
  // Fix round 1 (minor): best effort — um handle preso (AV/indexador do
  // Windows) não pode derrubar a suíte inteira, então cada remoção é
  // isolada e o erro, engolido.
  for (const dir of trees) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
});


describe('bridge (CLI)', () => {
  it('sem core: sai 1 com a mensagem pt-BR', async () => {
    const emptyProfile = tmpTree('bridge-cli-sem-core-');
    const env = { ...baseEnv, BRIDGE_PROFILE_DIR: emptyProfile };
    const res = await runCli(['status'], env);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('Bridge não está aberto (instance.json não encontrado ou core morto)');
  });

  it('resolveInstance via BRIDGE_PORT/BRIDGE_TOKEN do ambiente, sem instance.json (fix round 1)', async () => {
    // `APPDATA` aponta pra uma pasta vazia de propósito: prova que o caminho
    // do ambiente é usado ANTES (e sem precisar) de qualquer instance.json —
    // se a implementação regredisse pro fallback de arquivo, este teste
    // pegaria (a pasta não tem `bridge\instance.json` nenhum).
    const emptyAppData = tmpTree('bridge-cli-appdata-');
    const env: NodeJS.ProcessEnv = { ...process.env, BRIDGE_PORT: String(port), BRIDGE_TOKEN: token, APPDATA: emptyAppData };
    delete env.BRIDGE_PROFILE_DIR;
    delete env.BRIDGE_SESSION;

    const res = await runCli(['status', '--json'], env);
    expect(res.status).toBe(0);
    const status = JSON.parse(res.stdout) as { alive: boolean; port: number };
    expect(status.alive).toBe(true);
    expect(status.port).toBe(port);
  });

  it('notify: cria notificação custom na sessão atual (BRIDGE_SESSION)', async () => {
    const env = { ...baseEnv, BRIDGE_SESSION: sessionId };
    const res = await runCli(['notify', 'notificacao cli', '--json'], env);
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed).toMatchObject({ ok: true, sessionId, text: 'notificacao cli' });

    const list = core.deps.db.notifications.list(50);
    expect(list.some((n) => n.sessionId === sessionId && n.kind === 'custom' && n.text === 'notificacao cli')).toBe(
      true,
    );
  });

  it('notify sem sessão: exit 1 pedindo --session ou painel do Bridge', async () => {
    const res = await runCli(['notify', 'oi'], baseEnv);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('sem sessão: use --session ou rode de dentro de um painel do Bridge');
  });

  it('notify -- "--texto": o terminador libera texto que começa com -- (fix round 1)', async () => {
    const env = { ...baseEnv, BRIDGE_SESSION: sessionId };
    const res = await runCli(['notify', '--', '--urgente: build quebrou'], env);
    expect(res.status).toBe(0);
    const list = core.deps.db.notifications.list(50);
    expect(list.some((n) => n.sessionId === sessionId && n.text === '--urgente: build quebrou')).toBe(true);
  });

  it('notify: sem aspas, sem terminador, "--texto" solto vira flag desconhecida (fix round 1)', async () => {
    const env = { ...baseEnv, BRIDGE_SESSION: sessionId };
    const res = await runCli(['notify', '--nao-e-uma-flag'], env);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('flag desconhecida: --nao-e-uma-flag');
  });

  it('list --json: lista a sessão criada', async () => {
    const res = await runCli(['list', '--json'], baseEnv);
    expect(res.status).toBe(0);
    const sessions = JSON.parse(res.stdout) as Array<{ id: string; state: string }>;
    expect(sessions.some((s) => s.id === sessionId)).toBe(true);
  });

  it('list (humano): tabela com o id da sessão', async () => {
    const res = await runCli(['list'], baseEnv);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain(sessionId);
  });

  it('flag desconhecida: exit 1 (fix round 1, minor)', async () => {
    const res = await runCli(['list', '--bogus', '--json'], baseEnv);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('flag desconhecida: --bogus');
  });

  it('focus <sessionId>: marca as notificações da sessão como lidas e emite session.reveal pra UI', async () => {
    const notif = core.deps.notifications.push(sessionId, 'custom', 'foco pendente');
    expect(notif).toBeDefined();
    expect(core.deps.notifications.unread().some((n) => n.id === notif!.id)).toBe(true);
    const reveals: string[] = [];
    const off = core.deps.bus.on((e) => {
      if (e.type === 'session.reveal') reveals.push(e.id);
    });

    const res = await runCli(['focus', sessionId, '--json'], baseEnv);
    off();
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({ ok: true, sessionId });
    expect(core.deps.notifications.unread().some((n) => n.id === notif!.id)).toBe(false);
    // É o evento que leva a janela principal até a sessão (workspace, aba,
    // painel) — sem ele o comando só marcava o foco no core.
    expect(reveals).toEqual([sessionId]);
  });

  it('focus <workspaceName>: resolve pra uma sessão do workspace', async () => {
    const notif = core.deps.notifications.push(sessionId, 'custom', 'foco por workspace');
    expect(core.deps.notifications.unread().some((n) => n.id === notif!.id)).toBe(true);

    const res = await runCli(['focus', workspaceName, '--json'], baseEnv);
    expect(res.status).toBe(0);
    expect(core.deps.notifications.unread().some((n) => n.id === notif!.id)).toBe(false);
  });

  it('nome de workspace ambíguo: exit 1 com os dois ids (fix round 1)', async () => {
    // Dois workspaces com o MESMO nome, criados só pra este teste — nasce
    // depois do teste de `focus <workspaceName>` acima de propósito, senão
    // `workspaceName` deixaria de resolver pra uma sessão só.
    const dupDir = tmpTree('bridge-cli-dup-');
    const dup = await core.createWorkspace({ cwd: dupDir, name: workspaceName });

    const res = await runCli(['task', 'rm', workspaceName, '--json'], baseEnv);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(`nome ambíguo: 2 workspaces chamados '${workspaceName}' — use o id:`);
    expect(res.stderr).toContain(workspaceId);
    expect(res.stderr).toContain(dup.workspace.id);

    // Não é worktree nenhum dos dois — nada foi de fato removido, mas
    // confirma que a resolução do nome falhou ANTES de tocar a rota.
    expect(core.deps.db.workspaces.get(workspaceId)).toBeDefined();
    expect(core.deps.db.workspaces.get(dup.workspace.id)).toBeDefined();
  });

  it('new --workspace: cria sessão shell num split do workspace', async () => {
    const before = core.deps.db.panes.listByTab(tabId).length;
    const res = await runCli(['new', '--workspace', workspaceId, '--json'], baseEnv);
    expect(res.status).toBe(0);
    const session = JSON.parse(res.stdout) as { id: string; kind: string; paneId: string };
    expect(session.kind).toBe('shell');
    expect(session.paneId).not.toBe(paneId);

    const after = core.deps.db.panes.listByTab(tabId).length;
    expect(after).toBe(before + 1);
    expect(core.deps.sessions.get(session.id)?.kind).toBe('shell');
  });

  it('--workspace=<id> (fix round 1): --flag=valor funciona igual --flag valor', async () => {
    const res = await runCli(['new', `--workspace=${workspaceId}`, '--json'], baseEnv);
    expect(res.status).toBe(0);
    const session = JSON.parse(res.stdout) as { kind: string };
    expect(session.kind).toBe('shell');
  });

  it('--split inválido: exit 1 (fix round 1, minor)', async () => {
    const res = await runCli(['new', '--workspace', workspaceId, '--split', 'diagonal', '--json'], baseEnv);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('--split');
  });

  it('send: escreve no stdin e aparece no scrollback', async () => {
    const res = await runCli(['send', sessionId, 'echo bridge-cli-marca'], baseEnv);
    expect(res.status).toBe(0);
    await waitFor(() => core.deps.pty.scrollback(sessionId).includes('bridge-cli-marca'));
  });

  it('send: positionals extras (texto sem aspas) são unidos com espaço (fix round 1)', async () => {
    const res = await runCli(['send', sessionId, 'echo', 'varias', 'palavras'], baseEnv);
    expect(res.status).toBe(0);
    await waitFor(() => core.deps.pty.scrollback(sessionId).includes('varias palavras'));
  });

  it('status --json: core vivo, porta e sessões', async () => {
    const res = await runCli(['status', '--json'], baseEnv);
    expect(res.status).toBe(0);
    const status = JSON.parse(res.stdout) as { alive: boolean; port: number; sessions: number };
    expect(status.alive).toBe(true);
    expect(status.port).toBe(port);
    expect(status.sessions).toBeGreaterThan(0);
  });

  it('task new / merge / rm: worktree fim-a-fim, sem agente', async () => {
    const repoPath = makeRepo();

    const created = await runCli(['task', 'new', repoPath, 'minha-tarefa', '--no-agent', '--json'], baseEnv);
    expect(created.status).toBe(0);
    const task = JSON.parse(created.stdout) as { workspace: { id: string; name: string; worktree?: { path: string } } };
    expect(task.workspace.worktree?.path).toBeTruthy();
    expect(core.deps.db.workspaces.get(task.workspace.id)?.worktree).toBeDefined();

    const merged = await runCli(['task', 'merge', task.workspace.id, '--json'], baseEnv);
    expect(merged.status).toBe(0);
    expect(JSON.parse(merged.stdout)).toMatchObject({ mode: 'ff-only' });

    const removed = await runCli(['task', 'rm', task.workspace.id, '--json'], baseEnv);
    expect(removed.status).toBe(0);
    expect(core.deps.db.workspaces.get(task.workspace.id)).toBeUndefined();
  });

  it('--no-agent ANTES dos positionals: o repo não vira valor da flag', async () => {
    const repoPath = makeRepo();
    const res = await runCli(['task', 'new', '--no-agent', repoPath, 'flag-na-frente', '--json'], baseEnv);
    expect(res.status, `stderr: ${res.stderr}`).toBe(0);
    const task = JSON.parse(res.stdout) as { workspace: { id: string; worktree?: { path: string } } };
    expect(task.workspace.worktree?.path).toBeTruthy();
    await runCli(['task', 'rm', task.workspace.id, '--json'], baseEnv);
  });

  it('--base=main (fix round 1): --flag=valor em task new', async () => {
    const repoPath = makeRepo();
    const res = await runCli(
      ['task', 'new', repoPath, 'outra-tarefa', '--base=main', '--no-agent', '--json'],
      baseEnv,
    );
    expect(res.status).toBe(0);
    const task = JSON.parse(res.stdout) as { workspace: { id: string; worktree?: { path: string; base?: string } } };
    expect(task.workspace.worktree?.path).toBeTruthy();

    // limpa pra não deixar worktree pendurado além do que o `afterAll` já cobre.
    await runCli(['task', 'rm', task.workspace.id, '--json'], baseEnv);
  });

  /**
   * `bridge resume [paneId]` (Fase 5): retoma a conversa do agente que rodava
   * num painel. O adaptador `claude` é trocado por um falso — o Claude de
   * verdade não sobe em teste, mas o caminho (rota → `createSession` →
   * `launch` com `--resume`) é o mesmo de produção.
   */
  describe('resume', () => {
    const fakeAgentPath = join(here, '..', '..', 'core', 'test', 'fake-agent.cjs');

    /** Workspace novo (painel livre) já marcado como "aqui rodava o Claude <conversa>". */
    async function paneComConversa(conversa: string): Promise<string> {
      const created = await core.createWorkspace({ cwd: tmpTree('bridge-cli-resume-') });
      core.deps.layout.setPaneLast(created.pane.id, 'agent', 'claude', conversa);
      return created.pane.id;
    }

    beforeAll(() => {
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
    });

    it('resume <paneId> --json: sobe o agente com a conversa guardada', async () => {
      const pane = await paneComConversa('11111111-2222-3333-4444-555555555555');
      const res = await runCli(['resume', pane, '--json'], baseEnv);
      expect(res.status, `stderr: ${res.stderr}`).toBe(0);
      const session = JSON.parse(res.stdout) as { id: string; kind: string; paneId: string; resumedFrom: string };
      expect(session.kind).toBe('agent');
      expect(session.paneId).toBe(pane);
      expect(session.resumedFrom).toBe('11111111-2222-3333-4444-555555555555');
      expect(core.deps.sessions.get(session.id)?.kind).toBe('agent');
    }, 30000);

    it('resume <paneId> (humano): "Retomando a conversa <id8> no painel <paneId>"', async () => {
      const pane = await paneComConversa('abcdef12-2222-3333-4444-555555555555');
      const res = await runCli(['resume', pane], baseEnv);
      expect(res.status, `stderr: ${res.stderr}`).toBe(0);
      expect(res.stdout.trim()).toBe(`Retomando a conversa abcdef12 no painel ${pane}`);
    }, 30000);

    it('painel sem conversa: exit 1 com "Este painel não tem conversa pra retomar"', async () => {
      const created = await core.createWorkspace({ cwd: tmpTree('bridge-cli-resume-vazio-') });
      const res = await runCli(['resume', created.pane.id], baseEnv);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('Este painel não tem conversa pra retomar');
    });

    it('sem paneId, de dentro do painel: o shell dá lugar ao agente retomado', async () => {
      // O caso normal do comando (fix round 1): o painel voltou como SHELL
      // vivo e é de dentro dele que se digita `bridge resume`. Aqui a CLI roda
      // fora do PTY (é filho do vitest), então dá pra ver a frase que o
      // usuário, no painel de verdade, perde junto com o shell.
      const created = await core.createWorkspace({ cwd: tmpTree('bridge-cli-resume-shell-') });
      const shell = await core.createSession({ paneId: created.pane.id, kind: 'shell' });
      core.deps.layout.setPaneLast(created.pane.id, 'agent', 'claude', 'fedcba98-2222-3333-4444-555555555555');

      const env = { ...baseEnv, BRIDGE_SESSION: shell.id };
      const res = await runCli(['resume'], env);
      expect(res.status, `stderr: ${res.stderr}`).toBe(0);
      expect(res.stdout.trim()).toBe(`Retomando a conversa fedcba98 no painel ${created.pane.id}`);
      expect(core.deps.sessions.get(shell.id)).toBeUndefined();
      expect(core.deps.sessions.byPane(created.pane.id)?.kind).toBe('agent');
    }, 30000);

    it('painel com agente vivo: exit 1 com a dica de passar outro painel', async () => {
      const created = await core.createWorkspace({ cwd: tmpTree('bridge-cli-resume-agente-') });
      await core.createSession({ paneId: created.pane.id, kind: 'agent', agent: 'claude', resume: 'conversa-viva' });

      const res = await runCli(['resume', created.pane.id], baseEnv);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('este painel já está com um agente');
      expect(res.stderr).toContain('bridge resume <paneId>');
    }, 30000);

    it('painel inexistente: exit 1 com a mensagem do core', async () => {
      const res = await runCli(['resume', 'pane_nao_existe'], baseEnv);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('painel não encontrado: pane_nao_existe');
    });
  });

  /**
   * Minor 12 da onda final: ajuda e versão são o primeiro contato de quem
   * instalou o app — e não podem depender do core estar de pé (`bridge` num
   * terminal com o Bridge fechado imprimia "Bridge não está aberto" pra
   * `--help`, que é a hora em que a pessoa mais precisa da lista de comandos).
   */
  describe('ajuda e versão', () => {
    const noCoreEnv = (): NodeJS.ProcessEnv => ({ ...baseEnv, BRIDGE_PROFILE_DIR: tmpTree('bridge-cli-help-') });

    it('bridge --help sai 0 com a lista de comandos no stdout, SEM core', async () => {
      const res = await runCli(['--help'], noCoreEnv());
      expect(res.status).toBe(0);
      expect(res.stderr).toBe('');
      expect(res.stdout).toContain('bridge notify');
      expect(res.stdout).toContain('bridge ask');
      expect(res.stdout).toContain('--json');
    });

    it('a ajuda lista exatamente os comandos que existem', async () => {
      const out = await runCli(['--help'], noCoreEnv());
      const cmds = [...new Set(out.stdout.match(/bridge [a-z]+/g))].sort();
      expect(cmds).toEqual(
        ['ask', 'focus', 'list', 'new', 'notify', 'resume', 'send', 'status', 'task', 'usage', 'watch'].map(
          (c) => `bridge ${c}`,
        ),
      );
    });

    it('bridge sem argumento nenhum mostra a ajuda no stdout e sai 0', async () => {
      const res = await runCli([], noCoreEnv());
      expect(res.status).toBe(0);
      expect(res.stdout).toContain('bridge notify');
      expect(res.stderr).toBe('');
    });

    it('bridge --version imprime a versão e sai 0, SEM core', async () => {
      const res = await runCli(['--version'], noCoreEnv());
      expect(res.status).toBe(0);
      expect(res.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
    });

    it('comando desconhecido continua sendo erro (1, no stderr)', async () => {
      // Com o core de pé: o desconhecido tem que morrer no dispatch, e não
      // antes — nem virar ajuda.
      const res = await runCli(['inventado'], baseEnv);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('comando desconhecido');
    });
  });

  /**
   * Minor 11: o `bridge.cmd` é o que o Windows resolve como `bridge` (o
   * instalador põe a pasta dele no PATH). Sem Node no PATH ele dizia
   * `'node' não é reconhecido` — mensagem do cmd.exe, não do Bridge.
   */
  describe('bridge.cmd (o que o Windows resolve como `bridge`)', () => {
    it('sem node no PATH: mensagem pt-BR do Bridge e código 1', async () => {
      const env = envWithPath(baseEnv, SYSTEM32);
      delete env.BRIDGE_NODE;
      const res = await runCmd(['status'], env);
      expect(res.status).toBe(1);
      expect(`${res.stderr}${res.stdout}`).toContain('Bridge precisa do Node.js 22+ no PATH (ou BRIDGE_NODE=<caminho>)');
    });

    it('BRIDGE_NODE aponta o executável quando o PATH não tem node', async () => {
      const env = envWithPath(baseEnv, SYSTEM32);
      env.BRIDGE_NODE = process.execPath;
      const res = await runCmd(['status', '--json'], env);
      expect(res.status, `stderr: ${res.stderr}`).toBe(0);
      expect((JSON.parse(res.stdout) as { alive: boolean }).alive).toBe(true);
    });

    it('com node no PATH funciona sem BRIDGE_NODE nenhum', async () => {
      const env = envWithPath(baseEnv, `${dirname(process.execPath)};${SYSTEM32}`);
      delete env.BRIDGE_NODE;
      const res = await runCmd(['status', '--json'], env);
      expect(res.status, `stderr: ${res.stderr}`).toBe(0);
      expect((JSON.parse(res.stdout) as { alive: boolean }).alive).toBe(true);
    });
  });

  /**
   * `bridge watch` (BACKLOG, "Ideias"): o filtro `?events=` do `/ws` existia
   * só pro processo main do Electron. Aqui ele vira comando — e é a única
   * forma de olhar o barramento do core sem abrir a janela.
   *
   * O processo não termina sozinho: cada teste coleta a saída até a condição e
   * mata o filho. Nada de `SIGINT` (no Windows ele não chega ao processo);
   * `kill()` basta, e o que se afirma é a SAÍDA, não o código de retorno.
   */
  describe('watch', () => {
    /** Sobe `bridge watch`, espera `until` na saída acumulada e mata o filho. */
    function watchUntil(args: string[], until: (out: string) => boolean, timeoutMs = 15000): Promise<CliRun> {
      return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [binPath, 'watch', ...args], { env: baseEnv });
        let stdout = '';
        let stderr = '';
        const finish = (): void => {
          clearTimeout(timer);
          child.kill();
          resolve({ status: 0, stdout, stderr });
        };
        const timer = setTimeout(() => {
          child.kill();
          reject(new Error(`bridge watch não produziu o esperado em ${timeoutMs}ms (stdout: ${stdout} / stderr: ${stderr})`));
        }, timeoutMs);
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
          if (until(stdout)) finish();
        });
        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
        });
        child.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
    }

    it('--json imprime o hello e os eventos que passam pelo filtro, um por linha', async () => {
      const run = watchUntil(['--events', 'notification', '--json'], (out) => out.includes('notification.new'));
      // Dá tempo do socket abrir antes de o core emitir o evento.
      await new Promise((r) => setTimeout(r, 800));
      core.deps.notifications.push(sessionId, 'done', 'evento pro watch');
      const res = await run;

      const linhas = res.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l) as { type: string });
      // O `hello` ignora o filtro de propósito (é o snapshot que abre a conexão).
      expect(linhas[0]?.type).toBe('hello');
      expect(linhas.some((l) => l.type === 'notification.new')).toBe(true);
      // O filtro é do SERVIDOR: nada de `pty.*` chega aqui.
      expect(linhas.some((l) => l.type.startsWith('pty.'))).toBe(false);
      // A saudação vai pro STDERR, senão `bridge watch --json | jq` engasgaria.
      expect(res.stderr).toContain('eventos: notification');
      expect(res.stderr).not.toContain(token);
    }, 30000);

    it('sem --json sai uma linha por evento com hora, type e o id que ele carrega', async () => {
      const run = watchUntil(['--events', 'notification'], (out) => out.includes('notification.new'));
      await new Promise((r) => setTimeout(r, 800));
      core.deps.notifications.push(sessionId, 'stuck', 'linha humana');
      const res = await run;

      const linha = res.stdout.split(/\r?\n/).find((l) => l.includes('notification.new'));
      expect(linha).toMatch(/^\d{2}:\d{2}:\d{2} {2}notification\.new/);
    }, 30000);

    it('flag desconhecida é erro, como no resto da CLI', async () => {
      const res = await runCli(['watch', '--evets', 'notification'], baseEnv);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('flag desconhecida: --evets');
    });
  });
});

/**
 * `bridge ask` e o `--agent agy` contra um core FALSO: HTTP
 * + `/ws` montados aqui, sem PTY nem agente nenhum. O core de verdade da suíte
 * acima não serve — o `ask` espera um turno do agente terminar em `done`, e a
 * rota `/reply` é de outra task; o que se prova aqui é a CONVERSA da CLI com o
 * core: quais rotas, em que ordem, com que corpo, e o que sai no terminal.
 */
interface FakeReq {
  method: string;
  path: string;
  body: unknown;
  at: number;
}

interface FakeOpts {
  state?: HelloState;
  /** `POST /api/sessions` responde 202 (escalonador segurou) em vez da sessão criada. */
  queued?: boolean;
  reply?: Record<string, unknown>;
  aborted?: string;
  /** A sessão nova morre antes do primeiro byte (agente que não sobe). */
  exitBeforeOutput?: boolean;
  /**
   * Estados que a sessão alvo anuncia (`session.state`) depois do POST do
   * roteiro. Com `stuck` o roteiro NÃO termina — o runner de verdade fica
   * esperando o `done`/`idle` que viria depois da resposta do dono.
   */
  targetStates?: string[];
}

interface FakeBridge {
  env: NodeJS.ProcessEnv;
  reqs: FakeReq[];
  /** Quando o core falso anunciou `sawOutput: true` da sessão nova. */
  sawOutputAt?: number;
  close: () => Promise<void>;
}

function fakeSession(over: Partial<Session> & { id: string }): Session {
  return {
    paneId: 'pane_x',
    workspaceId: 'ws_1',
    kind: 'agent',
    state: 'idle',
    stateSince: 1,
    createdAt: 1,
    ...over,
  } as Session;
}

function fakeState(sessions: Session[]): HelloState {
  return {
    layout: {
      repos: [],
      workspaces: [
        { id: 'ws_1', name: 'app', cwd: 'C:\\projetos\\app', createdAt: 1 },
        { id: 'ws_2', name: 'outro', cwd: 'C:\\projetos\\outro', createdAt: 2 },
      ],
      tabs: [
        { id: 'tab_1', workspaceId: 'ws_1', title: 'Terminal', kind: 'terminal', order: 0 },
        { id: 'tab_2', workspaceId: 'ws_2', title: 'Terminal', kind: 'terminal', order: 0 },
      ],
      panes: [
        { id: 'pane_0', tabId: 'tab_1', cwd: 'C:\\projetos\\app' },
        { id: 'pane_1', tabId: 'tab_1', cwd: 'C:\\projetos\\app' },
        { id: 'pane_9', tabId: 'tab_2', cwd: 'C:\\projetos\\outro' },
      ],
      layouts: {},
    },
    sessions,
    unread: [],
  } as unknown as HelloState;
}

async function fakeBridge(opts: FakeOpts = {}): Promise<FakeBridge> {
  const reqs: FakeReq[] = [];
  const sockets: Array<{ events: string[]; ws: WsSocket }> = [];
  const state = opts.state ?? fakeState([]);
  const fake: FakeBridge = { env: {}, reqs, close: async () => undefined };
  let pendingAgent: unknown;

  /** Mesmo filtro do `/ws` de verdade: prefixo de `type`. */
  const emit = (msg: Record<string, unknown>): void => {
    const type = String(msg.type);
    for (const s of sockets) {
      if (s.events.length === 0 || s.events.some((p) => type.startsWith(p))) s.ws.send(JSON.stringify(msg));
    }
  };
  /** A sessão nova nasce muda e só depois "fala" (o primeiro byte do PTY). */
  const mortas = new Set<string>();
  const announce = (session: Session): void => {
    emit({ type: 'session.created', session });
    if (opts.exitBeforeOutput) {
      mortas.add(session.id);
      // Como o core de verdade (`Sessions.exited`): a morte chega SÓ como
      // `session.exited { id, exitCode }` — nenhum `session.updated` antes.
      setTimeout(() => emit({ type: 'session.exited', id: session.id, exitCode: 1 }), 80);
      return;
    }
    setTimeout(() => {
      fake.sawOutputAt = Date.now();
      emit({ type: 'session.updated', session: { ...session, sawOutput: true } });
    }, 80);
  };
  const novaSessao = (agent: unknown): Session =>
    fakeSession({
      id: 'sess_novo',
      paneId: 'pane_2',
      agent: agent as Session['agent'],
      state: 'running',
      sawOutput: false,
    });

  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString('utf8')));
    req.on('end', () => {
      const body = raw ? (JSON.parse(raw) as unknown) : undefined;
      const path = req.url ?? '';
      const method = req.method ?? 'GET';
      reqs.push({ method, path, body, at: Date.now() });
      const send = (code: number, payload?: unknown): void => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(payload === undefined ? '' : JSON.stringify(payload));
      };
      const sessionAgent = (body as { agent?: unknown } | undefined)?.agent;
      if (method === 'GET' && path === '/api/state') return send(200, state);
      if (method === 'GET' && path === '/api/repos') return send(200, [{ id: 'repo_1', path: 'C:\\r', name: 'r' }]);
      if (method === 'POST' && path === '/api/tasks') return send(201, { workspace: { id: 'ws_t', name: 'minha-task' } });
      if (method === 'POST' && /^\/api\/panes\/[^/]+\/split$/.test(path)) {
        return send(201, { id: 'pane_2', tabId: 'tab_1', cwd: 'C:\\projetos\\app' });
      }
      if (method === 'POST' && path === '/api/sessions') {
        if (opts.queued) {
          pendingAgent = sessionAgent;
          return send(202, { queued: true, id: 'launch_1', position: 1, reason: 'max-concurrent' });
        }
        const s = novaSessao(sessionAgent);
        send(201, s);
        announce(s);
        return;
      }
      if (method === 'POST' && path === '/api/launcher/launch-now') {
        send(200, {});
        announce(novaSessao(pendingAgent));
        return;
      }
      const script = /^\/api\/sessions\/([^/]+)\/script$/.exec(path);
      if (script && method === 'POST') {
        const sessionId = decodeURIComponent(script[1]!);
        if (mortas.has(sessionId)) return send(422, { error: 'sessão encerrada (core falso)' });
        send(202, { total: 1 });
        setTimeout(() => {
          emit({ type: 'script.step', sessionId, index: 0, total: 1, phase: 'typing' });
          for (const st of opts.targetStates ?? []) {
            emit({ type: 'session.state', id: sessionId, state: st, stateSince: Date.now() });
          }
          if (opts.targetStates?.includes('stuck')) return;
          emit({
            type: 'script.finished',
            sessionId,
            steps: opts.aborted ? 0 : 1,
            ...(opts.aborted ? { aborted: opts.aborted } : {}),
          });
        }, 30);
        return;
      }
      if (script && method === 'DELETE') return send(200, {});
      const reply = /^\/api\/sessions\/([^/]+)\/reply$/.exec(path);
      if (reply && method === 'GET') {
        const sessionId = decodeURIComponent(reply[1]!);
        return send(200, opts.reply ?? { sessionId, agent: 'claude', state: 'done', text: 'tudo certo' });
      }
      // 0.21.1 — o `ask` espera a tela do agente ficar quieta (`waitQuietScreen`)
      // antes de digitar. Tela estável: a espera é só o `ASK_QUIET_MS` (1,5 s).
      if (method === 'GET' && /^\/api\/sessions\/[^/]+\/scrollback$/.test(path)) {
        return send(200, { data: '> pronto', cols: 80, rows: 24 });
      }
      send(404, { error: 'rota falsa ausente' });
    });
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const events = (url.searchParams.get('events') ?? '').split(',').filter((e) => e !== '');
    wss.handleUpgrade(req, socket, head, (ws) => {
      const entry = { events, ws };
      sockets.push(entry);
      ws.on('close', () => {
        const i = sockets.indexOf(entry);
        if (i >= 0) sockets.splice(i, 1);
      });
      // O `hello` ignora o filtro, como no core de verdade.
      ws.send(JSON.stringify({ type: 'hello', state }));
    });
  });
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
  const addr = server.address() as AddressInfo;
  fake.env = {
    ...process.env,
    BRIDGE_PORT: String(addr.port),
    BRIDGE_TOKEN: 'tok-falso',
    BRIDGE_LANG: 'pt-BR',
    BRIDGE_PROFILE_DIR: tmpTree('bridge-cli-ask-'),
  };
  delete fake.env.BRIDGE_SESSION;
  fake.close = async () => {
    for (const client of wss.clients) client.terminate();
    wss.close();
    await new Promise<void>((res) => server.close(() => res()));
  };
  return fake;
}

describe('--agent agy e bridge ask (core falso)', () => {
  const abertos: FakeBridge[] = [];
  afterEach(async () => {
    while (abertos.length > 0) await abertos.pop()!.close();
  });
  async function abre(opts?: FakeOpts): Promise<FakeBridge> {
    const fake = await fakeBridge(opts);
    abertos.push(fake);
    return fake;
  }
  /** As rotas que o comando chamou, sem o `GET /api/config` que todo processo faz (idioma). */
  const rotas = (fake: FakeBridge): string[] =>
    fake.reqs.map((r) => `${r.method} ${r.path}`).filter((r) => r !== 'GET /api/config');
  /**
   * As rotas com a sondagem da tela quieta (0.21.1, `waitQuietScreen`) colapsada
   * numa linha: quantos `GET …/scrollback` saem depende do relógio, a ordem não.
   */
  const rotasSemSondagem = (fake: FakeBridge): string[] =>
    rotas(fake).filter((r, i, all) => !(r.endsWith('/scrollback') && all[i - 1] === r));

  /** O chamador: a sessão Claude de onde o `bridge ask` sai, no painel `pane_1` do `ws_1`. */
  const chamador = fakeSession({ id: 'sess_chamador', paneId: 'pane_1', agent: 'claude', state: 'running' });

  it('new --agent agy: a sessão nasce `antigravity`', async () => {
    const fake = await abre();
    const res = await runCli(['new', '--agent', 'agy', '--json'], fake.env);
    expect(res.status, `stderr: ${res.stderr}`).toBe(0);
    const criar = fake.reqs.find((r) => r.method === 'POST' && r.path === '/api/sessions');
    expect(criar?.body).toMatchObject({ kind: 'agent', agent: 'antigravity' });
  });

  it('task new … --agent agy: a tarefa nasce com o agente `antigravity`', async () => {
    const fake = await abre();
    const res = await runCli(['task', 'new', 'repo_1', 'minha-task', '--agent', 'AGY'], fake.env);
    expect(res.status, `stderr: ${res.stderr}`).toBe(0);
    const criar = fake.reqs.find((r) => r.method === 'POST' && r.path === '/api/tasks');
    expect(criar?.body).toMatchObject({ repoId: 'repo_1', name: 'minha-task', agent: 'antigravity' });
  });

  describe('ask', () => {
    /**
     * Uma Antigravity livre que um `ask` anterior abriu (`tag: 'bridge-ask'`)
     * no workspace do chamador, e as que NÃO servem — inclusive a
     * conversa de trabalho do dono (sem marca) e o `agy` hospedado num shell.
     */
    const ASK = 'bridge-ask';
    const comAgy = (): HelloState =>
      fakeState([
        chamador,
        fakeSession({ id: 'sess-agy-dono', agent: 'antigravity', state: 'idle', sawOutput: true }),
        fakeSession({ id: 'sess-agy-shell', kind: 'shell', hosted: { agent: 'antigravity' } as Session['hosted'], state: 'done' }),
        fakeSession({ id: 'sess-agy-morta', agent: 'antigravity', state: 'exited', tag: ASK }),
        fakeSession({ id: 'sess-agy-ocupada', agent: 'antigravity', state: 'running', tag: ASK }),
        fakeSession({ id: 'sess-agy-outro-ws', workspaceId: 'ws_2', agent: 'antigravity', state: 'idle', tag: ASK }),
        fakeSession({ id: 'sess-agy-1', agent: 'antigravity', state: 'idle', sawOutput: true, tag: ASK }),
      ]);
    const respostaAgy = {
      sessionId: 'sess-agy-1',
      agent: 'antigravity',
      state: 'done',
      text: 'Achei 2 problemas.\nO segundo é grave.',
    };

    it('--agent antigravity: reaproveita a sessão livre, roteiro de 1 passo, imprime a resposta', async () => {
      const fake = await abre({ state: comAgy(), reply: respostaAgy });
      const env = { ...fake.env, BRIDGE_SESSION: 'sess_chamador' };
      const res = await runCli(['ask', '--agent', 'antigravity', 'Revise', 'src/core.ts'], env);
      expect(res.status, `stderr: ${res.stderr}`).toBe(0);
      expect(rotas(fake)).toEqual([
        'GET /api/state',
        'POST /api/sessions/sess-agy-1/script',
        'GET /api/sessions/sess-agy-1/reply',
      ]);
      const roteiro = fake.reqs.find((r) => r.path.endsWith('/script'));
      expect(roteiro?.body).toEqual({
        version: 1,
        // `idle` aceita `done` E `idle`: um turno que o agy fecha
        // com `USER_CANCELED` cai em `idle`, e esperar `done` seria pra sempre.
        steps: [{ prompt: 'Revise src/core.ts', typingMs: 0, pauseMs: 0, waitFor: 'idle' }],
      });
      expect(res.stdout).toContain('[sess-agy-1 · antigravity]');
      // A resposta é multi-linha e continua multi-linha no terminal.
      expect(res.stdout).toContain('Achei 2 problemas.\nO segundo é grave.');
      // O passo a passo do roteiro não aparece; o `ask` só imprime a resposta.
      expect(res.stdout).not.toContain('passo 1/1');
    });

    it('--json: o objeto da rota `/reply` como veio', async () => {
      const fake = await abre({ state: comAgy(), reply: respostaAgy });
      const res = await runCli(['ask', '--agent', 'agy', 'Revise src/core.ts', '--json'], {
        ...fake.env,
        BRIDGE_SESSION: 'sess_chamador',
      });
      expect(res.status, `stderr: ${res.stderr}`).toBe(0);
      expect(JSON.parse(res.stdout)).toEqual(respostaAgy);
    });

    it('--agent claude sem Claude livre: divide o painel do chamador, cria, espera falar e só então manda', async () => {
      // O único Claude do workspace é o próprio chamador — não conta.
      const fake = await abre({ state: fakeState([chamador]) });
      const res = await runCli(['ask', '--agent', 'claude', 'Revise o plano'], {
        ...fake.env,
        BRIDGE_SESSION: 'sess_chamador',
      });
      expect(res.status, `stderr: ${res.stderr}`).toBe(0);
      expect(rotasSemSondagem(fake)).toEqual([
        'GET /api/state',
        'POST /api/panes/pane_1/split',
        'POST /api/sessions',
        'GET /api/sessions/sess_novo/scrollback',
        'POST /api/sessions/sess_novo/script',
        'GET /api/sessions/sess_novo/reply',
      ]);
      expect(fake.reqs.find((r) => r.path.endsWith('/split'))?.body).toEqual({ dir: 'v' });
      // A marca é o que deixa o PRÓXIMO `ask` achar este painel.
      expect(fake.reqs.find((r) => r.path === '/api/sessions')?.body).toEqual({
        paneId: 'pane_2',
        kind: 'agent',
        agent: 'claude',
        tag: 'bridge-ask',
      });
      // A TUI recém-nascida engole o que chega antes de ela estar de pé: o
      // roteiro só sai depois do `sawOutput` + a folga de 500 ms.
      const roteiro = fake.reqs.find((r) => r.path.endsWith('/script'))!;
      expect(fake.sawOutputAt).toBeDefined();
      expect(roteiro.at - fake.sawOutputAt!).toBeGreaterThanOrEqual(450);
      // E a tela tem que ficar quieta (`ASK_QUIET_MS`, 1,5 s) antes de digitar.
      const primeiraSondagem = fake.reqs.find((r) => r.path.endsWith('/scrollback'))!;
      expect(roteiro.at - primeiraSondagem.at).toBeGreaterThanOrEqual(1400);
      expect(res.stdout).toContain('[sess_novo · claude]');
      expect(res.stdout).toContain('tudo certo');
    });

    it('--new --split h com lançamento enfileirado: launch-now e espera o painel ganhar a sessão', async () => {
      const fake = await abre({ state: comAgy(), queued: true, reply: { ...respostaAgy, sessionId: 'sess_novo' } });
      const res = await runCli(['ask', '--agent', 'agy', '--new', '--split', 'h', 'Revise'], {
        ...fake.env,
        BRIDGE_SESSION: 'sess_chamador',
      });
      expect(res.status, `stderr: ${res.stderr}`).toBe(0);
      expect(rotasSemSondagem(fake)).toEqual([
        'GET /api/state',
        'POST /api/panes/pane_1/split',
        'POST /api/sessions',
        'POST /api/launcher/launch-now',
        'GET /api/sessions/sess_novo/scrollback',
        'POST /api/sessions/sess_novo/script',
        'GET /api/sessions/sess_novo/reply',
      ]);
      expect(fake.reqs.find((r) => r.path.endsWith('/split'))?.body).toEqual({ dir: 'h' });
      expect(fake.reqs.find((r) => r.path === '/api/sessions')?.body).toMatchObject({ agent: 'antigravity' });
      expect(fake.reqs.find((r) => r.path.endsWith('/launch-now'))?.body).toEqual({ id: 'launch_1' });
    });

    it('<sessionId> como alvo: usa a sessão como está, sem olhar o estado', async () => {
      const fake = await abre();
      const res = await runCli(['ask', 'sess_0123456789ab', 'olha', 'isto'], fake.env);
      expect(res.status, `stderr: ${res.stderr}`).toBe(0);
      expect(rotas(fake)).toEqual([
        'POST /api/sessions/sess_0123456789ab/script',
        'GET /api/sessions/sess_0123456789ab/reply',
      ]);
      const roteiro = fake.reqs.find((r) => r.path.endsWith('/script'));
      expect(roteiro?.body).toMatchObject({ steps: [{ prompt: 'olha isto' }] });
    });

    it('--session <id>; quebra de linha no prompt vira espaço', async () => {
      const fake = await abre();
      const res = await runCli(['ask', '--session', 'sess-qualquer', 'linha um\nlinha dois'], fake.env);
      expect(res.status, `stderr: ${res.stderr}`).toBe(0);
      const roteiro = fake.reqs.find((r) => r.path === '/api/sessions/sess-qualquer/script');
      expect(roteiro?.body).toMatchObject({ steps: [{ prompt: 'linha um linha dois' }] });
    });

    it('resposta com sequência de escape sai limpa no terminal, com a forma intacta', async () => {
      const fake = await abre({
        reply: {
          sessionId: 'sess-qualquer',
          agent: 'claude',
          state: 'done',
          text: 'ok\x1b]0;titulo com espaço\x07 \x1b[31mvermelho\x1b[0m\n+    x\na  |  b\n    recuado',
        },
      });
      const res = await runCli(['ask', '--session', 'sess-qualquer', 'oi'], fake.env);
      expect(res.status, `stderr: ${res.stderr}`).toBe(0);
      expect(res.stdout).not.toContain('\x1b');
      expect(res.stdout).not.toContain('\x07');
      // Diff, tabela e recuo do outro agente chegam com a forma.
      expect(res.stdout).toContain('ok vermelho\n+    x\na  |  b\n    recuado');
    });

    it('sem texto na resposta: diz que o agente não respondeu', async () => {
      const fake = await abre({ reply: { sessionId: 'sess-qualquer', agent: 'claude', state: 'done', text: null } });
      const res = await runCli(['ask', '--session', 'sess-qualquer', 'oi'], fake.env);
      expect(res.status, `stderr: ${res.stderr}`).toBe(0);
      expect(res.stdout).toContain('o agente terminou sem texto de resposta (sessão sess-qualquer)');
    });

    it('roteiro abortado: exit 1 com o erro do roteiro, sem pedir a resposta', async () => {
      const fake = await abre({ aborted: 'cancelled' });
      const res = await runCli(['ask', '--session', 'sess-qualquer', 'oi'], fake.env);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('roteiro abortado (cancelled)');
      expect(rotas(fake)).not.toContain('GET /api/sessions/sess-qualquer/reply');
    });

    it('sem prompt: exit 1 sem chamar o core', async () => {
      const fake = await abre();
      const res = await runCli(['ask', '--agent', 'claude'], fake.env);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('bridge ask precisa de um prompt');
      expect(rotas(fake)).toEqual([]);
    });

    it('sem alvo e sem --agent: exit 1 com o uso (sem --timeout, que não existe)', async () => {
      const fake = await abre();
      const res = await runCli(['ask', 'revise isto'], fake.env);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('uso: bridge ask');
      expect(res.stderr).not.toContain('--timeout');
    });

    it('--agent sem valor: exit 1 com o uso, não "agente inválido"', async () => {
      const fake = await abre();
      const res = await runCli(['ask', 'oi', '--agent'], fake.env);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('uso: bridge ask');
      expect(res.stderr).not.toContain('agente inválido');
      expect(rotas(fake)).toEqual([]);
    });

    it('sem BRIDGE_SESSION: primeiro workspace, primeiro painel dele; a caixa do --agent não importa', async () => {
      const fake = await abre({ state: fakeState([]) });
      const res = await runCli(['ask', '--agent', 'Claude', 'oi'], fake.env);
      expect(res.status, `stderr: ${res.stderr}`).toBe(0);
      expect(rotas(fake).slice(0, 3)).toEqual(['GET /api/state', 'POST /api/panes/pane_0/split', 'POST /api/sessions']);
      expect(fake.reqs.find((r) => r.path === '/api/sessions')?.body).toMatchObject({ agent: 'claude' });
    });

    it('--workspace escolhe onde procurar a sessão livre', async () => {
      const fake = await abre({ state: comAgy() });
      const res = await runCli(['ask', '--agent', 'AGY', '--workspace', 'outro', 'oi'], {
        ...fake.env,
        BRIDGE_SESSION: 'sess_chamador',
      });
      expect(res.status, `stderr: ${res.stderr}`).toBe(0);
      expect(rotas(fake)).toEqual([
        'GET /api/state',
        'POST /api/sessions/sess-agy-outro-ws/script',
        'GET /api/sessions/sess-agy-outro-ws/reply',
      ]);
    });

    it('sessão marcada em done também está livre e é reaproveitada', async () => {
      const fake = await abre({
        state: fakeState([
          chamador,
          fakeSession({ id: 'sess-claude-done', agent: 'claude', state: 'done', sawOutput: true, tag: ASK }),
        ]),
      });
      const res = await runCli(['ask', '--agent', 'claude', 'oi'], { ...fake.env, BRIDGE_SESSION: 'sess_chamador' });
      expect(res.status, `stderr: ${res.stderr}`).toBe(0);
      expect(rotas(fake)).toContain('POST /api/sessions/sess-claude-done/script');
      expect(rotas(fake).some((r) => r.endsWith('/split'))).toBe(false);
    });

    it('agente em done SEM a marca (a conversa do dono) não é reaproveitado → split', async () => {
      const fake = await abre({
        state: fakeState([chamador, fakeSession({ id: 'sess-claude-dono', agent: 'claude', state: 'done', sawOutput: true })]),
      });
      const res = await runCli(['ask', '--agent', 'claude', 'oi'], { ...fake.env, BRIDGE_SESSION: 'sess_chamador' });
      expect(res.status, `stderr: ${res.stderr}`).toBe(0);
      expect(rotas(fake)).not.toContain('POST /api/sessions/sess-claude-dono/script');
      expect(rotas(fake)).toContain('POST /api/panes/pane_1/split');
    });

    it('hospedeira em done com o agente alvo nunca é reaproveitada (nem marcada) → split', async () => {
      const fake = await abre({
        state: fakeState([
          chamador,
          fakeSession({
            id: 'sess-shell-agy',
            kind: 'shell',
            hosted: { agent: 'antigravity' } as Session['hosted'],
            state: 'done',
            tag: ASK,
          }),
        ]),
      });
      const res = await runCli(['ask', '--agent', 'agy', 'oi'], { ...fake.env, BRIDGE_SESSION: 'sess_chamador' });
      expect(res.status, `stderr: ${res.stderr}`).toBe(0);
      expect(rotas(fake)).not.toContain('POST /api/sessions/sess-shell-agy/script');
      expect(rotas(fake)).toContain('POST /api/panes/pane_1/split');
    });

    it('sessão nova que morre antes de falar (session.exited): a espera acaba com erro, sem roteiro nem resposta', async () => {
      const fake = await abre({ state: fakeState([chamador]), exitBeforeOutput: true });
      const res = await runCli(['ask', '--agent', 'claude', 'oi'], { ...fake.env, BRIDGE_SESSION: 'sess_chamador' }, 10000);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('roteiro abortado (exited)');
      expect(rotas(fake)).not.toContain('POST /api/sessions/sess_novo/script');
      expect(rotas(fake)).not.toContain('GET /api/sessions/sess_novo/reply');
    });

    it('turno que acaba em idle (USER_CANCELED do agy) termina o ask com o texto', async () => {
      const fake = await abre({ targetStates: ['running', 'idle'] });
      const res = await runCli(['ask', '--session', 'sess-qualquer', 'oi'], fake.env);
      expect(res.status, `stderr: ${res.stderr}`).toBe(0);
      expect(res.stdout).toContain('tudo certo');
    });

    it('sessão alvo vai a stuck → erro, roteiro cancelado, sem pedir a resposta', async () => {
      const fake = await abre({ targetStates: ['running', 'stuck'] });
      const res = await runCli(['ask', '--session', 'sess-qualquer', 'oi'], fake.env, 10000);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('roteiro abortado (stuck)');
      expect(rotas(fake)).toContain('DELETE /api/sessions/sess-qualquer/script');
      expect(rotas(fake)).not.toContain('GET /api/sessions/sess-qualquer/reply');
    });

    it('prompt que começa com `!` ganha um espaço (no Claude Code é modo bash)', async () => {
      const fake = await abre();
      const res = await runCli(['ask', '--session', 'sess-qualquer', '!rm', '-rf', 'x'], fake.env);
      expect(res.status, `stderr: ${res.stderr}`).toBe(0);
      const roteiro = fake.reqs.find((r) => r.path === '/api/sessions/sess-qualquer/script');
      expect(roteiro?.body).toMatchObject({ steps: [{ prompt: ' !rm -rf x' }] });
    });

    it('--agent fora da lista: exit 1 dizendo qual', async () => {
      const fake = await abre();
      const res = await runCli(['ask', '--agent', 'xyz', 'oi'], fake.env);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('agente inválido: xyz');
      expect(rotas(fake)).toEqual([]);
    });
  });
});

/**
 * BR-12/BR-03 (fix round 3): o corte do texto de notificação é do CLIENTE — o
 * core mantém o 400 na API crua, mas quem digitou `bridge notify "$(cat log)"`
 * merece a notificação truncada, não um erro.
 */
describe('truncateNotifyText', () => {
  it('texto dentro do teto passa intacto', () => {
    expect(truncateNotifyText('oi')).toBe('oi');
    expect(truncateNotifyText('x'.repeat(NOTIFY_TEXT_MAX))).toHaveLength(NOTIFY_TEXT_MAX);
  });

  it('acima do teto corta e marca com reticências', () => {
    const cortado = truncateNotifyText('x'.repeat(NOTIFY_TEXT_MAX + 500));
    expect(cortado).toHaveLength(NOTIFY_TEXT_MAX);
    expect(cortado.endsWith('…')).toBe(true);
  });

  /**
   * O corte é por UNIDADE DE CÓDIGO: caindo no meio de um par substituto
   * (emoji, ideograma fora do BMP), o high surrogate solto vira U+FFFD na
   * tela. Ele tem que sair junto.
   */
  it('não deixa metade de um par substituto na ponta', () => {
    // 🙂 = 2 unidades. Com o teto ímpar em relação ao texto, o corte cai no meio.
    const texto = `${'a'.repeat(NOTIFY_TEXT_MAX - 2)}🙂🙂`;
    const cortado = truncateNotifyText(texto);

    const semReticencias = cortado.slice(0, -1);
    // Nenhuma unidade solta: a string inteira sobrevive a um round-trip.
    expect([...semReticencias].every((ch) => ch.codePointAt(0) !== 0xfffd)).toBe(true);
    const ultima = semReticencias.charCodeAt(semReticencias.length - 1);
    expect(ultima >= 0xd800 && ultima <= 0xdbff).toBe(false);
  });

  it('par substituto INTEIRO na ponta é preservado', () => {
    const texto = `${'a'.repeat(NOTIFY_TEXT_MAX - 3)}🙂🙂`;
    const cortado = truncateNotifyText(texto);
    expect(cortado.endsWith('🙂…')).toBe(true);
  });
});
