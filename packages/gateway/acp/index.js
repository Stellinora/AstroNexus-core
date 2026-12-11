import { spawn } from "node:child_process";

import { classifyFailure } from "@astronexus/dsh-domain/executor/failure.ts";
import { GATEWAY_SERVICE, readGatewayService } from "@astronexus/dsh-domain/executor/services.ts";

import {
  condenseUpdate,
  decodeMessage,
  encodeErrorResponse,
  encodeNotification,
  encodeRequest,
  encodeResponse,
  mapSessionUpdate,
  objectivePrompt,
  summarizePrompt,
  takeLines,
} from "@astronexus/dsh-domain/executor/acp.ts";

export const name = "astronexus-executor-acp";
export const inject = [GATEWAY_SERVICE];

/**
 * Outbound transport for `dsh` executors: one supervised ACP session per configured machine.
 *
 * STATUS: not mounted. The architecture settled on reverse connections only, so a `dsh` machine
 * now dials out through the gateway and runs its own local `dsh` (see the device runner's
 * ASTRO_MODE=dsh). Keep this file for the low-latency / same-LAN case: it is the only path that
 * lets the cloud hold the tool loop (mode B), and it requires the machine to be ssh-reachable.
 *
 * The cloud is the ACP client. `dsh --profile acp` serves JSON-RPC over stdio and says stdout
 * belongs to the protocol, so everything we log goes to stderr.
 */
export function apply(ctx, config = {}) {
  const pollMs = Number(config.pollMs ?? 2000);
  const idleExitMs = Number(config.idleExitMs ?? 10 * 60 * 1000);
  const log = (...args) => {
    if (config.debug === true) console.error("[astronexus-acp]", ...args);
  };

  const warn = (...args) => console.error("[astronexus-acp]", ...args);

  // 连接层归 gateway：这里只借它的队列与设备注册表。
  const service = readGatewayService(ctx);
  const machines = (config.agents ?? []).map((entry) => normalizeMachine(entry));

  // Cross-config mismatch is the most likely operator mistake: two lists name the same machine
  // (registry + transport). Say it at startup instead of idling silently forever.
  for (const machine of machines) {
    const descriptor = service.agents.get(machine.agentId);
    if (!descriptor) {
      warn(
        machine.agentId,
        "is configured here but missing from astronexus-orchestrate's agents; nothing will run for it",
      );
    } else if (descriptor.kind !== "dsh") {
      warn(
        machine.agentId,
        `is kind=${descriptor.kind} in the registry; the acp transport only drives dsh machines`,
      );
    } else if (machine.command[0] === "ssh" && !machine.command[1]) {
      warn(machine.agentId, "has no ssh target; set command or ssh in its config");
    }
  }

  const stopAll = machines.map((machine) =>
    supervise(ctx, machine, { service, pollMs, idleExitMs, log, warn }),
  );
  ctx.effect(() => () => {
    for (const stop of stopAll) stop();
  });
}

function normalizeMachine(entry) {
  const agentId = String(entry.agentId ?? "");
  const command = Array.isArray(entry.command) && entry.command.length > 0
    ? entry.command.map(String)
    : ["ssh", String(entry.ssh ?? ""), "dsh", "--profile", String(entry.profile ?? "acp")];
  return {
    agentId,
    command,
    cwd: String(entry.cwd ?? "/workspace"),
  };
}

function supervise(ctx, machine, options) {
  let stopped = false;
  const run = async () => {
    let backoff = 1000;
    while (!stopped) {
      try {
        await drain(machine, options, () => stopped);
        backoff = 1000;
      } catch (error) {
        const failure = classifyFailure(messageOf(error));
        if (failure.fatal) {
          // No credential, no binary, no working directory: reconnecting on a timer would only
          // produce noise. Say it once and stop this machine.
          options.warn(
            machine.agentId,
            "transport stopped (needs operator action):",
            failure.error,
          );
          return;
        }
        options.log(machine.agentId, "session ended:", failure.error);
      }
      if (stopped) break;
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 30_000);
    }
  };
  void run();
  return () => {
    stopped = true;
  };
}

async function drain(machine, options, isStopped) {
  const { service, pollMs, idleExitMs, log } = options;
  const registry = service.agents;
  const tasks = service.tasks;
  const descriptor = registry.get(machine.agentId);
  if (!descriptor || descriptor.kind !== "dsh") {
    log(machine.agentId, "not a configured dsh executor; skipping");
    return;
  }

  const child = spawn(machine.command[0], machine.command.slice(1), {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const client = createClient(child, { log, agentId: machine.agentId });

  try {
    await client.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    });

    let idleSince = Date.now();
    while (!isStopped()) {
      const granted = await tasks.claim({
        agentId: machine.agentId,
        capacity: 1,
        now: Date.now(),
        leaseTtlMs: descriptor.leaseTtlMs,
      });
      if (granted.length === 0) {
        if (Date.now() - idleSince > idleExitMs) return;
        await sleep(pollMs);
        continue;
      }
      idleSince = Date.now();
      await runTask({ client, tasks, machine, task: granted[0], leaseTtlMs: descriptor.leaseTtlMs, log });
    }
  } finally {
    client.close();
  }
}

