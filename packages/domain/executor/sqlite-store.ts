import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type {
  AgentCapability,
  AgentId,
  ClaimRequest,
  Lease,
  Task,
  TaskEnvelope,
  TaskEvent,
  TaskEventKind,
  RequestPayload,
  TaskLogEntry,
  TaskLogKind,
  TaskKind,
  TaskOrigin,
  TaskOutcome,
  TaskState,
  TaskStore,
  TaskSubmit,
} from "./contracts.ts";

const TASK_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS task (
  task_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  project_id TEXT,
  objective TEXT NOT NULL,
  requires_json TEXT NOT NULL DEFAULT '[]',
  -- Kind and payload arrived with the request/response layer (docs/27). The default keeps an
  -- older row readable as what it always was: a delegation.
  kind TEXT NOT NULL DEFAULT 'delegation',
  payload_json TEXT,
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

-- At most one active task per (agent, dedupe key); replays must return the existing task.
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

-- Exactly one live lease per task: this is what makes a report authoritative.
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
`;

/**
 * Columns added after the first deployed database. `CREATE TABLE IF NOT EXISTS` says nothing
 * about a table that already exists, so an old file would silently keep the old shape and every
 * insert would fail on the unknown column. SQLite can add a column with a default in place, so
 * the migration is a guarded ALTER rather than a table rewrite.
 */
const TASK_ADDED_COLUMNS: readonly { readonly name: string; readonly sql: string }[] = [
  { name: "kind", sql: "ALTER TABLE task ADD COLUMN kind TEXT NOT NULL DEFAULT 'delegation'" },
  { name: "payload_json", sql: "ALTER TABLE task ADD COLUMN payload_json TEXT" },
];

interface TaskRow {
  task_id: string;
  agent_id: string;
  project_id: string | null;
  objective: string;
  requires_json: string;
  kind: string;
  payload_json: string | null;
  state: string;
  attempts: number;
  max_attempts: number;
  dedupe_key: string | null;
  origin: string;
  deadline_at: number | null;
  created_at: number;
  updated_at: number;
  started_at: number | null;
  ended_at: number | null;
  outcome_json: string | null;
}

interface LeaseRow {
  lease_id: string;
  task_id: string;
  agent_id: string;
  attempt: number;
  acquired_at: number;
  expires_at: number;
  released_at: number | null;
}

interface EventRow {
  task_id: string;
  seq: number;
  lease_id: string;
  at: number;
  kind: string;
  payload_json: string;
}

interface LogRow {
  task_id: string;
  lease_id: string;
  at: number;
  kind: string;
  text: string;
}

export interface SqliteTaskStoreOptions {
  readonly now?: () => number;
  /** Default lease lifetime when a claim does not override it. */
  readonly leaseTtlMs?: number;
}

/**
 * SQLite task store: the single writer of task state.
 *
 * Transactions use `BEGIN IMMEDIATE` because every write path here races another writer —
 * the reaper, the device pull, and the ACP drain all touch the same rows.
 */
export class SqliteTaskStore implements TaskStore {
  readonly #db: DatabaseSync;
  readonly #now: () => number;
  readonly #leaseTtlMs: number;

  constructor(path: string, options: SqliteTaskStoreOptions = {}) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#db.exec("PRAGMA journal_mode = WAL;");
    this.#db.exec("PRAGMA busy_timeout = 5000;");
    this.#db.exec("PRAGMA foreign_keys = ON;");
    this.#db.exec(TASK_SCHEMA_SQL);
    this.#migrate();
    this.#now = options.now ?? (() => Date.now());
    this.#leaseTtlMs = options.leaseTtlMs ?? 5 * 60 * 1000;
  }

  /** Bring a database created by an older image up to the current shape. Idempotent. */
  #migrate(): void {
    const columns = new Set(
      (this.#db.prepare("PRAGMA table_info(task)").all() as unknown as { name: string }[]).map(
        (column) => column.name,
      ),
    );
    for (const column of TASK_ADDED_COLUMNS) {
      if (!columns.has(column.name)) this.#db.exec(column.sql);
    }
  }

  async submit(input: TaskSubmit): Promise<Task> {
    const agentId = input.agentId;
    if (!agentId) {
      throw new Error("submit requires an assigned agentId; routing belongs to the registry");
    }
    // A request without a payload is a task no device can execute; failing here keeps the bad
    // shape out of the queue instead of surfacing it as a device-side "unknown op" later.
    const kind = input.kind ?? "delegation";
    if (kind === "request" && !input.payload) {
      throw new Error("a request task requires a payload");
    }
    if (kind === "delegation" && input.payload) {
      throw new Error("a delegation task cannot carry a request payload");
    }
    const payloadJson = input.payload ? JSON.stringify(input.payload) : null;
    const now = this.#now();
    const dedupeKey = input.dedupeKey ?? null;

    return this.#transaction(() => {
      if (dedupeKey !== null) {
        const existing = this.#db
          .prepare(
            `SELECT * FROM task
             WHERE agent_id = ? AND dedupe_key = ? AND state IN ('pending', 'running')
             LIMIT 1`,
          )
          .get(agentId, dedupeKey) as unknown as TaskRow | undefined;
        if (existing) return toTask(existing);
      }
      const row: TaskRow = {
        task_id: randomUUID(),
        agent_id: agentId,
        project_id: input.projectId ?? null,
        objective: input.objective,
        requires_json: JSON.stringify(input.requires ?? []),
        kind,
        payload_json: payloadJson,
        state: "pending",
        attempts: 0,
        max_attempts: input.maxAttempts ?? 3,
        dedupe_key: dedupeKey,
        origin: input.origin ?? "agent",
        deadline_at: input.deadlineAt ?? null,
        created_at: now,
        updated_at: now,
        started_at: null,
        ended_at: null,
        outcome_json: null,
      };
      this.#db
        .prepare(
          `INSERT INTO task (task_id, agent_id, project_id, objective, requires_json, kind, payload_json,
                             state, attempts, max_attempts, dedupe_key, origin, deadline_at,
                             created_at, updated_at, started_at, ended_at, outcome_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          row.task_id,
          row.agent_id,
          row.project_id,
          row.objective,
          row.requires_json,
          row.kind,
          row.payload_json,
          row.state,
          row.attempts,
          row.max_attempts,
          row.dedupe_key,
          row.origin,
          row.deadline_at,
          row.created_at,
          row.updated_at,
          row.started_at,
          row.ended_at,
          row.outcome_json,
        );
      return toTask(row);
    });
  }

  async claim(request: ClaimRequest): Promise<readonly TaskEnvelope[]> {
    const capacity = Math.max(0, Math.floor(request.capacity));
    if (capacity === 0) return [];
    const ttl = request.leaseTtlMs > 0 ? request.leaseTtlMs : this.#leaseTtlMs;

    return this.#transaction(() => {
      const rows = this.#db
        .prepare(
          `SELECT * FROM task
           WHERE agent_id = ? AND state = 'pending'
             AND (deadline_at IS NULL OR deadline_at > ?)
           ORDER BY created_at ASC
           LIMIT ?`,
        )
        .all(request.agentId, request.now, capacity) as unknown as TaskRow[];

      const envelopes: TaskEnvelope[] = [];
      for (const row of rows) {
        const attempt = Number(row.attempts) + 1;
        const lease: LeaseRow = {
          lease_id: randomUUID(),
          task_id: row.task_id,
          agent_id: row.agent_id,
          attempt,
          acquired_at: request.now,
          expires_at: request.now + ttl,
          released_at: null,
        };
        this.#db
          .prepare(
            `UPDATE task SET state = 'running', attempts = ?, updated_at = ?,
                             started_at = COALESCE(started_at, ?)
             WHERE task_id = ?`,
          )
          .run(attempt, request.now, request.now, row.task_id);
        this.#db
          .prepare(
            `INSERT INTO task_lease (lease_id, task_id, agent_id, attempt, acquired_at, expires_at, released_at)
             VALUES (?, ?, ?, ?, ?, ?, NULL)`,
          )
          .run(
            lease.lease_id,
            lease.task_id,
            lease.agent_id,
            lease.attempt,
            lease.acquired_at,
            lease.expires_at,
          );
        envelopes.push({
          taskId: row.task_id,
          lease: toLease(lease),
          kind: row.kind as TaskKind,
          payload: parsePayload(row.payload_json),
          objective: row.objective,
          requires: parseList(row.requires_json),
          projectId: row.project_id,
          deadlineAt: row.deadline_at,
          attempt,
        });
      }
      return envelopes;
    });
  }

  async heartbeat(leaseId: string, now: number): Promise<Lease> {
    return this.#transaction(() => {
      const lease = this.#liveLease(leaseId);
      if (!lease) throw new Error(`lease is not live: ${leaseId}`);
      // Extend from the later of the current expiry and now, so an early heartbeat never
      // shortens a lease while a late one still recovers from a missed window.
      const expiresAt = Math.max(Number(lease.expires_at), now) + this.#leaseTtlMs;
      this.#db
        .prepare("UPDATE task_lease SET expires_at = ? WHERE lease_id = ?")
        .run(expiresAt, leaseId);
      return toLease({ ...lease, expires_at: expiresAt });
    });
  }

  async report(leaseId: string, outcome: TaskOutcome, now: number): Promise<Task> {
    return this.#transaction(() => {
      const lease = this.#liveLease(leaseId);
      if (!lease) throw new Error(`lease is not live: ${leaseId}`);
      const row = this.#taskRow(lease.task_id);
      if (!row) throw new Error(`task not found: ${lease.task_id}`);
      // A late report on an expired-but-unreaped lease is accepted on purpose: the work did
      // happen, and rejecting it would throw away real results over a scheduling race.
      const state = outcomeState(outcome);
      this.#db
        .prepare(
          `UPDATE task SET state = ?, outcome_json = ?, ended_at = ?, updated_at = ?
           WHERE task_id = ?`,
        )
        .run(state, JSON.stringify(outcome), now, now, lease.task_id);
      this.#releaseLease(leaseId, now);
      return toTask({
        ...row,
        state,
        outcome_json: JSON.stringify(outcome),
        ended_at: now,
        updated_at: now,
      });
    });
  }

  async cancel(taskId: string, reason: string, now: number): Promise<Task> {
    return this.#transaction(() => {
      const row = this.#taskRow(taskId);
      if (!row) throw new Error(`task not found: ${taskId}`);
      if (isTerminal(row.state)) return toTask(row);
      const outcome: TaskOutcome = { kind: "cancelled", reason };
      this.#db
        .prepare(
          `UPDATE task SET state = 'cancelled', outcome_json = ?, ended_at = ?, updated_at = ?
           WHERE task_id = ?`,
        )
        .run(JSON.stringify(outcome), now, now, taskId);
      this.#db
        .prepare("UPDATE task_lease SET released_at = ? WHERE task_id = ? AND released_at IS NULL")
        .run(now, taskId);
      return toTask({
        ...row,
        state: "cancelled",
        outcome_json: JSON.stringify(outcome),
        ended_at: now,
        updated_at: now,
      });
    });
  }

  async get(taskId: string): Promise<Task | undefined> {
    const row = this.#taskRow(taskId);
    return row ? toTask(row) : undefined;
  }

  async appendEvent(event: TaskEvent): Promise<void> {
    this.#transaction(() => {
      const lease = this.#liveLease(event.leaseId);
      if (!lease) throw new Error(`lease is not live: ${event.leaseId}`);
      if (lease.task_id !== event.taskId) {
        throw new Error(`lease ${event.leaseId} does not own task ${event.taskId}`);
      }
      this.#db
        .prepare(
          `INSERT INTO task_event (task_id, seq, lease_id, at, kind, payload_json)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (task_id, seq) DO NOTHING`,
        )
        .run(event.taskId, event.seq, event.leaseId, event.at, event.kind, JSON.stringify(event.payload));
    });
  }

  async events(taskId: string, afterSeq = 0): Promise<readonly TaskEvent[]> {
    const rows = this.#db
      .prepare("SELECT * FROM task_event WHERE task_id = ? AND seq > ? ORDER BY seq ASC")
      .all(taskId, afterSeq) as unknown as EventRow[];
    return rows.map((row) => ({
      taskId: row.task_id,
      leaseId: row.lease_id,
      seq: Number(row.seq),
      at: Number(row.at),
      kind: row.kind as TaskEventKind,
      payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    }));
  }

  async appendLog(entry: TaskLogEntry): Promise<void> {
    this.#transaction(() => {
      const lease = this.#liveLease(entry.leaseId);
      if (!lease) throw new Error(`lease is not live: ${entry.leaseId}`);
      this.#db
        .prepare("INSERT INTO task_log (task_id, lease_id, at, kind, text) VALUES (?, ?, ?, ?, ?)")
        .run(entry.taskId, entry.leaseId, entry.at, entry.kind, entry.text);
    });
  }

  async readLog(taskId: string, limit = 20): Promise<readonly TaskLogEntry[]> {
    const rows = this.#db
      .prepare("SELECT * FROM task_log WHERE task_id = ? ORDER BY id DESC LIMIT ?")
      .all(taskId, Math.max(1, Math.floor(limit))) as unknown as LogRow[];
    return rows
      .map((row) => ({
        taskId: row.task_id,
        leaseId: row.lease_id,
        at: Number(row.at),
        kind: row.kind as TaskLogKind,
        text: row.text,
      }))
      .reverse();
  }

  async reapExpired(now: number): Promise<readonly Task[]> {
    return this.#transaction(() => {
      const touched: Task[] = [];
      const expired = this.#db
        .prepare("SELECT * FROM task_lease WHERE released_at IS NULL AND expires_at <= ?")
        .all(now) as unknown as LeaseRow[];

      for (const lease of expired) {
        const row = this.#taskRow(lease.task_id);
        this.#releaseLease(lease.lease_id, now);
        if (!row || row.state !== "running") continue;

        if (Number(row.attempts) < Number(row.max_attempts)) {
          this.#db
            .prepare("UPDATE task SET state = 'pending', updated_at = ? WHERE task_id = ?")
            .run(now, row.task_id);
          touched.push(toTask({ ...row, state: "pending", updated_at: now }));
          continue;
        }
        const outcome: TaskOutcome = {
          kind: "failed",
          error: "lease-expired",
          retryable: false,
        };
        this.#db
          .prepare(
            `UPDATE task SET state = 'failed', outcome_json = ?, ended_at = ?, updated_at = ?
             WHERE task_id = ?`,
          )
          .run(JSON.stringify(outcome), now, now, row.task_id);
        touched.push(
          toTask({
            ...row,
            state: "failed",
            outcome_json: JSON.stringify(outcome),
            ended_at: now,
            updated_at: now,
          }),
        );
      }

      // Pending tasks that ran out of deadline never get a lease, so nothing else will reap them.
      const late = this.#db
        .prepare(
          `SELECT * FROM task
           WHERE state = 'pending' AND deadline_at IS NOT NULL AND deadline_at <= ?`,
        )
        .all(now) as unknown as TaskRow[];
      for (const row of late) {
        const outcome: TaskOutcome = {
          kind: "failed",
          error: "deadline-exceeded",
          retryable: false,
        };
        this.#db
          .prepare(
            `UPDATE task SET state = 'failed', outcome_json = ?, ended_at = ?, updated_at = ?
             WHERE task_id = ?`,
          )
          .run(JSON.stringify(outcome), now, now, row.task_id);
        touched.push(
          toTask({
            ...row,
            state: "failed",
            outcome_json: JSON.stringify(outcome),
            ended_at: now,
            updated_at: now,
          }),
        );
      }
      return touched;
    });
  }

  async close(): Promise<void> {
    // 幂等：队列的所有权搬过插件，交接期间可能有两处各关一次。
    if (this.#db.isOpen === false) return;
    this.#db.close();
  }

  #transaction<T>(body: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = body();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #taskRow(taskId: string): TaskRow | undefined {
    return this.#db
      .prepare("SELECT * FROM task WHERE task_id = ? LIMIT 1")
      .get(taskId) as unknown as TaskRow | undefined;
  }

  #liveLease(leaseId: string): LeaseRow | undefined {
    return this.#db
      .prepare("SELECT * FROM task_lease WHERE lease_id = ? AND released_at IS NULL LIMIT 1")
      .get(leaseId) as unknown as LeaseRow | undefined;
  }

  #releaseLease(leaseId: string, now: number): void {
    this.#db
      .prepare("UPDATE task_lease SET released_at = ? WHERE lease_id = ? AND released_at IS NULL")
      .run(now, leaseId);
  }
}

