import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { apply as applyGateway } from "@astronexus/dsh-plugin-gateway";
import { apply as applyOrchestrate } from "@astronexus/dsh-plugin-orchestrate";

const TOKEN = "loop-token";
const PATH = "/_astronexus/loop";

/**
 * The whole non-Android chain in one process: the orchestrator's own tool creates a task, a
 * stand-in phone speaks the device protocol over real HTTP, and the orchestrator reads the
 * result back through its own status tool.
 */
test("delegate → device pull → report → status, over real HTTP", async () => {
  const dir = mkdtempSync(join(tmpdir(), "astronexus-loop-"));
  const disposers = [];
  const services = new Map();
  let route;
  const ctx = {
    services,
    defs: new Map(),
    specs: [],
    systemPrompt: {
      context(spec) {
        ctx.specs.push(spec);
        return () => {};
      },
    },
    tools: {
      register(definition) {
        ctx.defs.set(definition.name, definition);
        return () => ctx.defs.delete(definition.name);
      },
    },
    webServer: {
      register(registration) {
        route = registration;
        return () => {};
      },
    },
    provide(name, value) {
      services.set(name, value);
      ctx[name] = value;
      return () => {
        services.delete(name);
        delete ctx[name];
      };
    },
    get(name) {
      return services.get(name);
    },
    effect(fn) {
      const disposer = fn();
      if (typeof disposer === "function") disposers.push(disposer);
    },
  };

  const server = createServer((req, res) => {
    const pathname = (req.url ?? "").split("?")[0];
    if (route && pathname.startsWith(route.path)) {
      void route.handler(req, res);
      return;
    }
    res.writeHead(404).end();
  });

  try {
    // gateway 先装：orchestrate 注入 astronexusGateway，真实宿主里由 inject 保证顺序，
    // 测试里没有那套调度，所以要按依赖顺序手动装。
    applyGateway(ctx, {
      dbPath: join(dir, "memory.db"),
      agents: [
        // A device starts offline; the hello below is what makes it routable.
        { agentId: "phone", kind: "device", declared: ["notify"], allow: ["notify"] },
      ],
      path: PATH,
      tokens: { [TOKEN]: "phone" },
      pullTimeoutMs: 300,
      pollMs: 20,
    });
    applyOrchestrate(ctx, { reapIntervalMs: 60_000 });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${server.address().port}${PATH}`;
    const call = async (method, body = {}) => {
      const response = await fetch(`${origin}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify(body),
      });
      return response.json();
    };

    // Before the hello the device is not a routing candidate at all.
    await assert.rejects(
      () => ctx.defs.get("agent_delegate").execute({ objective: "发通知" }, {}),
      /no online executor/,
    );

    const hello = await call("hello", { agentId: "phone", declared: ["notify"] });
    assert.deepEqual(hello.result.granted, ["notify"]);

    const delegated = await ctx.defs.get("agent_delegate").execute(
      { agentId: "phone", objective: "给我发个通知", requires: ["notify"] },
      {},
    );
    assert.equal(delegated.state, "pending");

    const pulled = await call("pull", { capacity: 1 });
    const envelope = pulled.result.tasks[0];
    assert.equal(envelope.taskId, delegated.taskId);
    assert.equal(envelope.objective, "给我发个通知");

    await call("event", {
      taskId: envelope.taskId,
      leaseId: envelope.lease.leaseId,
      seq: 1,
      at: Date.now(),
      kind: "progress",
      payload: { text: "已经调用通知接口" },
    });
    const reported = await call("report", {
      taskId: envelope.taskId,
      leaseId: envelope.lease.leaseId,
      outcome: { kind: "done", summary: "通知已发出" },
    });
    assert.equal(reported.result.state, "done");

    const status = await ctx.defs.get("agent_status").execute({ taskId: delegated.taskId }, {});
    assert.equal(status.state, "done");
    assert.equal(status.attempts, 1);
    assert.match(status.outcome, /通知已发出/);
    // The progress event became a rolling-log line without the device sending a log frame.
    assert.deepEqual(status.log, ["progress: 已经调用通知接口"]);

    const listed = await ctx.defs.get("agent_list").execute({}, {});
    assert.equal(listed.agents[0].online, true);
    assert.equal(listed.agents[0].lastSeenAt > 0, true);
  } finally {
    for (const disposer of disposers.reverse()) disposer();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});
