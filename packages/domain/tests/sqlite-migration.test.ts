import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { SqliteTaskStore } from "../executor/sqlite-store.ts";

const T0 = 1_000_000;

/**
 * The store owns its schema, so the migration test lives here: simulating a database file written
 * by an older image needs raw SQL, and `node:sqlite` is only allowed in this package
 * (`.dependency-cruiser.cjs`).
 */
test("a database created before the request layer migrates in place", async () => {
  const dir = mkdtempSync(join(tmpdir(), "astronexus-migrate-"));
  const path = join(dir, "memory.db");
  // The exact old shape: no kind, no payload_json, one task already in the queue.
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE task (
    task_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, project_id TEXT,
    objective TEXT NOT NULL, requires_json TEXT NOT NULL DEFAULT '[]',
    state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3,
    dedupe_key TEXT, origin TEXT NOT NULL DEFAULT 'agent', deadline_at INTEGER,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, started_at INTEGER, ended_at INTEGER,
    outcome_json TEXT)`);
  old.exec(`INSERT INTO task (task_id, agent_id, objective, state, created_at, updated_at)
            VALUES ('old-1', 'laptop', '改一下 README', 'pending', ${T0}, ${T0})`);
  old.close();

  const store = new SqliteTaskStore(path, { now: () => T0, leaseTtlMs: 60_000 });
  try {
    // The old row reads back as what it always was, not as a broken request.
    const task = await store.get("old-1");
    assert.equal(task?.kind, "delegation");
    assert.equal(task?.payload, null);

    // New rows land in the migrated table, and the old row is still claimable.
    const fresh = await store.submit({
      agentId: "laptop",
      objective: "probe /srv/acme-api",
      kind: "request",
      payload: { op: "probe", root: { device: "laptop", path: "/srv/acme-api" }, args: {} },
    });
    assert.equal(fresh.kind, "request");
    const claimed = await store.claim({ agentId: "laptop", capacity: 2, now: T0, leaseTtlMs: 60_000 });
    assert.equal(claimed.length, 2);
    assert.deepEqual(
      claimed.map((envelope) => envelope.kind).sort(),
      ["delegation", "request"],
    );
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("opening the same file twice does not re-run the migration", async () => {
  const dir = mkdtempSync(join(tmpdir(), "astronexus-migrate-"));
  const path = join(dir, "memory.db");
  try {
    const first = new SqliteTaskStore(path, { now: () => T0 });
    await first.submit({ agentId: "laptop", objective: "第一次" });
    await first.close();
    // A second open on an already-migrated file must be a no-op rather than an ALTER error.
    const second = new SqliteTaskStore(path, { now: () => T0 });
    const task = await second.submit({ agentId: "laptop", objective: "第二次" });
    assert.equal(task.kind, "delegation");
    await second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
