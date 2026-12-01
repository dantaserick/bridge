/**
 * 0.22.0 — tokens do Antigravity: o leitor do `transcript_full.jsonl` do
 * `agy`, o projeto (`conversation_summaries.db` → `history.jsonl`), o modelo
 * (`<USER_SETTINGS_CHANGE>`, medição M1), a linha de contexto da sessão e o
 * título da conversa.
 *
 * Tudo mora numa pasta temporária: nenhum teste abre o `~/.gemini` real nem
 * roda o `agy`. As linhas copiam a FORMA medida em 22/10, com texto inventado.
 */
import Database from 'better-sqlite3';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AGY_DEFAULT_MODEL,
  agyConversationProjects,
  agyConversationTitle,
  agyModelChange,
  agyPrefixState,
  agyProjects,
  lastAgyContext,
  listAgyTranscripts,
  parseAgyUsageLine,
} from '../src/usage/agyTranscripts.js';
import { createCore, type Core } from '../src/core.js';
import { NO_PROJECT_BUCKET, bucketLabel } from '../src/usage/aggregate.js';
import { tmpDir } from './tmp.js';

const AUTH = { authorization: 'Bearer T' };
const SP = 'America/Sao_Paulo';
const CONV = 'aaaaaaaa-1111-2222-3333-444444444444';
const SUB = 'bbbbbbbb-1111-2222-3333-444444444444';

function step(type: string, step: number, fields: Record<string, unknown> = {}): string {
  return JSON.stringify({
    step_index: step,
    source: type === 'USER_INPUT' ? 'USER_EXPLICIT' : 'MODEL',
    type,
    status: 'DONE',
    created_at: '2026-10-22T15:00:00Z',
    ...fields,
  });
}

/** `USER_INPUT` com o bloco de troca de modelo que o `agy` grava no step 0 (M1). */
function userWithModel(stepIdx: number, from: string, to: string): string {
  return step('USER_INPUT', stepIdx, {
    content:
      `<USER_SETTINGS_CHANGE>\nThe user changed setting \`Model Selection\` from ${from} to ${to}\n</USER_SETTINGS_CHANGE>\n` +
      '<USER_REQUEST>\noi\n</USER_REQUEST>',
  });
}

function planner(stepIdx: number, tokens: Record<string, unknown>, at = '2026-10-22T15:00:00Z'): string {
  return step('PLANNER_RESPONSE', stepIdx, { content: 'ok', thinking: 'segredo', tool_calls: [], created_at: at, ...tokens });
}

function writeTranscript(home: string, id: string, lines: string[]): string {
  const dir = join(home, 'brain', id, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'transcript_full.jsonl');
  writeFileSync(path, `${lines.join('\n')}\n`, 'utf8');
  return path;
}

/** O `conversation_summaries.db` no formato medido (tabela e colunas reais). */
function writeSummaries(
  home: string,
  rows: Array<{ id: string; title?: string; uris?: string; parent?: string }>,
): void {
  const db = new Database(join(home, 'conversation_summaries.db'));
  db.exec(
    'CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, parent_conversation_id TEXT)',
  );
  const insert = db.prepare(
    'INSERT OR REPLACE INTO conversation_summaries (conversation_id, title, workspace_uris, parent_conversation_id) VALUES (?, ?, ?, ?)',
  );
  for (const r of rows) insert.run(r.id, r.title ?? '', r.uris ?? '[]', r.parent ?? '');
  db.close();
}

describe('parseAgyUsageLine', () => {
  const ctx = { conversationId: CONV, project: 'C:\\proj', model: 'Gemini 4 Argon (Medium)' };

  it('USER_INPUT, PLANNER_RESPONSE com tokens e PLANNER_RESPONSE sem tokens → 1 entrada', () => {
    const lines = [
      step('USER_INPUT', 0, { content: '<USER_REQUEST>\noi\n</USER_REQUEST>' }),
      planner(1, { input_tokens: 1200, output_tokens: 80, cache_read_tokens: 300 }),
      planner(2, {}),
    ];
    const entries = lines.map((l, i) => parseAgyUsageLine(l, i, ctx)).filter((e) => e !== undefined);
    expect(entries).toEqual([
      {
        key: `${CONV}:1`,
        timestamp: '2026-10-22T15:00:00Z',
        model: 'Gemini 4 Argon (Medium)',
        project: 'C:\\proj',
        input: 1200,
        output: 80,
        cacheWrite: 0,
        cacheWrite1h: 0,
        cacheRead: 300,
      },
    ]);
  });

  it('um só contador numérico basta; os outros viram 0', () => {
    expect(parseAgyUsageLine(planner(4, { output_tokens: 7 }), 4, ctx)).toMatchObject({ input: 0, output: 7, cacheRead: 0 });
  });

  it('JSON quebrado e linha sem created_at não contam', () => {
    expect(parseAgyUsageLine('{"type":"PLANNER_RESPONSE",', 0, ctx)).toBeUndefined();
    expect(parseAgyUsageLine(planner(1, { input_tokens: 1, created_at: undefined }), 1, ctx)).toBeUndefined();
  });
});