function toTask(row: TaskRow): Task {
  return {
    taskId: row.task_id,
    agentId: row.agent_id as AgentId,
    projectId: row.project_id,
    objective: row.objective,
    requires: parseList(row.requires_json),
    state: row.state as TaskState,
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    dedupeKey: row.dedupe_key,
    origin: row.origin as TaskOrigin,
    kind: (row.kind ?? "delegation") as TaskKind,
    payload: parsePayload(row.payload_json),
    deadlineAt: row.deadline_at === null ? null : Number(row.deadline_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    startedAt: row.started_at === null ? null : Number(row.started_at),
    endedAt: row.ended_at === null ? null : Number(row.ended_at),
    outcome: row.outcome_json === null ? null : (JSON.parse(row.outcome_json) as TaskOutcome),
  };
}

function toLease(row: LeaseRow): Lease {
  return {
    leaseId: row.lease_id,
    taskId: row.task_id,
    agentId: row.agent_id as AgentId,
    attempt: Number(row.attempt),
    acquiredAt: Number(row.acquired_at),
    expiresAt: Number(row.expires_at),
  };
}

function outcomeState(outcome: TaskOutcome): TaskState {
  switch (outcome.kind) {
    case "done":
      return "done";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
  }
}

function isTerminal(state: string): boolean {
  return state === "done" || state === "failed" || state === "cancelled";
}

function parsePayload(json: string | null): RequestPayload | null {
  if (json === null) return null;
  try {
    return JSON.parse(json) as RequestPayload;
  } catch {
    // A payload we cannot read is a payload the device cannot execute; null reads as "none".
    return null;
  }
}

function parseList(json: string): readonly AgentCapability[] {
  try {
    const value: unknown = JSON.parse(json);
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is string => typeof item === "string") as readonly AgentCapability[];
  } catch {
    return [];
  }
}
