import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { openDb } from '../src/db.js';
import { tmpDir } from './tmp.js';

// Esquema da 0.18.2 pública (commit c83aea9, o último antes do porte da
// 0.22.2): os CREATE TABLE do `db.ts` daquele commit, gravados em fixture para
// o teste não depender do git nem do histórico.
const SCHEMA_0182 = readFileSync(join(__dirname, 'fixtures', 'db-0182-schema.sql'), 'utf8');

describe('perfil criado pela 0.18.2 pública', () => {
  it('abre no código novo, ganha as colunas de usage_limits e mantém os dados', () => {
    const file = join(tmpDir('bridge-0182-'), 'bridge.db');
    const raw = new Database(file);
    raw.exec(SCHEMA_0182);
    expect(raw.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'").get()).toEqual({ n: 10 });
    // Esquema da 0.18.2 pública: "window", used_pct, resets_at, seen_at (sem group_label, ord).
    raw.prepare(`INSERT INTO usage_limits ("window", used_pct, resets_at, seen_at) VALUES ('seven_day', 10, 0, 0)`).run();
    raw.prepare(`INSERT INTO workspaces (id, name, cwd, created_at) VALUES ('ws_1', 'proj', 'C:\\x', 1)`).run();
    raw.prepare(`INSERT INTO tabs (id, workspace_id, title, kind, ord) VALUES ('tab_1', 'ws_1', 'Terminal', 'terminal', 0)`).run();
    raw.prepare(`INSERT INTO layouts (tab_id, node_json) VALUES ('tab_1', '{"type":"leaf","paneId":"pane_1"}')`).run();
    raw
      .prepare(`INSERT INTO notifications (id, session_id, workspace_id, kind, text, at) VALUES ('n_1', 's_1', 'ws_1', 'done', 'ok', 1)`)
      .run();
    raw
      .prepare(`INSERT INTO usage_daily (day, model, project, source, input, output, messages) VALUES ('2026-09-20', 'm', 'p', 'main', 5, 7, 1)`)
      .run();
    raw.close();

    const db = openDb(file); // o código novo aplica os ALTER guardados
    expect(db.workspaces.get('ws_1')?.cwd).toBe('C:\\x');
    expect(db.tabs.listByWorkspace('ws_1').map((t) => t.id)).toEqual(['tab_1']);
    expect(db.layouts.get('tab_1')).toEqual({ type: 'leaf', paneId: 'pane_1' });
    db.close();

    const check = new Database(file, { readonly: true }); // segunda conexão só para olhar
    const cols = (check.prepare("PRAGMA table_info('usage_limits')").all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain('group_label');
    expect(cols).toContain('ord');
    expect(check.prepare('SELECT COUNT(*) AS n FROM usage_limits').get()).toEqual({ n: 1 });
    expect(check.prepare('SELECT COUNT(*) AS n FROM notifications').get()).toEqual({ n: 1 });
    expect(check.prepare('SELECT input, output FROM usage_daily').get()).toEqual({ input: 5, output: 7 });
    check.close();
  });
});
