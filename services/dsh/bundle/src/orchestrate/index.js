import { homedir } from "node:os";
import { join } from "node:path";

import { selectExperienceForInjection } from "@astronexus/dsh-domain/experience/inject.ts";
import { capabilityRisk, highRiskCapabilities, satisfies } from "@astronexus/dsh-domain/executor/capabilities.ts";
import { AgentRegistry } from "@astronexus/dsh-domain/executor/registry.ts";
import { SqliteTaskStore } from "@astronexus/dsh-domain/executor/sqlite-store.ts";

export const name = "astronexus-orchestrate";
export const inject = ["systemPrompt", "tools"];

const TEXT_BLOCK = "text";

export function apply(ctx, config = {}) {
  const home = process.env.DSH_HOME || join(homedir(), ".dsh");
  const dbPath = config.dbPath || join(home, "memory", "memory.db");
  const leaseTtlMs = Number(config.leaseTtlMs ?? 5 * 60 * 1000);
  const reapIntervalMs = Number(config.reapIntervalMs ?? 15_000);
  const staleAfterMs = Number(config.staleAfterMs ?? 5 * 60 * 1000);
  const projectId = config.projectId ?? null;
  const log = (...args) => {
    if (config.debug === true) console.error("[astronexus-orchestrate]", ...args);
  };

  const store = new SqliteTaskStore(dbPath, { leaseTtlMs });
  const registry = new AgentRegistry(config.agents ?? [], { leaseTtlMs });
  const approval = readService(ctx, "approval");
  const memory = readService(ctx, "astronexusMemory");
  const injectMemory = config.injectMemory !== false;

  // One shared handle for the transport plugins (docs/20 §十一). Only this plugin owns the
  // store, so the queue keeps a single writer.
  const service = {
    tasks: store,
    agents: registry,
    leaseTtlMs,
  };
  ctx.effect(() => ctx.provide("astronexus", service));

  ctx.effect(() =>
    ctx.systemPrompt.context({
      name: "astronexus-agents",
      order: 1220,
      required: false,
      text: () => renderRoster(registry),
    }),
  );

  ctx.effect(() =>
    ctx.tools.register(
      agentDelegateTool({ store, registry, approval, projectId, memory, injectMemory }),
    ),
  );
  ctx.effect(() => ctx.tools.register(agentStatusTool(store)));
  ctx.effect(() => ctx.tools.register(agentCancelTool(store)));
  ctx.effect(() => ctx.tools.register(agentListTool(registry)));

  // Registered before the timer so it unwinds last: clear the interval, then close the store.
  ctx.effect(() => () => {
    store.close().catch(() => {});
  });

  const timer = setInterval(() => {
    const now = Date.now();
    // Stale devices stop being routing candidates in the same pass that reclaims their leases.
    const dropped = registry.expireStale(now, staleAfterMs);
    if (dropped.length > 0) log("offline:", dropped.map((agent) => agent.agentId).join(","));
    store.reapExpired(now).then(
      (reaped) => {
        if (reaped.length > 0) log("reaped", reaped.length);
      },
      (error) => log("reap error", error && error.message ? error.message : error),
    );
  }, reapIntervalMs);
  if (typeof timer.unref === "function") timer.unref();

  ctx.effect(() => () => clearInterval(timer));
}

/**
 * Read an optional service without making it a hard `inject`, so this plugin still mounts in a
 * profile that omits the approval chain. Missing approval is handled fail-closed at use time.
 * @param ctx - plugin context.
 * @param service - service name.
 * @returns the service or undefined.
 */
function readService(ctx, service) {
  try {
    if (typeof ctx.get === "function") return ctx.get(service);
    return ctx[service];
  } catch {
    return undefined;
  }
}

