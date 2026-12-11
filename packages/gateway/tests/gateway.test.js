import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";

import { AgentRegistry } from "@astronexus/dsh-domain/executor/registry.ts";
import { SqliteTaskStore } from "@astronexus/dsh-domain/executor/sqlite-store.ts";
import { apply } from "@astronexus/dsh-plugin-gateway";

const TOKEN = "secret-token";
const BASE_PATH = "/_astronexus/test";

async function harness() {
  const store = new SqliteTaskStore(":memory:", { now: () => Date.now(), leaseTtlMs: 60_000 });
  const registry = new AgentRegistry([
    { agentId: "phone", kind: "device", declared: ["notify", "clipboard"], allow: ["notify"] },
    { agentId: "tablet", kind: "device", declared: ["notify"] },
  ]);
  const disposers = [];
  let route;
  const ctx = {
    astronexus: { tasks: store, agents: registry, leaseTtlMs: 60_000 },
    webServer: {
      register(registration) {
        route = registration;
        return () => {};
      },
    },
    effect(fn) {
      const disposer = fn();
      if (typeof disposer === "function") disposers.push(disposer);
    },
  };
  apply(ctx, {
    path: BASE_PATH,
    tokens: { [TOKEN]: "phone", "tablet-token": "tablet" },
    pullTimeoutMs: 150,
    pollMs: 20,
  });

  const server = createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0];
    if (route && path.startsWith(route.path)) {
      void route.handler(req, res);
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("no route");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const origin = `http://127.0.0.1:${address.port}${BASE_PATH}`;

  async function call(method, body = {}, token = TOKEN) {
    const response = await fetch(`${origin}/${method}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }

  return {
    store,
    registry,
    call,
    origin,
    async close() {
      for (const disposer of disposers.reverse()) disposer();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      await store.close();
    },
  };
}

test("hello is authorized by the executor token and returns the granted capabilities", async () => {
  const h = await harness();
  try {
    const hello = await h.call("hello", { agentId: "phone", declared: ["notify", "clipboard"] });
    assert.equal(hello.status, 200);
    assert.equal(hello.body.ok, true);
    assert.deepEqual(hello.body.result.granted, ["notify"]);
    assert.equal(hello.body.result.accepted, true);
    assert.equal(h.registry.get("phone")?.online, true);

    const wrongKind = await h.call("hello", { agentId: "phone", kind: "dsh" });
    assert.equal(wrongKind.body.result.accepted, false);
    assert.match(wrongKind.body.result.reason, /kind mismatch/);
  } finally {
    await h.close();
  }
});

test("a device's reported build reaches the roster", async () => {
  const h = await harness();
  try {
    // The cloud half of the version handshake: the protocol already carries `version?`, so a
    // runner that starts sending it needs no change here — but if this is not wired, an operator
    // cannot tell which machines still run a build with the old device-side behaviour.
    const hello = await h.call("hello", { agentId: "phone", declared: ["notify"], version: "2.1.0" });
    assert.equal(hello.body.result.accepted, true);
    assert.equal(h.registry.get("phone")?.version, "2.1.0");

    // A later hello that omits it must not erase what we know.
    await h.call("hello", { agentId: "phone", declared: ["notify"] });
    assert.equal(h.registry.get("phone")?.version, "2.1.0");
  } finally {
    await h.close();
  }
});

test("an unknown token is rejected and a missing one is not authorized", async () => {
  const h = await harness();
  try {
    const unknown = await h.call("pull", {}, "nope");
    assert.equal(unknown.status, 401);

    // An absent Authorization header must not fall back to the default token.
    const missing = await fetch(`${h.origin}/pull`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(missing.status, 401);

    const wrongMethod = await fetch(`${h.origin}/pull`);
    assert.equal(wrongMethod.status, 405);
  } finally {
    await h.close();
  }
});

test("pull long-polls, then returns an envelope once work exists", async () => {
  const h = await harness();
  try {
    const empty = await h.call("pull", { capacity: 1 });
    assert.deepEqual(empty.body.result.tasks, []);

    const task = await h.store.submit({ agentId: "phone", objective: "发个通知", requires: ["notify"] });
    const pulled = await h.call("pull", { capacity: 1 });
    assert.equal(pulled.body.result.tasks.length, 1);
    const envelope = pulled.body.result.tasks[0];
    assert.equal(envelope.taskId, task.taskId);
    assert.equal(envelope.objective, "发个通知");
    assert.equal(envelope.attempt, 1);
    assert.equal(typeof envelope.lease.leaseId, "string");
  } finally {
    await h.close();
  }
});

test("report and heartbeat close the lease, and a replay is refused without a server error", async () => {
  const h = await harness();
  try {
    const task = await h.store.submit({ agentId: "phone", objective: "做事" });
    const pulled = await h.call("pull", { capacity: 1 });
    const { lease, taskId } = pulled.body.result.tasks[0];

    const beat = await h.call("heartbeat", { leaseId: lease.leaseId });
    assert.equal(beat.body.result.accepted, true);
    assert.equal(beat.body.result.expiresAt > lease.expiresAt, true);

    const reported = await h.call("report", {
      taskId,
      leaseId: lease.leaseId,
      outcome: { kind: "done", summary: "做好了" },
    });
    assert.equal(reported.body.result.accepted, true);
    assert.equal(reported.body.result.state, "done");

    const replay = await h.call("report", {
      taskId,
      leaseId: lease.leaseId,
      outcome: { kind: "done", summary: "重复" },
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.result.accepted, false);
    assert.match(replay.body.result.reason, /lease is not live/);

    assert.equal((await h.store.get(taskId))?.state, "done");
  } finally {
    await h.close();
  }
});

test("events and rolling log lines are accepted for the live lease", async () => {
  const h = await harness();
  try {
    const task = await h.store.submit({ agentId: "phone", objective: "做事" });
    const pulled = await h.call("pull", { capacity: 1 });
    const { lease, taskId } = pulled.body.result.tasks[0];

    const event = await h.call("event", {
      taskId,
      leaseId: lease.leaseId,
      seq: 1,
      at: Date.now(),
      kind: "progress",
      payload: { text: "开始" },
    });
    assert.equal(event.body.result.accepted, true);

    const entry = await h.call("log", {
      taskId,
      leaseId: lease.leaseId,
      at: Date.now(),
      kind: "progress",
      text: "定位到 store",
    });
    assert.equal(entry.body.result.accepted, true);

    assert.equal((await h.store.events(taskId)).length, 1);
    // The progress event also becomes a log line, so a device that only speaks `event` still
    // shows up in the rolling log without sending the same sentence twice.
    assert.deepEqual(
      (await h.store.readLog(taskId)).map((item) => item.text),
      ["开始", "定位到 store"],
    );

    const badKind = await h.call("event", {
      taskId,
      leaseId: lease.leaseId,
      seq: 2,
      at: Date.now(),
      kind: "explode",
    });
    assert.equal(badKind.status, 400);
  } finally {
    await h.close();
  }
});

test("unknown methods and oversized bodies are rejected", async () => {
  const h = await harness();
  try {
    const unknown = await h.call("nonsense", {});
    assert.equal(unknown.status, 404);

    const huge = "x".repeat(300 * 1024);
    const response = await fetch(`${h.origin}/event`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ text: huge }),
    });
    assert.equal(response.status, 413);
  } finally {
    await h.close();
  }
});

test("the inbound route is registered when the web server shows up later", async () => {
  // 线上在 2026-12-11 就是在这里静默失败的：apply 时读一次 ctx.webServer，读到 undefined，
  // 路由永远不注册，而队列照常工作——设备侧看到的是 hello 405/404，云端日志一言不发。
  const store = new SqliteTaskStore(":memory:", { leaseTtlMs: 60_000 });
  const registry = new AgentRegistry([
    { agentId: "phone", kind: "device", declared: ["notify"], allow: ["notify"] },
  ]);
  let route;
  let deferred;
  const ctx = {
    astronexus: { tasks: store, agents: registry, leaseTtlMs: 60_000 },
    // 真实 DSH 的 ctx.inject(deps, cb)：依赖就绪时才调用 cb，cb 收到的是作用域 ctx。
    inject(_deps, callback) {
      deferred = () =>
        callback({
          webServer: {
            register(registration) {
              route = registration;
              return () => {};
            },
          },
          effect(fn) {
            return fn();
          },
        });
    },
    effect(fn) {
      const disposer = fn();
      return disposer;
    },
  };
  apply(ctx, { path: "/_late", tokens: { late: "phone" }, pullTimeoutMs: 50, pollMs: 10 });
  try {
    assert.equal(typeof deferred, "function", "必须通过 ctx.inject 声明对 webServer 的依赖");
    assert.equal(route, undefined, "webServer 还没就绪时不该有路由");
    deferred();
    assert.equal(route?.path, "/_late", "webServer 就绪后必须注册路由");
  } finally {
    await store.close();
  }
});
