import assert from "node:assert/strict";
import { test } from "node:test";

import { AgentRegistry } from "@astronexus/dsh-domain/executor/registry.ts";
import { SqliteTaskStore } from "@astronexus/dsh-domain/executor/sqlite-store.ts";
import { RequestBroker, classifyError } from "@astronexus/dsh-plugin-gateway/requests";

const T0 = 1_000_000;

/** A store, a registry, and a broker whose clock only moves when the test says so. */
function harness({ online = true, now = () => T0 } = {}) {
  const store = new SqliteTaskStore(":memory:", { now, leaseTtlMs: 60_000 });
  const registry = new AgentRegistry([
    { agentId: "laptop", kind: "device", declared: ["fs.read", "notify"], allow: ["fs.read", "notify"], online },
  ]);
  const broker = new RequestBroker({ tasks: store, agents: registry, now, pollMs: 5 });
  return { store, registry, broker };
}

const ROOT = { device: "laptop", path: "/srv/acme-api" };

test("a request task carries kind and payload through submit, claim and read-back", async () => {
  const { store } = harness();
  try {
    const task = await store.submit({
      agentId: "laptop",
      objective: "probe /srv/acme-api",
      requires: ["fs.read"],
      kind: "request",
      payload: { op: "probe", root: ROOT, args: {} },
    });
    assert.equal(task.kind, "request");
    assert.deepEqual(task.payload, { op: "probe", root: ROOT, args: {} });

    const [envelope] = await store.claim({ agentId: "laptop", capacity: 1, now: T0, leaseTtlMs: 60_000 });
    assert.equal(envelope.kind, "request");
    assert.deepEqual(envelope.payload, { op: "probe", root: ROOT, args: {} });
  } finally {
    await store.close();
  }
});

test("a delegation still reads as a delegation (the old shape is unchanged)", async () => {
  const { store } = harness();
  try {
    const task = await store.submit({ agentId: "laptop", objective: "改一下 README" });
    assert.equal(task.kind, "delegation");
    assert.equal(task.payload, null);
    const [envelope] = await store.claim({ agentId: "laptop", capacity: 1, now: T0, leaseTtlMs: 60_000 });
    assert.equal(envelope.kind, "delegation");
    assert.equal(envelope.payload, null);
  } finally {
    await store.close();
  }
});

test("a request without a payload is refused at submit, not on the device", async () => {
  const { store } = harness();
  try {
    await assert.rejects(
      () => store.submit({ agentId: "laptop", objective: "probe", kind: "request" }),
      /request task requires a payload/,
    );
    await assert.rejects(
      () =>
        store.submit({
          agentId: "laptop",
          objective: "改一下 README",
          payload: { op: "probe", root: ROOT, args: {} },
        }),
      /delegation task cannot carry a request payload/,
    );
  } finally {
    await store.close();
  }
});

test("the answer the device reported comes back as the value", async () => {
  let clock = T0;
  const { store, broker } = harness({ now: () => clock });
  try {
    const pending = broker.request({ agentId: "laptop", op: "probe", root: ROOT });
    const [envelope] = await waitForClaim(store);
    assert.ok(envelope, "request task was never queued");
    await store.report(
      envelope.lease.leaseId,
      {
        kind: "done",
        summary: "/srv/acme-api 存在且可写",
        value: { exists: true, isDirectory: true, readable: true, writable: true, realpath: "/srv/acme-api" },
      },
      clock,
    );

    const answer = await pending;
    assert.equal(answer.ok, true);
    assert.deepEqual(answer.value, {
      exists: true,
      isDirectory: true,
      readable: true,
      writable: true,
      realpath: "/srv/acme-api",
    });
    assert.equal(answer.summary, "/srv/acme-api 存在且可写");
  } finally {
    await store.close();
  }
});

test("an offline device is reported as offline before anything is queued", async () => {
  const { store, broker } = harness({ online: false });
  try {
    const answer = await broker.request({ agentId: "laptop", op: "probe", root: ROOT });
    assert.deepEqual(answer, { ok: false, reason: "offline" });
    // No task: a device that is not pulling should not accumulate requests.
    const claimed = await store.claim({ agentId: "laptop", capacity: 1, now: T0, leaseTtlMs: 60_000 });
    assert.equal(claimed.length, 0);
  } finally {
    await store.close();
  }
});

test("a device that refuses the path is denied, not 'failed'", async () => {
  let clock = T0;
  const { store, broker } = harness({ now: () => clock });
  try {
    const pending = broker.request({ agentId: "laptop", op: "list", root: ROOT });
    const [envelope] = await waitForClaim(store);
    await store.report(
      envelope.lease.leaseId,
      { kind: "failed", error: "denied: /etc is outside every approved root", retryable: false },
      clock,
    );

    const answer = await pending;
    assert.equal(answer.ok, false);
    assert.equal(answer.reason, "denied");
    assert.match(answer.error, /denied: \/etc/);
  } finally {
    await store.close();
  }
});

test("no answer becomes a timeout, and the task is not left claimable", async () => {
  let clock = T0;
  const { store, broker } = harness({ now: () => clock });
  try {
    const pending = broker.request({ agentId: "laptop", op: "probe", root: ROOT, timeoutMs: 1000 });
    await waitForClaim(store);
    // Move past the deadline; the wait loop only sleeps on a fake clock, so answer it directly.
    clock = T0 + 5000;
    const answer = await pending;
    assert.equal(answer.ok, false);
    assert.equal(answer.reason, "timeout");
    const task = await store.get(answer.taskId);
    assert.equal(task.state, "cancelled");
  } finally {
    await store.close();
  }
});

test("a caller who gives up gets cancelled, and the task goes with it", async () => {
  const { store, broker } = harness();
  try {
    const controller = new AbortController();
    const pending = broker.request({ agentId: "laptop", op: "probe", root: ROOT, signal: controller.signal });
    await waitForClaim(store);
    controller.abort();
    const answer = await pending;
    assert.equal(answer.ok, false);
    assert.equal(answer.reason, "cancelled");
    const task = await store.get(answer.taskId);
    assert.equal(task.state, "cancelled");
  } finally {
    await store.close();
  }
});

test("classifyError keeps the device's verdict", () => {
  assert.equal(classifyError("denied: outside the roots"), "denied");
  assert.equal(classifyError("unsupported: op read"), "unsupported");
  assert.equal(classifyError("no handler for requires=[fs.read]"), "device-error");
  assert.equal(classifyError(""), "device-error");
});

/** Wait for the broker to have queued and claimed something. */
async function waitForClaim(store, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const claimed = await store.claim({ agentId: "laptop", capacity: 1, now: T0, leaseTtlMs: 60_000 });
    if (claimed.length > 0) return claimed;
    if (Date.now() > deadline) return [];
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
