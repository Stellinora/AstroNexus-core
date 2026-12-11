import assert from "node:assert/strict";
import { test } from "node:test";

import { apply } from "@astronexus/dsh-plugin-orchestrate";
import { apply as applyGateway } from "@astronexus/dsh-plugin-gateway";

function createContext({ approval, extraServices } = {}) {
  const disposers = [];
  const services = new Map();
  if (approval) services.set("approval", approval);
  for (const [name, value] of Object.entries(extraServices ?? {})) services.set(name, value);
  const ctx = {
    services,
    specs: [],
    defs: new Map(),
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
    provide(service, value) {
      services.set(service, value);
      return () => services.delete(service);
    },
    get(service) {
      return services.get(service);
    },
    effect(fn) {
      const disposer = fn();
      if (typeof disposer === "function") disposers.push(disposer);
    },
    dispose() {
      for (const disposer of disposers.reverse()) disposer();
    },
  };
  return ctx;
}

function boot(options = {}) {
  const ctx = createContext(options);
  const connection = {
    dbPath: ":memory:",
    agents: [
      { agentId: "pc-dev", declared: ["shell", "fs.write", "git"], label: "开发机" },
      // Devices start offline until they announce themselves; mark it online as a hello would.
      { agentId: "phone", kind: "device", declared: ["notify", "clipboard"], online: true },
    ],
    ...options.connection,
  };
  // gateway 先装，orchestrate 注入它提供的 astronexusGateway。
  applyGateway(ctx, connection);
  apply(ctx, { ...options.config });
  return ctx;
}

function tool(ctx, name) {
  const definition = ctx.defs.get(name);
  assert.ok(definition, `tool ${name} was not registered`);
  return definition;
}

test("orchestrate registers its tools, service, and roster context", () => {
  const ctx = boot();
  try {
    assert.deepEqual([...ctx.defs.keys()].sort(), [
      "agent_cancel",
      "agent_delegate",
      "agent_list",
      "agent_status",
    ]);
    const service = ctx.get("astronexusGateway");
    assert.ok(service?.tasks);
    assert.ok(service?.agents);

    const spec = ctx.specs.find((item) => item.name === "astronexus-agents");
    assert.ok(spec);
    const roster = spec.text();
    assert.match(roster, /pc-dev \[dsh, online\] shell, fs\.write, git/);
    assert.match(roster, /phone \[device, online\] notify, clipboard/);
  } finally {
    ctx.dispose();
  }
});

test("delegate creates a pending task and status reads it back", async () => {
  const ctx = boot();
  try {
    const delegated = await tool(ctx, "agent_delegate").execute(
      { agentId: "phone", objective: "给我发个通知", requires: ["notify"] },
      { agent: { id: "a" }, callId: "c1" },
    );
    assert.equal(delegated.agentId, "phone");
    assert.equal(delegated.state, "pending");

    const status = await tool(ctx, "agent_status").execute({ taskId: delegated.taskId }, {});
    assert.equal(status.state, "pending");
    assert.equal(status.attempts, 0);
    assert.deepEqual(status.log, []);
    assert.equal(status.outcome, "");
  } finally {
    ctx.dispose();
  }
});

test("delegate routes by capability and refuses what no executor can do", async () => {
  // Routing is what is under test here, so let the high-risk gate pass.
  const ctx = boot({ approval: { async request() { return "allowed-once"; } } });
  try {
    const routed = await tool(ctx, "agent_delegate").execute(
      { objective: "跑一遍测试", requires: ["shell"] },
      {},
    );
    assert.equal(routed.agentId, "pc-dev");

    await assert.rejects(
      () => tool(ctx, "agent_delegate").execute({ objective: "跑 LLVM", requires: ["gpu"] }, {}),
      /no online executor satisfies: gpu/,
    );
    await assert.rejects(
      () =>
        tool(ctx, "agent_delegate").execute(
          { objective: "发通知", agentId: "pc-dev", requires: ["notify"] },
          {},
        ),
      /executor pc-dev lacks: notify/,
    );
  } finally {
    ctx.dispose();
  }
});

test("high-risk requirements ask for approval and are blocked when denied", async () => {
  const asked = [];
  const ctx = boot({
    approval: {
      async request(request) {
        asked.push(request.reason);
        return "rejected";
      },
    },
  });
  try {
    await assert.rejects(
      () =>
        tool(ctx, "agent_delegate").execute(
          { objective: "删掉临时目录", agentId: "pc-dev", requires: ["shell"] },
          { callId: "c9" },
        ),
      /delegation rejected: rejected/,
    );
    assert.equal(asked.length, 1);
    assert.match(asked[0], /pc-dev/);
    assert.match(asked[0], /shell\(high\)/);
  } finally {
    ctx.dispose();
  }
});

test("an approved high-risk delegation goes through", async () => {
  const ctx = boot({ approval: { async request() { return "allowed-once"; } } });
  try {
    const delegated = await tool(ctx, "agent_delegate").execute(
      { objective: "重装依赖", agentId: "pc-dev", requires: ["shell"] },
      {},
    );
    assert.equal(delegated.state, "pending");
  } finally {
    ctx.dispose();
  }
});