function agentDelegateTool({ store, registry, approval, projectId, memory, injectMemory }) {
  return {
    name: "agent_delegate",
    description:
      "Hand one self-contained task to an executor machine (a PC or a phone) and return a task id immediately. " +
      "Use it only when the side effect must happen on that machine; doing the work here is cheaper and keeps your own memory loop intact. " +
      "The objective must be self-contained: the executor has no memory access.",
    parameters: {
      type: "object",
      properties: {
        agentId: { type: "string", description: "Target executor; omit to route by requires." },
        objective: { type: "string", description: "Self-contained brief, including any context the executor needs." },
        requires: {
          type: "array",
          items: { type: "string" },
          description: "Capabilities the target must have, e.g. shell, fs.write, notify.",
        },
        dedupeKey: { type: "string", description: "At most one active task per key." },
        deadlineAt: { type: "number", description: "Unix ms after which the task fails." },
        maxAttempts: { type: "number", description: "Retry budget, default 3." },
      },
      required: ["objective"],
      additionalProperties: false,
    },
    output: {
      schema: objectSchema(
        {
          taskId: { type: "string" },
          agentId: { type: "string" },
          state: { type: "string" },
          requires: { type: "array", items: { type: "string" } },
        },
        ["taskId", "agentId", "state", "requires"],
      ),
      render: (_args, value) => renderValue(value),
    },
    execute: async (args, exec) => {
      const requires = Array.isArray(args.requires) ? args.requires.map(String) : [];
      const target = pickAgent(registry, args.agentId, requires);
      if (!target) {
        throw new Error(
          requires.length === 0
            ? "no online executor is configured"
            : `no online executor satisfies: ${requires.join(", ")}`,
        );
      }
      // 门控看「这台执行器能做什么」，不看调用方声明了什么：
      // requires 只是路由约束，省略它不该变成绕过审批的办法。
      const granted = registry.effective(target.agentId);
      const risky = target.trusted ? [] : highRiskCapabilities(granted);
      if (risky.length > 0) {
        await requireApproval(approval, exec, target.agentId, risky);
      }

      const objective = String(args.objective ?? "").trim();
      const briefed =
        injectMemory === false ? objective : buildDelegationBrief(memory, objective, projectId);

      const task = await store.submit({
        agentId: target.agentId,
        objective: briefed,
        requires,
        ...(args.dedupeKey ? { dedupeKey: String(args.dedupeKey) } : {}),
        ...(args.deadlineAt ? { deadlineAt: Number(args.deadlineAt) } : {}),
        ...(args.maxAttempts ? { maxAttempts: Number(args.maxAttempts) } : {}),
        origin: "agent",
        projectId,
      });
      return {
        taskId: task.taskId,
        agentId: task.agentId,
        state: task.state,
        requires: [...task.requires],
      };
    },
  };
}

function agentStatusTool(store) {
  return {
    name: "agent_status",
    description:
      "Read one task: state, attempt count, outcome, the executor's rolling log, and the tail of its event stream.",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        logLimit: { type: "number", description: "Log lines to return, default 5." },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
    output: {
      schema: objectSchema(
        {
          taskId: { type: "string" },
          agentId: { type: "string" },
          state: { type: "string" },
          attempts: { type: "number" },
          outcome: { type: "string" },
          log: { type: "array", items: { type: "string" } },
          events: { type: "array", items: { type: "string" } },
        },
        ["taskId", "agentId", "state", "attempts", "outcome", "log", "events"],
      ),
      render: (_args, value) => renderValue(value),
    },
    execute: async (args) => {
      const taskId = String(args.taskId ?? "");
      const task = await store.get(taskId);
      if (!task) throw new Error(`task not found: ${taskId}`);
      const logLimit = Math.min(Math.max(Number(args.logLimit ?? 5), 1), 20);
      const log = await store.readLog(taskId, logLimit);
      const events = await store.events(taskId);
      return {
        taskId: task.taskId,
        agentId: task.agentId,
        state: task.state,
        attempts: task.attempts,
        outcome: task.outcome === null ? "" : JSON.stringify(task.outcome),
        log: log.map((entry) => `${entry.kind}: ${entry.text}`),
        events: events
          .slice(-3)
          .map((event) => `${event.kind}#${event.seq}`),
      };
    },
  };
}

function agentCancelTool(store) {
  return {
    name: "agent_cancel",
    description: "Cancel a pending or running task. The executor keeps running unless it also honours the cancellation.",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        reason: { type: "string" },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
    output: {
      schema: objectSchema(
        { taskId: { type: "string" }, state: { type: "string" } },
        ["taskId", "state"],
      ),
      render: (_args, value) => renderValue(value),
    },
    execute: async (args) => {
      const task = await store.cancel(
        String(args.taskId ?? ""),
        String(args.reason ?? "cancelled by the orchestrator"),
        Date.now(),
      );
      return { taskId: task.taskId, state: task.state };
    },
  };
}

