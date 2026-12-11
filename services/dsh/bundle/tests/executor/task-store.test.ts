import assert from "node:assert/strict";
import { test } from "node:test";

import { SqliteTaskStore } from "@astronexus/dsh-domain/executor/sqlite-store.ts";

const T0 = 1_000_000;
const AGENT = "pc-dev";
const TTL = 60_000;

function store(now = T0): SqliteTaskStore {
  return new SqliteTaskStore(":memory:", { now: () => now, leaseTtlMs: TTL });
}

async function submitOne(s: SqliteTaskStore, overrides = {}): Promise<string> {
  const task = await s.submit({ agentId: AGENT, objective: "改一下 README", ...overrides });
  return task.taskId;
}

test("submit starts pending and replays for a live dedupe key", async () => {
  const s = store();
  try {
    const first = await s.submit({
      agentId: AGENT,
      objective: "跑一遍测试",
      requires: ["shell"],
      dedupeKey: "tests",
    });
    assert.equal(first.state, "pending");
    assert.equal(first.attempts, 0);
    assert.deepEqual(first.requires, ["shell"]);

    const replay = await s.submit({
      agentId: AGENT,
      objective: "跑一遍测试（重复）",
      dedupeKey: "tests",
    });
    assert.equal(replay.taskId, first.taskId);
    assert.equal(replay.objective, "跑一遍测试");
  } finally {
    await s.close();
  }
});

test("a terminal task frees its dedupe key", async () => {
  const s = store();
  try {
    const first = await s.submit({ agentId: AGENT, objective: "一次性", dedupeKey: "k" });
    const [envelope] = await s.claim({ agentId: AGENT, capacity: 1, now: T0 + 1, leaseTtlMs: TTL });
    assert.ok(envelope);
    await s.report(envelope.lease.leaseId, { kind: "done", summary: "ok" }, T0 + 2);

    const second = await s.submit({ agentId: AGENT, objective: "一次性", dedupeKey: "k" });
    assert.notEqual(second.taskId, first.taskId);
  } finally {
    await s.close();
  }
});

test("claim grants one lease, counts the attempt, and orders oldest first", async () => {
  const s = store();
  try {
    const a = await submitOne(s, { objective: "A" });
    const b = await submitOne(s, { objective: "B" });

    const granted = await s.claim({ agentId: AGENT, capacity: 5, now: T0 + 10, leaseTtlMs: TTL });
    assert.equal(granted.length, 2);
    assert.deepEqual(
      granted.map((item) => item.taskId),
      [a, b],
    );

    const envelope = granted[0]!;
    assert.equal(envelope.attempt, 1);
    assert.equal(envelope.lease.expiresAt, T0 + 10 + TTL);
    assert.equal((await s.get(a))?.state, "running");
    assert.equal((await s.get(a))?.attempts, 1);
  } finally {
    await s.close();
  }
});

test("a running task cannot be granted twice", async () => {
  const s = store();
  try {
    await submitOne(s);
    const first = await s.claim({ agentId: AGENT, capacity: 5, now: T0 + 1, leaseTtlMs: TTL });
    const second = await s.claim({ agentId: AGENT, capacity: 5, now: T0 + 2, leaseTtlMs: TTL });
    assert.equal(first.length, 1);
    assert.equal(second.length, 0);
  } finally {
    await s.close();
  }
});

test("heartbeat extends the live lease", async () => {
  const s = store();
  try {
    await submitOne(s);
    const [envelope] = await s.claim({ agentId: AGENT, capacity: 1, now: T0 + 1, leaseTtlMs: TTL });
    const leaseId = envelope!.lease.leaseId;
    // An early heartbeat extends from the current expiry instead of shortening it.
    const early = await s.heartbeat(leaseId, T0 + 30_000);
    assert.equal(early.expiresAt, T0 + 1 + TTL + TTL);

    // A late heartbeat (expired but not yet reaped) recovers from now.
    const late = await s.heartbeat(leaseId, T0 + 500_000);
    assert.equal(late.expiresAt, T0 + 500_000 + TTL);
    assert.equal(late.acquiredAt, T0 + 1);
  } finally {
    await s.close();
  }
});

test("report closes the task and releases the lease exactly once", async () => {
  const s = store();
  try {
    const taskId = await submitOne(s);
    const [envelope] = await s.claim({ agentId: AGENT, capacity: 1, now: T0 + 1, leaseTtlMs: TTL });
    const leaseId = envelope!.lease.leaseId;

    const done = await s.report(leaseId, { kind: "done", summary: "改好了" }, T0 + 2);
    assert.equal(done.state, "done");
    assert.equal(done.endedAt, T0 + 2);

    await assert.rejects(
      () => s.report(leaseId, { kind: "done", summary: "重复上报" }, T0 + 3),
      /lease is not live/,
    );
    await assert.rejects(
      () => s.report("nope", { kind: "done", summary: "x" }, T0 + 3),
      /lease is not live/,
    );

    const stored = await s.get(taskId);
    assert.equal(stored?.state, "done");
    assert.deepEqual(stored?.outcome, { kind: "done", summary: "改好了" });
  } finally {
    await s.close();
  }
});