describe('agyModelChange (M1)', () => {
  it('o último "Model Selection" do bloco é o modelo; sem bloco, nada', () => {
    expect(agyModelChange(userWithModel(0, 'None', 'Gemini 4 Argon (Medium)'))).toBe('Gemini 4 Argon (Medium)');
    expect(agyModelChange(step('USER_INPUT', 0, { content: '<USER_REQUEST>\noi\n</USER_REQUEST>' }))).toBeUndefined();
  });

  it('sanitiza: escape no nome do modelo não chega na tela', () => {
    const out = agyModelChange(userWithModel(0, 'None', 'Gem\u001b]0;x\u0007ini'));
    expect(out).toBeDefined();
    expect(out).not.toMatch(/[\u0000-\u001f\u007f]/);
  });
});

describe('agyPrefixState (core reiniciado com offset gravado)', () => {
  it('conta as linhas do prefixo e acha o último modelo dele', async () => {
    const home = tmpDir('bridge-agy-prefix-');
    const lines = [userWithModel(0, 'None', 'Gemini 4 Argon (Medium)'), planner(1, { input_tokens: 1 })];
    const path = writeTranscript(home, CONV, [...lines, planner(2, { input_tokens: 2 })]);
    const upTo = Buffer.byteLength(`${lines.join('\n')}\n`, 'utf8');
    expect(await agyPrefixState(path, upTo)).toEqual({ model: 'Gemini 4 Argon (Medium)', lines: 2 });
    expect(await agyPrefixState(path, 0)).toEqual({ model: AGY_DEFAULT_MODEL, lines: 0 });
  });
});

describe('listAgyTranscripts', () => {
  it('<home>/brain/*/.system_generated/logs/transcript_full.jsonl; pasta sem o arquivo fica de fora', async () => {
    const home = tmpDir('bridge-agy-list-');
    const a = writeTranscript(home, CONV, [planner(0, { input_tokens: 1 })]);
    mkdirSync(join(home, 'brain', SUB, '.system_generated', 'logs'), { recursive: true });
    expect(await listAgyTranscripts(home)).toEqual([a]);
  });

  it('home sem brain → lista vazia', async () => {
    expect(await listAgyTranscripts(join(tmpDir('bridge-agy-list-'), 'nada'))).toEqual([]);
  });
});

describe('projeto da conversa', () => {
  it('history.jsonl com linha quebrada: a conversa válida resolve, a outra não aparece', () => {
    const home = tmpDir('bridge-agy-proj-');
    writeFileSync(
      join(home, 'history.jsonl'),
      `{"conversationId":"${CONV}","workspace":"C:\\\\proj\\\\a"}\n{quebrada\n{"conversationId":42}\n`,
      'utf8',
    );
    const map = agyProjects(home);
    expect(map.get(CONV)).toBe('C:\\proj\\a');
    expect(map.has(SUB)).toBe(false);
  });

  it('conversation_summaries.db vence o history; %3A decodificado; subagente herda do pai', () => {
    const home = tmpDir('bridge-agy-proj-');
    writeFileSync(join(home, 'history.jsonl'), `{"conversationId":"${CONV}","workspace":"C:\\\\velho"}\n`, 'utf8');
    writeSummaries(home, [
      { id: CONV, uris: '["file:///c%3A/Users/x/My%20Proj","file:///D:/outro"]' },
      { id: SUB, uris: '[]', parent: CONV },
    ]);
    const map = agyConversationProjects(home);
    expect(map.get(CONV)).toBe('c:\\Users\\x\\My Proj');
    expect(map.get(SUB)).toBe('c:\\Users\\x\\My Proj');
  });

  it('sem .db: só o history.jsonl, sem erro', () => {
    const home = tmpDir('bridge-agy-proj-');
    writeFileSync(join(home, 'history.jsonl'), `{"conversationId":"${CONV}","workspace":"C:\\\\proj"}\n`, 'utf8');
    expect(agyConversationProjects(home).get(CONV)).toBe('C:\\proj');
  });
});

