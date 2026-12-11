import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { AgentRegistry } from "@astronexus/dsh-domain/executor/registry.ts";
import { SqliteTaskStore } from "@astronexus/dsh-domain/executor/sqlite-store.ts";
import { apply } from "@astronexus/dsh-plugin-gateway/acp";

/** A stand-in for `dsh --profile acp`: same wire methods, one tool call, one long sentence. */
const FAKE_ACP = `
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin });
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");

rl.on("line", (line) => {
  if (!line.trim().startsWith("{")) return;
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentInfo: { name: "fake", version: "0.0.1" } } });
    return;
  }
  if (message.method === "session/new") {
    send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "s1" } });
    return;
  }
  if (message.method === "session/prompt") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", title: "fs.read" } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "我已经定位到 store 里的租约分支，正在补一个用例。" } } } });
    send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
    return;
  }
  if (message.method) {
    send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "unsupported" } });
  }
});
`;

async function waitFor(check, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) return undefined;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test("the acp transport drains one task through a session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "acp-fake-"));
  const fake = join(dir, "fake-acp.mjs");
  writeFileSync(fake, FAKE_ACP);

  const store = new SqliteTaskStore(":memory:", { leaseTtlMs: 60_000 });
  const registry = new AgentRegistry([{ agentId: "pc", declared: ["shell"] }]);
  const disposers = [];
  const ctx = {
    astronexusGateway: { tasks: store, agents: registry, leaseTtlMs: 60_000 },
    effect(fn) {
      const disposer = fn();
      if (typeof disposer === "function") disposers.push(disposer);
    },
  };

  try {
    const task = await store.submit({ agentId: "pc", objective: "改一下 README" });
    apply(ctx, {
      agents: [{ agentId: "pc", command: [process.execPath, fake], cwd: "/workspace" }],
      pollMs: 20,
      idleExitMs: 2000,
    });

    const done = await waitFor(async () => {
      const current = await store.get(task.taskId);
      return current && current.state === "done" ? current : undefined;
    });
    assert.ok(done, "task never reached done");
    assert.deepEqual(done.outcome, { kind: "done", summary: "stop: end_turn" });
    assert.equal(done.attempts, 1);

    // Updates arrive as per-chunk notifications; they must be stored before the report lands.
    const events = await store.events(task.taskId);
    assert.equal(events.some((event) => event.kind === "tool-call"), true);
    assert.equal(events.some((event) => event.kind === "message"), true);

    const log = await store.readLog(task.taskId);
    assert.equal(log.some((entry) => entry.kind === "progress"), true);
  } finally {
    for (const disposer of disposers.reverse()) disposer();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a machine that is not a configured dsh executor is skipped", async () => {
  const store = new SqliteTaskStore(":memory:");
  const registry = new AgentRegistry([{ agentId: "phone", kind: "device" }]);
  const disposers = [];
  const ctx = {
    astronexusGateway: { tasks: store, agents: registry, leaseTtlMs: 60_000 },
    effect(fn) {
      const disposer = fn();
      if (typeof disposer === "function") disposers.push(disposer);
    },
  };
  try {
    apply(ctx, { agents: [{ agentId: "phone", command: [process.execPath, "-e", "process.exit(0)"] }] });
    const task = await store.submit({ agentId: "phone", objective: "没人会做" });
    await new Promise((resolve) => setTimeout(resolve, 80));
    // The transport bails out before spawning anything, so the task stays pending.
    assert.equal((await store.get(task.taskId))?.state, "pending");
  } finally {
    for (const disposer of disposers.reverse()) disposer();
    await store.close();
  }
});
