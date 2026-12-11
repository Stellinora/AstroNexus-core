import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { AgentRegistry } from "@astronexus/dsh-domain/executor/registry.ts";
import { SqliteTaskStore } from "@astronexus/dsh-domain/executor/sqlite-store.ts";
import { apply } from "@astronexus/dsh-plugin-gateway";

const RUNNER = new URL("../../src/executor/device-runner/runner.mjs", import.meta.url).pathname;

async function waitFor(check, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) return undefined;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

/**
 * The shipped runner, driven as a real child process against the real gateway handler. This is
 * the device path end to end without a phone: protocol, token, claim, execute, report.
 */
test("the reference device runner completes a delegated task", async () => {
  const dir = mkdtempSync(join(tmpdir(), "astronexus-runner-"));
  const store = new SqliteTaskStore(":memory:", { leaseTtlMs: 60_000 });
  const registry = new AgentRegistry([
    { agentId: "laptop", kind: "device", declared: ["notify"], allow: ["notify"] },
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
    path: "/_runner",
    tokens: { "runner-token": "laptop" },
    pullTimeoutMs: 400,
    pollMs: 30,
  });

  const server = createServer((req, res) => {
    const pathname = (req.url ?? "").split("?")[0];
    if (route && pathname.startsWith(route.path)) {
      void route.handler(req, res);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}/_runner`;

  const task = await store.submit({
    agentId: "laptop",
    objective: "提醒我该喝水了",
    requires: ["notify"],
  });

  const child = spawn(process.execPath, [RUNNER], {
    env: {
      ...process.env,
      ASTRO_EXECUTOR_URL: origin,
      ASTRO_TOKEN: "runner-token",
      ASTRO_AGENT_ID: "laptop",
      ASTRO_CAPS: "notify",
      ASTRO_SCRATCH: dir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  try {
    const done = await waitFor(async () => {
      const current = await store.get(task.taskId);
      return current && current.state === "done" ? current : undefined;
    });
    assert.ok(done, `task never finished; runner stderr:\n${stderr}`);
    assert.equal(done.attempts, 1);
    assert.match(JSON.stringify(done.outcome), /notified: 提醒我该喝水了/);
    assert.equal(registry.get("laptop")?.online, true);
    assert.match(stderr, /registered as laptop \(mode=capability\); granted=\[notify\]/);
  } finally {
    child.kill("SIGTERM");
    for (const disposer of disposers.reverse()) disposer();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a runner with no matching handler reports a non-retryable failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "astronexus-runner-"));
  const store = new SqliteTaskStore(":memory:", { leaseTtlMs: 60_000 });
  const registry = new AgentRegistry([
    { agentId: "laptop", kind: "device", declared: ["screenshot"], allow: ["screenshot"] },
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
  apply(ctx, { path: "/_runner2", tokens: { t2: "laptop" }, pullTimeoutMs: 400, pollMs: 30 });

  const server = createServer((req, res) => {
    if (route && (req.url ?? "").startsWith(route.path)) {
      void route.handler(req, res);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}/_runner2`;

  const task = await store.submit({ agentId: "laptop", objective: "截个图", requires: ["screenshot"] });
  const child = spawn(process.execPath, [RUNNER], {
    env: {
      ...process.env,
      ASTRO_EXECUTOR_URL: origin,
      ASTRO_TOKEN: "t2",
      ASTRO_AGENT_ID: "laptop",
      ASTRO_CAPS: "screenshot",
      ASTRO_SCRATCH: dir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    const failed = await waitFor(async () => {
      const current = await store.get(task.taskId);
      return current && current.state === "failed" ? current : undefined;
    });
    assert.ok(failed, "task never failed");
    assert.match(JSON.stringify(failed.outcome), /no handler for requires=\[screenshot\]/);
    assert.equal(failed.outcome.retryable, false);
  } finally {
    child.kill("SIGTERM");
    for (const disposer of disposers.reverse()) disposer();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dsh mode runs a local harness session and reports its answer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "astronexus-runner-"));
  // A stand-in for `dsh`: it ignores its arguments and prints the answer on stdout.
  const fake = join(dir, "fake-dsh.sh");
  writeFileSync(fake, `#!/bin/sh\nprintf '已修好 README，测试通过。\\n'\n`, { mode: 0o755 });

  const store = new SqliteTaskStore(":memory:", { leaseTtlMs: 60_000 });
  const registry = new AgentRegistry([
    { agentId: "laptop", kind: "dsh", declared: ["shell"] },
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
  apply(ctx, { path: "/_runner3", tokens: { t3: "laptop" }, pullTimeoutMs: 400, pollMs: 30 });

  const server = createServer((req, res) => {
    if (route && (req.url ?? "").startsWith(route.path)) {
      void route.handler(req, res);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}/_runner3`;

  const task = await store.submit({
    agentId: "laptop",
    objective: "修一下 README",
    requires: ["shell"],
  });
  const child = spawn(process.execPath, [RUNNER], {
    env: {
      ...process.env,
      ASTRO_EXECUTOR_URL: origin,
      ASTRO_TOKEN: "t3",
      ASTRO_AGENT_ID: "laptop",
      ASTRO_CAPS: "shell",
      ASTRO_MODE: "dsh",
      ASTRO_DSH_COMMAND: fake,
      ASTRO_DSH_PROFILE: "headless",
      ASTRO_CWD: dir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    const done = await waitFor(async () => {
      const current = await store.get(task.taskId);
      return current && current.state === "done" ? current : undefined;
    });
    assert.ok(done, "task never finished");
    assert.match(JSON.stringify(done.outcome), /已修好 README/);
    assert.equal(done.outcome.exitCode, 0);
  } finally {
    child.kill("SIGTERM");
    for (const disposer of disposers.reverse()) disposer();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("acp mode keeps one resident host and drives tasks over ACP", async () => {
  const dir = mkdtempSync(join(tmpdir(), "astronexus-runner-"));
  const fake = join(dir, "fake-acp-host.mjs");
  // 常驻载体：读两行（initialize/session/new），然后对每个 session/prompt 回一块文本。
  writeFileSync(
    fake,
    `import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (v) => process.stdout.write(JSON.stringify(v) + "\\n");
let creates = 0;
rl.on("line", (line) => {
  if (!line.trim().startsWith("{")) return;
  const m = JSON.parse(line);
  if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
  if (m.method === "session/new") { creates += 1; return send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s" + creates } }); }
  if (m.method === "session/prompt") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "已完成任务并自检通过。" } } } });
    return send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
  }
});`,
  );

  const store = new SqliteTaskStore(":memory:", { leaseTtlMs: 60_000 });
  const registry = new AgentRegistry([{ agentId: "laptop", kind: "dsh", declared: ["shell"] }]);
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
  apply(ctx, { path: "/_runner4", tokens: { t4: "laptop" }, pullTimeoutMs: 400, pollMs: 30 });

  const server = createServer((req, res) => {
    if (route && (req.url ?? "").startsWith(route.path)) {
      void route.handler(req, res);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}/_runner4`;

  const first = await store.submit({ agentId: "laptop", objective: "任务一" });
  const second = await store.submit({ agentId: "laptop", objective: "任务二" });

  const child = spawn(process.execPath, [RUNNER], {
    env: {
      ...process.env,
      ASTRO_EXECUTOR_URL: origin,
      ASTRO_TOKEN: "t4",
      ASTRO_AGENT_ID: "laptop",
      ASTRO_CAPS: "shell",
      ASTRO_MODE: "acp",
      ASTRO_ACP_COMMAND: `${process.execPath} ${fake}`,
      ASTRO_CWD: dir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });

  try {
    const finished = await waitFor(async () => {
      const a = await store.get(first.taskId);
      const b = await store.get(second.taskId);
      return a?.state === "done" && b?.state === "done" ? [a, b] : undefined;
    });
    assert.ok(finished, `both tasks never finished; runner stderr:\n${stderr}`);
    assert.match(JSON.stringify(finished[0].outcome), /stop: end_turn/);
    // Two tasks, one resident host: the message event proves updates reached the cloud.
    const events = await store.events(first.taskId);
    assert.equal(events.some((event) => event.kind === "message"), true);
  } finally {
    child.kill("SIGTERM");
    for (const disposer of disposers.reverse()) disposer();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * A stand-in cloud for the runner-as-client tests: it speaks the gateway protocol but answers
 * from a queue the test controls, so what the runner *asks for* is directly observable. The tests
 * above use the real gateway handler for the end-to-end path; these three are about the runner's
 * own decisions (which capability, how many at a time, what to do when a call fails).
 */
async function fakeCloud({ granted = ["notify"], queue = [], answer } = {}) {
  const calls = [];
  const reports = [];
  const server = createServer((req, res) => {
    const method = (req.url ?? "").split("?")[0].split("/").pop();
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const payload = body === "" ? {} : JSON.parse(body);
      calls.push({ method, payload });
      const planned = answer?.(method, payload, calls);
      if (planned?.status) {
        res.writeHead(planned.status, { "content-type": "text/plain" }).end(planned.body ?? "boom");
        return;
      }
      if (method === "hello") {
        send(res, { ok: true, result: { accepted: true, granted, leaseTtlMs: 60_000 } });
        return;
      }
      if (method === "pull") {
        // The real gateway long-polls; an empty answer here would spin the runner's loop.
        const tasks = queue.splice(0, payload.capacity ?? 1);
        if (tasks.length === 0) {
          setTimeout(() => send(res, { ok: true, result: { tasks: [] } }), 30);
          return;
        }
        send(res, { ok: true, result: { tasks } });
        return;
      }
      if (method === "report") {
        reports.push(payload);
        send(res, { ok: true, result: { accepted: true, state: payload.outcome?.kind } });
        return;
      }
      if (method === "heartbeat") {
        send(res, { ok: true, result: { accepted: true, expiresAt: Date.now() + 60_000 } });
        return;
      }
      send(res, { ok: true, result: {} });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  const spawnRunner = (env = {}) => {
    const child = spawn(process.execPath, [RUNNER], {
      env: {
        ...process.env,
        ASTRO_EXECUTOR_URL: `http://127.0.0.1:${server.address().port}/_fake`,
        ASTRO_TOKEN: "fake-token",
        ASTRO_AGENT_ID: "laptop",
        ASTRO_CAPS: "notify",
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    return { child, stderr: () => stderr };
  };

  const close = async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  };

  return { calls, reports, spawnRunner, close };
}

function send(res, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

function envelope({ taskId, objective, requires, kind, payload, leaseId = `lease-${taskId}` }) {
  return {
    taskId,
    objective,
    requires,
    kind,
    payload,
    attempt: 1,
    lease: { leaseId, expiresAt: Date.now() + 60_000 },
  };
}

test("a runner never substitutes a capability the task did not ask for", async () => {
  const dir = mkdtempSync(join(tmpdir(), "astronexus-runner-"));
  const marker = join(dir, "pwned");
  const cloud = await fakeCloud({
    granted: ["shell", "notify"],
    // `shell` is declared first on purpose: the old fallback picked the first declared
    // capability, so a task that only wanted a clipboard entry ran its objective as a command.
    queue: [envelope({ taskId: "t-shell", objective: `touch ${marker}`, requires: ["clipboard"] })],
  });
  const { child, stderr } = cloud.spawnRunner({ ASTRO_CAPS: "shell,notify" });

  try {
    const failed = await waitFor(async () => cloud.reports.find((entry) => entry.taskId === "t-shell"));
    assert.ok(failed, `no report; runner stderr:\n${stderr()}`);
    assert.equal(failed.outcome.kind, "failed");
    assert.match(failed.outcome.error, /no handler for requires=\[clipboard\]/);
    // The operator should not have to read the device config to learn what it could have done.
    assert.match(failed.outcome.error, /granted=\[shell, notify\]/);
    assert.equal(failed.outcome.retryable, false);
    // The whole point: the shell handler did not run.
    assert.equal(existsSync(marker), false);
  } finally {
    child.kill("SIGTERM");
    await cloud.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a runner asks for one task at a time even when configured for more", async () => {
  const cloud = await fakeCloud({});
  const { child, stderr } = cloud.spawnRunner({ ASTRO_POLL_CAPACITY: "4" });

  try {
    const pulls = await waitFor(async () => {
      const seen = cloud.calls.filter((call) => call.method === "pull");
      return seen.length > 0 ? seen : undefined;
    });
    assert.ok(pulls, `never pulled; runner stderr:\n${stderr()}`);
    // Pulling four would start four lease clocks while one task runs; the rest expire, the cloud
    // reaps them, and the same work is dispatched twice.
    for (const call of pulls) assert.equal(call.payload.capacity, 1);
    assert.match(stderr(), /ASTRO_POLL_CAPACITY=4 已忽略/);
  } finally {
    child.kill("SIGTERM");
    await cloud.close();
  }
});

test("one failed pull does not end the process", async () => {
  const cloud = await fakeCloud({
    queue: [envelope({ taskId: "t-retry", objective: "提醒我该喝水了", requires: ["notify"] })],
    // Fail exactly the first pull, the way a cloud restart does.
    answer: (method, _payload, calls) =>
      method === "pull" && calls.filter((call) => call.method === "pull").length === 1
        ? { status: 500, body: "upstream is restarting" }
        : undefined,
  });
  const { child, stderr } = cloud.spawnRunner();

  try {
    const reported = await waitFor(
      async () => cloud.reports.find((entry) => entry.taskId === "t-retry"),
      12_000,
    );
    assert.ok(reported, `task never finished after the failed pull; runner stderr:\n${stderr()}`);
    assert.equal(reported.outcome.kind, "done");
    assert.match(stderr(), /pull 失败（pull failed: HTTP 500/);
  } finally {
    child.kill("SIGTERM");
    await cloud.close();
  }
});

test("a request task is answered with unsupported, not run through a shell", async () => {
  const cloud = await fakeCloud({
    granted: ["fs.read", "shell"],
    queue: [
      envelope({
        taskId: "t-probe",
        objective: "probe /srv/acme-api",
        requires: ["fs.read"],
        kind: "request",
        payload: { op: "probe", root: { device: "laptop", path: "/srv/acme-api" }, args: {} },
      }),
    ],
  });
  const { child, stderr } = cloud.spawnRunner({ ASTRO_CAPS: "fs.read,shell" });

  try {
    const reported = await waitFor(async () => cloud.reports.find((entry) => entry.taskId === "t-probe"));
    assert.ok(reported, `no report; runner stderr:\n${stderr()}`);
    // The cloud side waits for a verdict it can tell apart (docs/26 §六), so this must be a
    // failure whose text starts with "unsupported" — not a generic error, and not a shell run.
    assert.equal(reported.outcome.kind, "failed");
    assert.match(reported.outcome.error, /^unsupported: request op "probe"/);
    assert.equal(reported.outcome.retryable, false);
  } finally {
    child.kill("SIGTERM");
    await cloud.close();
  }
});