describe('lastAgyContext', () => {
  it('último PLANNER_RESPONSE com tokens: input + cache_read, carimbo e modelo do bloco anterior', () => {
    const home = tmpDir('bridge-agy-ctx-');
    const path = writeTranscript(home, CONV, [
      userWithModel(0, 'None', 'Gemini 4 Argon (Medium)'),
      planner(1, { input_tokens: 100, cache_read_tokens: 10, output_tokens: 5 }),
      planner(2, { input_tokens: 2000, cache_read_tokens: 500, output_tokens: 40 }, '2026-10-22T15:05:00Z'),
      planner(3, {}),
    ]);
    expect(lastAgyContext(path)).toEqual({
      contextTokens: 2500,
      at: Date.parse('2026-10-22T15:05:00Z'),
      model: 'Gemini 4 Argon (Medium)',
    });
  });

  it('arquivo que não existe, ou caminho que não é .jsonl → undefined', () => {
    const home = tmpDir('bridge-agy-ctx-');
    expect(lastAgyContext(join(home, 'nada.jsonl'))).toBeUndefined();
    expect(lastAgyContext(join(home, 'x.txt'))).toBeUndefined();
  });
});

describe('agyConversationTitle', () => {
  it('lê o title da conversa; título vazio e conversa ausente → undefined', () => {
    const home = tmpDir('bridge-agy-title-');
    writeSummaries(home, [
      { id: CONV, title: 'Bridge Interface Test' },
      { id: SUB, title: '' },
    ]);
    expect(agyConversationTitle(home, CONV)).toBe('Bridge Interface Test');
    expect(agyConversationTitle(home, SUB)).toBeUndefined();
    expect(agyConversationTitle(home, 'outra')).toBeUndefined();
  });

  it('o título que muda no .db é relido', () => {
    const home = tmpDir('bridge-agy-title-');
    writeSummaries(home, [{ id: CONV, title: 'Primeiro' }]);
    expect(agyConversationTitle(home, CONV)).toBe('Primeiro');
    writeSummaries(home, [{ id: CONV, title: 'Segundo assunto, mais longo' }]);
    expect(agyConversationTitle(home, CONV)).toBe('Segundo assunto, mais longo');
  });

  it('sem .db → undefined, sem erro', () => {
    expect(agyConversationTitle(tmpDir('bridge-agy-title-'), CONV)).toBeUndefined();
  });
});

