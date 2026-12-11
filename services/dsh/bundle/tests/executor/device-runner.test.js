import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
