CREATE TABLE IF NOT EXISTS usage_files (
      path TEXT PRIMARY KEY,
      size INTEGER NOT NULL,
      mtime REAL NOT NULL,
      -- Aspas obrigatorias: OFFSET e palavra reservada do SQLite.
      "offset" INTEGER NOT NULL,
      last_id TEXT,
      head_hash TEXT,
      -- BU-01/R1: linhas maiores que o teto, puladas pra o offset nunca travar.
      skipped_lines INTEGER NOT NULL DEFAULT 0
    );
CREATE TABLE IF NOT EXISTS usage_daily (
      day TEXT NOT NULL,
      model TEXT NOT NULL,
      project TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'main',
      input INTEGER NOT NULL DEFAULT 0,
      output INTEGER NOT NULL DEFAULT 0,
      cache_write INTEGER NOT NULL DEFAULT 0,
      -- Escrita de cache de 1 h: coluna propria porque o preco dela e outro
      -- (2x input, contra 1,25x da de 5 min). Ver UsageDailyRow.
      cache_write_1h INTEGER NOT NULL DEFAULT 0,
      cache_read INTEGER NOT NULL DEFAULT 0,
      cost REAL,
      messages INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, model, project, source)
    );
CREATE TABLE IF NOT EXISTS usage_limits (
      -- Aspas pelo mesmo motivo da coluna offset: WINDOW e reservada.
      "window" TEXT PRIMARY KEY,
      used_pct REAL NOT NULL,
      resets_at INTEGER,
      seen_at INTEGER NOT NULL
    );
CREATE TABLE IF NOT EXISTS repos (
      id TEXT PRIMARY KEY,
      path TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      trust_filters INTEGER DEFAULT 0
    );
CREATE TABLE IF NOT EXISTS workspaces (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      cwd TEXT NOT NULL,
      repo_id TEXT,
      branch TEXT,
      worktree_json TEXT,
      environment_json TEXT,
      cross_access INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL
    );
CREATE TABLE IF NOT EXISTS tabs (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      title TEXT NOT NULL,
      kind TEXT NOT NULL,
      ord INTEGER NOT NULL
    );
CREATE TABLE IF NOT EXISTS panes (
      id TEXT PRIMARY KEY,
      tab_id TEXT NOT NULL,
      cwd TEXT NOT NULL,
      last_kind TEXT,
      last_agent TEXT,
      last_agent_session_id TEXT,
      last_ended_by TEXT
    );
CREATE TABLE IF NOT EXISTS layouts (
      tab_id TEXT PRIMARY KEY,
      node_json TEXT NOT NULL
    );
CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      at INTEGER NOT NULL,
      read_at INTEGER
    );
CREATE TABLE IF NOT EXISTS quota (
      session_id TEXT PRIMARY KEY,
      json TEXT NOT NULL,
      at INTEGER NOT NULL
    );