async function runTask({ client, tasks, machine, task, leaseTtlMs, log }) {
  const leaseId = task.lease.leaseId;
  let seq = 0;
  let cancelled = false;

  client.setHandlers({
    onUpdate: async (params) => {
      try {
        const event = mapSessionUpdate(params, leaseId, task.taskId, (seq += 1), Date.now());
        if (event) await tasks.appendEvent(event);
        const condensed = condenseUpdate(params);
        if (condensed) {
          await tasks.appendLog({
            taskId: task.taskId,
            leaseId,
            at: Date.now(),
            kind: condensed.kind,
            text: condensed.text,
          });
        }
      } catch (error) {
        log(machine.agentId, "event dropped:", messageOf(error));
      }
    },
    // A permission request from the remote agent is denied by default: nobody is here to answer
    // it, and ACP defines this exact outcome as the cancellation-safe rejection.
    onPermission: () => {
      log(machine.agentId, "permission request denied (fail-closed)");
    },
  });

  const heartbeat = setInterval(() => {
    void tasks.heartbeat(leaseId, Date.now()).catch((error) => {
      cancelled = true;
      log(machine.agentId, "lease lost:", messageOf(error));
    });
  }, Math.max(1000, Math.floor(leaseTtlMs / 3)));
  if (typeof heartbeat.unref === "function") heartbeat.unref();

  let sessionId;
  try {
    const created = await client.request("session/new", {
      cwd: machine.cwd,
      mcpServers: [],
    });
    sessionId = typeof created?.sessionId === "string" ? created.sessionId : undefined;
    if (!sessionId) throw new Error("session/new returned no sessionId");

    const result = await client.request("session/prompt", {
      sessionId,
      prompt: objectivePrompt(task.objective),
    });
    await client.settle();
    if (!cancelled) {
      await tasks.report(
        leaseId,
        { kind: "done", summary: summarizePrompt(result) },
        Date.now(),
      );
    }
  } catch (error) {
    await client.settle().catch(() => {});
    if (sessionId !== undefined) client.notify("session/cancel", { sessionId });
    if (!cancelled) {
      const failure = classifyFailure(messageOf(error));
      await tasks
        .report(
          leaseId,
          { kind: "failed", error: failure.error, retryable: failure.retryable },
          Date.now(),
        )
        .catch((reportError) => log(machine.agentId, "report failed:", messageOf(reportError)));
    }
  } finally {
    clearInterval(heartbeat);
  }
}

/**
 * Minimal ACP client over a child process: newline-delimited JSON-RPC, plus replies for the two
 * server-initiated messages that matter (session updates and permission requests).
 */
function createClient(child, context) {
  const pending = new Map();
  let nextId = 1;
  let buffer = "";
  let handlers = {};
  let closed = false;
  const inflight = new Set();

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    const taken = takeLines(buffer + chunk);
    buffer = taken.rest;
    for (const line of taken.lines) {
      const message = decodeMessage(line);
      if (!message) continue;
      handleMessage(message);
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => context.log(context.agentId, "stderr:", String(chunk).trim().slice(0, 400)));
  child.on("exit", (code) => {
    closed = true;
    for (const entry of pending.values()) {
      entry.reject(new Error(`acp process exited with ${code ?? "signal"}`));
    }
    pending.clear();
  });

  function handleMessage(message) {
    if (message.id !== undefined && message.id !== null) {
      if (typeof message.method === "string") {
        // Server-initiated request: answer it, never leave it hanging.
        if (message.method === "session/request_permission") {
          handlers.onPermission?.(message.params);
          write(encodeResponse(message.id, { outcome: { outcome: "cancelled" } }));
          return;
        }
        write(encodeErrorResponse(message.id, -32601, `unsupported: ${message.method}`));
        return;
      }
      const entry = pending.get(Number(message.id));
      if (!entry) return;
      pending.delete(Number(message.id));
      if (message.error) entry.reject(new Error(message.error.message ?? "acp error"));
      else entry.resolve(message.result);
      return;
    }
    if (message.method === "session/update") {
      // Updates are per-chunk notifications; the report must not overtake their writes, so every
      // handler promise is tracked and awaited with settle(). Otherwise a fast prompt result
      // releases the lease before its own events are stored and they are silently dropped.
      const pending = Promise.resolve(handlers.onUpdate?.(message.params)).catch(() => {});
      inflight.add(pending);
      void pending.finally(() => inflight.delete(pending));
    }
  }

  function write(line) {
    if (closed) return;
    try {
      child.stdin.write(line);
    } catch {
      // The pipe is gone; the exit handler settles the pending requests.
    }
  }

  return {
    setHandlers(next) {
      handlers = next;
    },
    request(method, params) {
      if (closed) return Promise.reject(new Error("acp process is not running"));
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        write(encodeRequest(id, method, params));
      });
    },
    notify(method, params) {
      write(encodeNotification(method, params));
    },
    async settle() {
      while (inflight.size > 0) {
        await Promise.allSettled([...inflight]);
      }
    },
    close() {
      closed = true;
      for (const entry of pending.values()) entry.reject(new Error("acp client closed"));
      pending.clear();
      try {
        child.stdin.end();
        child.kill();
      } catch {
        // Already gone.
      }
    },
  };
}

function messageOf(error) {
  return error && error.message ? error.message : String(error);
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === "function") timer.unref();
  });
}
