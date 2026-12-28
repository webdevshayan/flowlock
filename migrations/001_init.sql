-- flowlock schema. Mirrors src/lib/store/migrations.ts (a test keeps them in
-- sync). Every statement is idempotent; the revisions table is append-only
-- and protected by RAISE(ABORT) triggers. Databases created before auth
-- existed need a one-off `ALTER TABLE workflows ADD COLUMN user_id TEXT`
-- (applied automatically by TursoStore.init(); see migrations.ts).

CREATE TABLE IF NOT EXISTS workflows (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  user_id TEXT
);

CREATE TABLE IF NOT EXISTS revisions (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  definition TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  status TEXT NOT NULL,
  input TEXT NOT NULL,
  steps TEXT NOT NULL,
  error TEXT,
  started_at TEXT,
  finished_at TEXT
);

-- users/sessions back sign-in. created_at/expires_at are epoch ms.
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

-- Engine-internal scheduling state for `schedule` triggers. NOT immutable
-- revision data: rows are replaced on every deploy and rewritten on every
-- claim by POST /api/scheduler/tick.
CREATE TABLE IF NOT EXISTS schedules (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  spec TEXT NOT NULL,
  next_run_at INTEGER NOT NULL,
  last_run_at INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1
);

-- Saved canvas positions for the visual editor (workflow_id -> layout JSON).
-- UI state, NOT immutable revision data: rows are replaced on every save.
CREATE TABLE IF NOT EXISTS workflow_layouts (
  workflow_id TEXT PRIMARY KEY,
  layout TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_revisions_workflow_rev
ON revisions(workflow_id, rev);

CREATE INDEX IF NOT EXISTS idx_runs_workflow
ON runs(workflow_id, started_at);

-- One schedule row per workflow (upsert target for ON CONFLICT(workflow_id)).
CREATE UNIQUE INDEX IF NOT EXISTS idx_schedules_workflow
ON schedules(workflow_id);

CREATE INDEX IF NOT EXISTS idx_sessions_user
ON sessions(user_id, expires_at);

CREATE INDEX IF NOT EXISTS idx_workflows_user
ON workflows(user_id);

CREATE TRIGGER IF NOT EXISTS revisions_no_update
BEFORE UPDATE ON revisions
BEGIN
  SELECT RAISE(ABORT, 'revisions are append-only: UPDATE is not permitted');
END;

CREATE TRIGGER IF NOT EXISTS revisions_no_delete
BEFORE DELETE ON revisions
BEGIN
  SELECT RAISE(ABORT, 'revisions are append-only: DELETE is not permitted');
END;