describe('varredura do agy no monitor de uso', () => {
  const saved = process.env.BRIDGE_ANTIGRAVITY_HOME;
  let core: Core | undefined;
  afterEach(async () => {
    await core?.stop();
    core = undefined;
    if (saved === undefined) delete process.env.BRIDGE_ANTIGRAVITY_HOME;
    else process.env.BRIDGE_ANTIGRAVITY_HOME = saved;
  });

  async function coreCom(agyHome: string, claudeHome = tmpDir('bridge-agy-claude-')): Promise<Core> {
    process.env.BRIDGE_ANTIGRAVITY_HOME = agyHome;
    const created = createCore({ profileDir: tmpDir('bridge-agy-prof-'), dbPath: ':memory:', port: 0, token: 'T', claudeHome });
    await created.deps.usagePoller?.initialScan;
    return created;
  }

  const NOW = Date.parse('2026-10-22T18:00:00Z');

  it('conversa de 1 turno: projeto pelo .db, modelo pelo bloco, e o append soma só a linha nova', async () => {
    const home = tmpDir('bridge-agy-scan-');
    writeSummaries(home, [{ id: CONV, title: 'T', uris: '["file:///C:/Users/x/AppData/Local/Temp"]' }]);
    const path = writeTranscript(home, CONV, [
      userWithModel(0, 'None', 'Gemini 4 Argon (Medium)'),
      planner(1, { input_tokens: 1000, output_tokens: 50, cache_read_tokens: 200 }),
    ]);
    core = await coreCom(home);

    const antes = core.deps.usage.report('day', { tz: SP, now: NOW, agent: 'antigravity' });
    expect(antes.totals.tokens).toBe(1250);
    expect(antes.byModel.map((m) => m.model)).toEqual(['Gemini 4 Argon (Medium)']);
    expect(antes.byProject.map((p) => p.project)).toEqual(['C:\\Users\\x\\AppData\\Local\\Temp']);

    appendFileSync(path, `${planner(2, { input_tokens: 10, output_tokens: 1 })}\n`, 'utf8');
    await core.deps.usagePoller!.refresh();
    const depois = core.deps.usage.report('day', { tz: SP, now: NOW, agent: 'antigravity' });
    expect(depois.totals.tokens).toBe(1261);
    // O modelo do step 0 vale também pra linha lida na passada seguinte.
    expect(depois.byModel.map((m) => m.model)).toEqual(['Gemini 4 Argon (Medium)']);

    await core.deps.usage.rescan();
    expect(core.deps.usage.report('day', { tz: SP, now: NOW, agent: 'antigravity' }).totals.tokens).toBe(1261);
  });

  it('sem bloco de modelo: "antigravity"; conversa sem projeto conhecido cai no balde sem projeto', async () => {
    const home = tmpDir('bridge-agy-scan-');
    writeTranscript(home, SUB, [planner(0, { input_tokens: 5 })]);
    core = await coreCom(home);
    const r = core.deps.usage.report('day', { tz: SP, now: NOW, agent: 'antigravity' });
    expect(r.byModel.map((m) => m.model)).toEqual([AGY_DEFAULT_MODEL]);
    expect(r.byProject.map((p) => p.project)).toEqual([bucketLabel(NO_PROJECT_BUCKET, core.language())]);
    expect(r.totals.cost).toBeNull();
    expect(r.pricingWarnings).toEqual([]);
  });

  it('os tokens do agy ficam fora do relatório do Claude, e os do Claude fora do do agy', async () => {
    const home = tmpDir('bridge-agy-scan-');
    writeTranscript(home, CONV, [planner(0, { input_tokens: 7 })]);
    const claudeHome = tmpDir('bridge-agy-claude-');
    const dir = join(claudeHome, 'projects', 'p');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 's.jsonl'),
      `${JSON.stringify({
        type: 'assistant',
        requestId: 'r1',
        timestamp: '2026-10-22T15:00:00Z',
        cwd: 'C:\\c',
        message: { id: 'm1', model: 'claude-sonnet-4-5', usage: { input_tokens: 100, output_tokens: 0 } },
      })}\n`,
      'utf8',
    );
    core = await coreCom(home, claudeHome);
    const claude = core.deps.usage.report('day', { tz: SP, now: NOW });
    const agy = core.deps.usage.report('day', { tz: SP, now: NOW, agent: 'antigravity' });
    expect(claude.totals.tokens).toBe(100);
    expect(claude.agent).toBe('claude');
    expect(claude.scannedFiles).toBe(1);
    expect(agy.totals.tokens).toBe(7);
    expect(agy.agent).toBe('antigravity');
    expect(agy.agentHome).toBe(home);
    expect(agy.scannedFiles).toBe(1);
  });

  it('aba Antigravity com 0 arquivo do agy e N do Claude: scannedFiles === 0', async () => {
    const claudeHome = tmpDir('bridge-agy-claude-');
    const dir = join(claudeHome, 'projects', 'p');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'a.jsonl'), '\n', 'utf8');
    writeFileSync(join(dir, 'b.jsonl'), '\n', 'utf8');
    core = await coreCom(join(tmpDir('bridge-agy-scan-'), 'vazio'), claudeHome);
    expect(core.deps.usage.report('day', { tz: SP, now: NOW, agent: 'antigravity' }).scannedFiles).toBe(0);
    expect(core.deps.usage.report('day', { tz: SP, now: NOW }).scannedFiles).toBe(2);
  });

  it('a linha antigravity volta do banco como antigravity', async () => {
    const home = tmpDir('bridge-agy-scan-');
    writeTranscript(home, CONV, [planner(0, { input_tokens: 3 })]);
    core = await coreCom(home);
    const rows = core.deps.db.usage.daily('2026-10-01', '2026-10-31');
    expect(rows.map((r) => r.source)).toEqual(['antigravity']);
  });

  it('GET /api/usage?agent=antigravity traz os tokens e cost null; agent=foo → 400 invalid-agent', async () => {
    const home = tmpDir('bridge-agy-scan-');
    writeTranscript(home, CONV, [planner(0, { input_tokens: 40, output_tokens: 2 }, new Date().toISOString())]);
    core = await coreCom(home);
    const ok = await core.app.inject({ method: 'GET', url: '/api/usage?agent=antigravity', headers: AUTH });
    expect(ok.statusCode).toBe(200);
    const body = ok.json() as { totals: { tokens: number; cost: number | null }; agent: string };
    expect(body.agent).toBe('antigravity');
    expect(body.totals.tokens).toBe(42);
    expect(body.totals.cost).toBeNull();

    const semAgente = await core.app.inject({ method: 'GET', url: '/api/usage', headers: AUTH });
    expect((semAgente.json() as { agent: string; totals: { tokens: number } }).agent).toBe('claude');
    expect((semAgente.json() as { totals: { tokens: number } }).totals.tokens).toBe(0);

    const ruim = await core.app.inject({ method: 'GET', url: '/api/usage?agent=foo', headers: AUTH });
    expect(ruim.statusCode).toBe(400);
    expect((ruim.json() as { code: string }).code).toBe('invalid-agent');
  });
});