test("high-risk delegation without an approval service fails closed", async () => {
  const ctx = boot();
  try {
    await assert.rejects(
      () =>
        tool(ctx, "agent_delegate").execute(
          { objective: "改文件", agentId: "pc-dev", requires: ["fs.write"] },
          {},
        ),
      /fail-closed: this profile mounts no approval service/,
    );
  } finally {
    ctx.dispose();
  }
});

test("omitting requires does not bypass the approval gate", async () => {
  // requires 是路由提示，不是安全边界：省略它，这台执行器照样能跑 shell。
  // 门控必须读 effective（它能做什么），否则「不说要 shell」就等于「免审批」。
  const ctx = boot();
  try {
    await assert.rejects(
      () =>
        tool(ctx, "agent_delegate").execute(
          { agentId: "pc-dev", objective: "无需声明能力的任务" },
          { agent: { id: "a" }, callId: "c1" },
        ),
      /fail-closed/,
    );
  } finally {
    ctx.dispose();
  }
});

test("a trusted executor delegates its high-risk capabilities without approval", async () => {
  const ctx = boot({
    // agents 归 gateway 了，所以走 connection 而不是 orchestrate 的 config
    connection: {
      agents: [{ agentId: "pc-dev", kind: "dsh", declared: ["shell"], trusted: true }],
    },
  });
  try {
    const task = await tool(ctx, "agent_delegate").execute(
      { agentId: "pc-dev", objective: "在本机跑一条命令" },
      { agent: { id: "a" }, callId: "c1" },
    );
    assert.equal(task.state, "pending");
  } finally {
    ctx.dispose();
  }
});

test("low-risk delegation needs no approval", async () => {
  let asked = 0;
  const ctx = boot({
    approval: {
      async request() {
        asked += 1;
        return "rejected";
      },
    },
  });
  try {
    const delegated = await tool(ctx, "agent_delegate").execute(
      { objective: "发个通知", agentId: "phone", requires: ["notify"] },
      {},
    );
    assert.equal(delegated.state, "pending");
    assert.equal(asked, 0);
  } finally {
    ctx.dispose();
  }
});

test("cancel moves a task to cancelled and list reports capabilities", async () => {
  const ctx = boot();
  try {
    const delegated = await tool(ctx, "agent_delegate").execute(
      { objective: "发通知", agentId: "phone" },
      {},
    );
    const cancelled = await tool(ctx, "agent_cancel").execute(
      { taskId: delegated.taskId, reason: "不用了" },
      {},
    );
    assert.equal(cancelled.state, "cancelled");

    const listed = await tool(ctx, "agent_list").execute({}, {});
    assert.deepEqual(
      listed.agents.map((agent) => agent.agentId),
      ["pc-dev", "phone"],
    );
    assert.deepEqual(listed.agents[1].capabilities, ["notify", "clipboard"]);

    await assert.rejects(
      () => tool(ctx, "agent_status").execute({ taskId: "nope" }, {}),
      /task not found/,
    );
  } finally {
    ctx.dispose();
  }
});

test("delegate replays a live dedupe key instead of queueing twice", async () => {
  const ctx = boot();
  try {
    const first = await tool(ctx, "agent_delegate").execute(
      { objective: "跑一遍测试", agentId: "phone", dedupeKey: "tests" },
      {},
    );
    const replay = await tool(ctx, "agent_delegate").execute(
      { objective: "跑一遍测试（重复）", agentId: "phone", dedupeKey: "tests" },
      {},
    );
    assert.equal(replay.taskId, first.taskId);

    // Once it reaches a terminal state the key frees up again.
    await tool(ctx, "agent_cancel").execute({ taskId: first.taskId, reason: "换任务" }, {});
    const next = await tool(ctx, "agent_delegate").execute(
      { objective: "跑一遍测试", agentId: "phone", dedupeKey: "tests" },
      {},
    );
    assert.notEqual(next.taskId, first.taskId);
  } finally {
    ctx.dispose();
  }
});

test("delegate prefixes the objective with a bounded memory brief", async () => {
  const ctx = boot({
    extraServices: {
      astronexusMemory: {
        boot: () => ({ text: "Known long-term memory:\n- [fact] 部署端口是 3080" }),
        searchSync: () => [
          {
            experience: {
              experienceId: "e1",
              lifecycle: "active",
              confidence: 0.8,
              situation: "部署后端口冲突",
              lesson: "先确认旧实例已停止",
              action: "查端口占用",
            },
            score: 1,
          },
        ],
      },
    },
  });
  try {
    const delegated = await tool(ctx, "agent_delegate").execute(
      { objective: "重新部署服务", agentId: "phone" },
      {},
    );
    const stored = await ctx.get("astronexusGateway").tasks.get(delegated.taskId);
    assert.match(stored.objective, /重新部署服务/);
    assert.match(stored.objective, /部署端口是 3080/);
    assert.match(stored.objective, /先确认旧实例已停止/);
    assert.match(stored.objective, /执行器无权访问/);
  } finally {
    ctx.dispose();
  }
});

test("delegate leaves the objective untouched without a memory service", async () => {
  const ctx = boot();
  try {
    const delegated = await tool(ctx, "agent_delegate").execute(
      { objective: "  原样任务  ", agentId: "phone" },
      {},
    );
    const stored = await ctx.get("astronexusGateway").tasks.get(delegated.taskId);
    assert.equal(stored.objective, "原样任务");
  } finally {
    ctx.dispose();
  }
});