test("cancel works by task id for both pending and running tasks", async () => {
  const s = store();
  try {
    const pending = await submitOne(s, { objective: "还没开始" });
    const cancelledPending = await s.cancel(pending, "用户改主意了", T0 + 1);
    assert.equal(cancelledPending.state, "cancelled");
    assert.deepEqual(cancelledPending.outcome, { kind: "cancelled", reason: "用户改主意了" });

    const running = await submitOne(s, { objective: "正在跑" });
    const [envelope] = await s.claim({ agentId: AGENT, capacity: 1, now: T0 + 2, leaseTtlMs: TTL });
    assert.equal(envelope?.taskId, running);
    const cancelledRunning = await s.cancel(running, "停了", T0 + 3);
    assert.equal(cancelledRunning.state, "cancelled");

    // The lease is gone, so the executor can no longer report or write events.
    await assert.rejects(
      () => s.report(envelope!.lease.leaseId, { kind: "done", summary: "late" }, T0 + 4),
      /lease is not live/,
    );
    // Cancelling twice is a no-op, not an error.
    assert.equal((await s.cancel(running, "又点了一次", T0 + 5)).state, "cancelled");
  } finally {
    await s.close();
  }
});

test("an expired lease returns the task to pending until the attempt cap", async () => {
  const s = store();
  try {
    const taskId = await submitOne(s, { maxAttempts: 2 });

    await s.claim({ agentId: AGENT, capacity: 1, now: T0 + 1, leaseTtlMs: TTL });
    const retried = await s.reapExpired(T0 + 1 + TTL + 1);
    assert.equal(retried.length, 1);
    assert.equal(retried[0]?.state, "pending");
    assert.equal(retried[0]?.attempts, 1);

    const [second] = await s.claim({ agentId: AGENT, capacity: 1, now: T0 + 100_000, leaseTtlMs: TTL });
    assert.equal(second?.attempt, 2);

    const failed = await s.reapExpired(T0 + 100_000 + TTL + 1);
    assert.equal(failed.length, 1);
    assert.equal(failed[0]?.state, "failed");
    assert.deepEqual(failed[0]?.outcome, {
      kind: "failed",
      error: "lease-expired",
      retryable: false,
    });
    assert.equal((await s.get(taskId))?.state, "failed");
  } finally {
    await s.close();
  }
});

test("pending tasks past their deadline are skipped and then failed", async () => {
  const s = store();
  try {
    const taskId = await submitOne(s, { deadlineAt: T0 + 5 });

    const granted = await s.claim({ agentId: AGENT, capacity: 1, now: T0 + 10, leaseTtlMs: TTL });
    assert.equal(granted.length, 0);

    const reaped = await s.reapExpired(T0 + 11);
    assert.equal(reaped[0]?.state, "failed");
    assert.deepEqual(reaped[0]?.outcome, {
      kind: "failed",
      error: "deadline-exceeded",
      retryable: false,
    });
    assert.equal((await s.get(taskId))?.state, "failed");
  } finally {
    await s.close();
  }
});

test("events are ordered, deduped by seq, and bound to the live lease", async () => {
  const s = store();
  try {
    const taskId = await submitOne(s);
    const [envelope] = await s.claim({ agentId: AGENT, capacity: 1, now: T0 + 1, leaseTtlMs: TTL });
    const leaseId = envelope!.lease.leaseId;

    await s.appendEvent({ taskId, leaseId, seq: 2, at: T0 + 2, kind: "log", payload: { text: "b" } });
    await s.appendEvent({ taskId, leaseId, seq: 1, at: T0 + 2, kind: "message", payload: { text: "a" } });
    // Replaying a seq must not duplicate or throw.
    await s.appendEvent({ taskId, leaseId, seq: 1, at: T0 + 2, kind: "message", payload: { text: "a" } });

    const all = await s.events(taskId);
    assert.deepEqual(
      all.map((event) => event.seq),
      [1, 2],
    );
    assert.equal((await s.events(taskId, 1)).length, 1);

    await assert.rejects(
      () => s.appendEvent({ taskId: "other", leaseId, seq: 3, at: T0, kind: "log", payload: {} }),
      /does not own task/,
    );
  } finally {
    await s.close();
  }
});

test("the rolling log keeps the newest entries and needs a live lease", async () => {
  const s = store();
  try {
    const taskId = await submitOne(s);
    const [envelope] = await s.claim({ agentId: AGENT, capacity: 1, now: T0 + 1, leaseTtlMs: TTL });
    const leaseId = envelope!.lease.leaseId;

    for (const [index, text] of ["开始", "定位到 store", "测试还红"].entries()) {
      await s.appendLog({ taskId, leaseId, at: T0 + 10 + index, kind: "progress", text });
    }
    const log = await s.readLog(taskId, 2);
    assert.deepEqual(
      log.map((entry) => entry.text),
      ["定位到 store", "测试还红"],
    );

    await s.report(leaseId, { kind: "done", summary: "ok" }, T0 + 20);
    await assert.rejects(
      () => s.appendLog({ taskId, leaseId, at: T0 + 21, kind: "result", text: "late" }),
      /lease is not live/,
    );
  } finally {
    await s.close();
  }
});

test("submit refuses an unassigned task", async () => {
  const s = store();
  try {
    await assert.rejects(
      () => s.submit({ objective: "没有目标机器" }),
      /requires an assigned agentId/,
    );
  } finally {
    await s.close();
  }
});
