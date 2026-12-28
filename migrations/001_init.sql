-- flowlock initial schema. Mirrors src/lib/store/migrations.ts (a test keeps
-- them in sync). Every statement is idempotent; the revisions table is
-- append-only and protected by RAISE(ABORT) triggers.

CREATE TABLE IF NOT EXISTS workflows (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL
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

CREATE UNIQUE INDEX IF NOT EXISTS idx_revisions_workflow_rev
ON revisions(workflow_id, rev);

CREATE INDEX IF NOT EXISTS idx_runs_workflow
ON runs(workflow_id, started_at);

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
