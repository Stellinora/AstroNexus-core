-- Executor task queue: tasks, single-live-lease ownership, raw events, and the rolling log.
-- Mirrors src/domain/executor/sqlite-store.ts.
CREATE TABLE IF NOT EXISTS task (
  task_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  project_id TEXT,
  objective TEXT NOT NULL,
  requires_json TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  dedupe_key TEXT,
  origin TEXT NOT NULL DEFAULT 'agent',
  deadline_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  ended_at INTEGER,
  outcome_json TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS task_dedupe
  ON task(agent_id, dedupe_key)
  WHERE dedupe_key IS NOT NULL AND state IN ('pending', 'running');

CREATE INDEX IF NOT EXISTS task_claimable
  ON task(agent_id, state, created_at);

CREATE TABLE IF NOT EXISTS task_lease (
  lease_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  acquired_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  released_at INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS task_lease_live
  ON task_lease(task_id) WHERE released_at IS NULL;

CREATE TABLE IF NOT EXISTS task_event (
  task_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  lease_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (task_id, seq)
);

CREATE TABLE IF NOT EXISTS task_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  lease_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS task_log_task ON task_log(task_id, id);