function agentListTool(registry) {
  return {
    name: "agent_list",
    description:
      "List the configured executors with their granted capabilities. Delegate only to these ids.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    output: {
      schema: objectSchema(
        {
          agents: {
            type: "array",
            items: objectSchema(
              {
                agentId: { type: "string" },
                kind: { type: "string" },
                label: { type: "string" },
                online: { type: "boolean" },
                lastSeenAt: { type: "number" },
                capabilities: { type: "array", items: { type: "string" } },
              },
              ["agentId", "kind", "label", "online", "lastSeenAt", "capabilities"],
            ),
          },
        },
        ["agents"],
      ),
      render: (_args, value) => renderValue(value),
    },
    execute: async () => ({
      agents: registry.list().map((agent) => ({
        agentId: agent.agentId,
        kind: agent.kind,
        label: agent.label,
        online: agent.online,
        lastSeenAt: agent.lastSeenAt ?? 0,
        capabilities: [...registry.effective(agent.agentId)],
      })),
    }),
  };
}

function pickAgent(registry, requested, requires) {
  if (requested) {
    const agent = registry.get(String(requested));
    if (!agent) throw new Error(`unknown executor: ${requested}`);
    if (!agent.online) throw new Error(`executor is offline: ${agent.agentId}`);
    if (!satisfies(registry.effective(agent.agentId), requires)) {
      throw new Error(
        `executor ${agent.agentId} lacks: ${requires
          .filter((item) => !registry.effective(agent.agentId).includes(item))
          .join(", ")}`,
      );
    }
    return agent;
  }
  return registry.candidates(requires)[0];
}

async function requireApproval(approval, exec, agentId, risky) {
  const detail = risky
    .map((capability) => `${capability}(${capabilityRisk(capability)})`)
    .join(", ");
  if (!approval || typeof approval.request !== "function") {
    throw new Error(
      `high-risk delegation to ${agentId} (${detail}) is fail-closed: this profile mounts no ` +
        `approval service, so nobody can approve it. Mark the executor trusted in deployment ` +
        `config (agents[].trusted: true) or delegate from the web profile where a human is present.`,
    );
  }
  const outcome = await approval.request({
    agent: exec && exec.agent,
    toolName: "agent_delegate",
    ...(exec && exec.callId ? { callId: exec.callId } : {}),
    ...(exec && exec.signal ? { signal: exec.signal } : {}),
    reason: `Delegate to ${agentId} using ${detail}. Approve only if you expect that capability to run there.`,
  });
  if (outcome !== "allowed-once") {
    throw new Error(`delegation rejected: ${outcome}`);
  }
}

/**
 * Prefix a delegation with the memory the executor cannot reach on its own.
 *
 * The executor has no memory access by design (§十), so whatever context the task needs has to
 * travel inside `objective`. The model may still extend it; this only guarantees a floor.
 * @param memory - the memory plugin's handle, when mounted.
 * @param objective - the model's own brief.
 * @param projectId - deployment scope.
 * @returns the objective, optionally prefixed with a bounded context block.
 */
function buildDelegationBrief(memory, objective, projectId) {
  if (!memory || typeof memory.boot !== "function") return objective;
  const parts = [];
  try {
    const knowledge = memory.boot({ tokenBudget: 300, projectId });
    if (knowledge && typeof knowledge.text === "string" && knowledge.text.trim() !== "") {
      parts.push(knowledge.text.trim());
    }
  } catch {
    // A brief is an optimisation: never fail a delegation because memory is unhappy.
  }
  try {
    const hits =
      typeof memory.searchSync === "function"
        ? memory.searchSync({ situation: objective, limit: 10, ...(projectId ? { projectId } : {}) })
        : [];
    const picked = selectExperienceForInjection(hits, { maxItems: 2, maxChars: 300 });
    if (picked.text.trim() !== "") parts.push(picked.text.trim());
  } catch {
    // Same: degrade to no experience rather than no task.
  }
  // Nothing relevant: keep the objective exactly as the model wrote it.
  if (parts.length === 0) return objective;
  return [
    objective,
    "",
    "---",
    "来自云端记忆（执行器无权访问，仅此一次性上下文）：",
    parts.join("\n"),
  ].join("\n");
}

function renderRoster(registry) {
  const agents = registry.list();
  if (agents.length === 0) return "";
  const lines = agents.map((agent) => {
    const capabilities = registry.effective(agent.agentId);
    const state = agent.online ? "online" : "offline";
    return `- ${agent.agentId} [${agent.kind}, ${state}] ${capabilities.join(", ") || "no capabilities"}`;
  });
  return ["Available executors (delegate only when the side effect must happen there):", ...lines].join(
    "\n",
  );
}

function renderValue(value) {
  return [{ type: TEXT_BLOCK, text: JSON.stringify(value, null, 2) }];
}

function objectSchema(properties, required) {
  return { type: "object", properties, required, additionalProperties: false };
}
