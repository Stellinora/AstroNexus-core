#!/usr/bin/env node
/**
 * Reference device runner: the client half of the gateway protocol.
 *
 * A `device` executor is any machine that can reach the cloud outbound and pull work. Android is
 * one host for it, a laptop is another — nothing here is phone-specific. Android remains out of
 * scope; this exists so the device path can be exercised on a normal machine today.
 *
 * Configuration (environment):
 *   ASTRO_EXECUTOR_URL  full base, e.g. https://cloud.example/_astronexus/executor
 *   ASTRO_TOKEN         device token, the value the gateway maps to an agentId
 *   ASTRO_AGENT_ID      this executor's id, must match the token mapping and the registry
 *   ASTRO_CAPS          comma-separated capabilities, e.g. "notify,clipboard"
 *   ASTRO_POLL_CAPACITY concurrent tasks to accept; a runner executes serially, so anything
 *                       above 1 is clamped to 1 (see CAPACITY below)
 *   ASTRO_SCRATCH       directory for the clipboard handler, default /tmp/astronexus-runner
 *   ASTRO_MODE          "capability" | "dsh" | "acp"
 *                       capability: run one small handler here
 *                       dsh:  spawn `dsh --profile <worker>` per task (cold start, simplest)
 *                       acp:  keep one `dsh --profile <worker-acp>` resident and drive it over
 *                             ACP (warm start, still no plugin installed on this machine)
 *   ASTRO_DSH_COMMAND   dsh executable for dsh mode, default "dsh"
 *   ASTRO_DSH_PROFILE   profile for dsh mode, default "worker". The profile decides the app:
 *                       with `--profile`, a bare "headless" word is NOT an app selector — it would
 *                       be handed to the app and end up inside the task text.
 *   ASTRO_DSH_ARGS      extra launcher args for dsh mode (space-separated), e.g. "--patch /tmp/x.yml"
 *   ASTRO_CWD           working directory for dsh mode, default the runner's cwd
 *
 * Conventions:
 *   - The handler is chosen by the first entry of the task's `requires` that this runner can
 *     serve. A task this runner cannot serve is reported as a non-retryable failure: it never
 *     substitutes a capability the caller did not ask for, because "do something" turning into
 *     "run this command" is exactly the wrong direction to guess in.
 *   - For the `shell` handler the objective **is** the command: the cloud must delegate an exact
 *     command line to a shell-capable device. Every other handler receives the objective as text.
 */

import { execFile, spawn } from "node:child_process";
import { mkdirSync, appendFileSync } from "node:fs";
import { join } from "node:path";

const url = required("ASTRO_EXECUTOR_URL").replace(/\/+$/, "");
const token = required("ASTRO_TOKEN");
const agentId = required("ASTRO_AGENT_ID");
const caps = (process.env.ASTRO_CAPS ?? "notify")
  .split(",")
  .map((item) => item.trim())
  .filter(Boolean);
const requestedCapacity = Number(process.env.ASTRO_POLL_CAPACITY ?? 1) || 1;
/**
 * CAPACITY: exactly one. The main loop awaits every task before pulling again, so a larger
 * capacity only starts the lease clocks of the tasks queued behind the running one. A slow first
 * task then expires the leases of the rest, the cloud reaps and re-dispatches them, and the same
 * work runs in two places. Claiming more than we can actually run in parallel is a lie the queue
 * punishes; concurrency here needs per-task child tracking first.
 */
const capacity = 1;
const scratch = process.env.ASTRO_SCRATCH ?? "/tmp/astronexus-runner";

/**
 * `capability` runs one small handler here. `dsh` runs a local DeepSeek Harness session and
 * reports its answer: that is how a machine without a domain takes part without any inbound
 * reachability. The cloud never holds this run's tool loop, which is why this mode is the
 * reverse-only default rather than the ACP transport.
 */
const mode = process.env.ASTRO_MODE ?? "capability";
const acpProfile = process.env.ASTRO_ACP_PROFILE ?? "worker-acp";
const acpCommand = (process.env.ASTRO_ACP_COMMAND ?? "").trim() === ""
  ? null
  : (process.env.ASTRO_ACP_COMMAND ?? "").trim().split(/\s+/);
/** Only a capability runner is a `device`; both harness modes are `dsh` hosts and must say so. */
const kind = mode === "capability" ? "device" : "dsh";
const dshCommand = process.env.ASTRO_DSH_COMMAND ?? "dsh";
const dshProfile = process.env.ASTRO_DSH_PROFILE ?? "worker";
const dshCwd = process.env.ASTRO_CWD ?? process.cwd();
const dshArgs = (process.env.ASTRO_DSH_ARGS ?? "").trim() === ""
  ? []
  : (process.env.ASTRO_DSH_ARGS ?? "").trim().split(/\s+/);

let leaseTtlMs = 90_000;
/**
 * What the cloud granted this device, as answered by `hello`. The runner executes only what is
 * in here, so the cloud's allow-list is a real limit on the device too, not just on routing.
 * Until hello answers, declared capabilities stand in.
 */
let granted = caps;
let running = true;
let currentChild = null;

process.on("SIGINT", () => stop("SIGINT"));
process.on("SIGTERM", () => stop("SIGTERM"));

function stop(signal) {
  if (!running) return;
  if (acpHost) acpHost.close();
  running = false;
  log(`${signal}: stopping after the current task; leases expire on their own`);
  if (currentChild) currentChild.kill("SIGTERM");
}

async function main() {
  const welcome = await helloWithRetry();
  if (!welcome.accepted) {
    log(`hello rejected: ${welcome.reason ?? "unknown"}`);
    process.exitCode = 2;
    return;
  }
  leaseTtlMs = Number(welcome.leaseTtlMs) || leaseTtlMs;
  // The cloud is the one that decides what this device may do; a device that keeps the whole
  // declared list after being granted a subset has only pretended to accept the answer.
  granted = Array.isArray(welcome.granted) ? welcome.granted.map(String) : caps;
  log(
    `registered as ${agentId} (mode=${mode}); granted=[${welcome.granted.join(", ")}] leaseTtlMs=${leaseTtlMs}`,
  );

  if (requestedCapacity > 1) {
    log(`ASTRO_POLL_CAPACITY=${requestedCapacity} 已忽略：这个 runner 串行执行，只领 1 个任务`);
  }

  while (running) {
    if (mode === "acp") await ensureAcpHost();
    // A pull that fails is a cloud hiccup, not a reason to stop being a device: a runner that
    // exits on one bad response only comes back through systemd. 4xx still fails fast.
    const pulled = await withRetry("pull", () => call("pull", { capacity }), {
      maxAttempts: Number.POSITIVE_INFINITY,
      stopWhen: () => !running,
    });
    for (const envelope of pulled.tasks ?? []) {
      if (!running) break;
      await runTask(envelope);
    }
  }
}

/**
 * Call the cloud until it answers, backing off on anything a retry can plausibly fix (DNS not up
 * yet, a dropped connection, a 5xx). A 4xx is a configuration error — bad token, wrong agent id —
 * and must fail fast instead of looping forever.
 *
 * @param label - method name, for the log line.
 * @param run - one attempt.
 * @param options.maxAttempts - give up after this many.
 * @param options.stopWhen - stop retrying once this returns true (shutdown).
 */
async function withRetry(label, run, options = {}) {
  const { maxAttempts = 30, stopWhen = () => false } = options;
  let delay = 1000;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      const message = String(error?.message ?? error);
      if (/HTTP 4\d\d/.test(message)) throw error;
      if (attempt >= maxAttempts || stopWhen()) throw error;
      log(`${label} 失败（${message}），${delay}ms 后重试（第 ${attempt} 次）`);
      await sleep(delay);
      delay = Math.min(delay * 2, 10_000);
    }
  }
}

/**
 * Announce ourselves, tolerating a network that is not up yet (systemd boot order, DNS still
 * propagating). A 4xx is a configuration error and must fail fast instead of looping.
 */
async function helloWithRetry() {
  return withRetry("hello", () => call("hello", { agentId, kind, declared: caps, maxConcurrency: capacity }));
}

async function runTask(envelope) {
  // Request/response tasks are not implemented here yet: the cloud side is, and
  // docs/27 §六 says a device must not read a path the cloud names until there is a local root
  // allow-list. Until that decision is made, say "unsupported" out loud instead of running the
  // task through a handler that happens to match its `requires`.
  if (envelope.kind === "request") {
    const op = envelope.payload?.op ?? "unknown";
    log(`task ${envelope.taskId} is a request (${op}) -> unsupported`);
    await report(envelope.lease.leaseId, envelope.taskId, {
      kind: "failed",
      error: `unsupported: request op "${op}" (this runner has no request layer yet)`,
      retryable: false,
    });
    return;
  }
  if (mode === "acp") return runAcpTask(envelope);
  if (mode === "dsh") return runDshTask(envelope);
  const { taskId, lease } = envelope;
  const handler = pickHandler(envelope.requires ?? []);
  log(`task ${taskId} (attempt ${envelope.attempt}) -> ${handler?.name ?? "none"}`);

  if (!handler) {
    const wanted = (envelope.requires ?? []).join(", ");
    await report(lease.leaseId, taskId, {
      kind: "failed",
      // Say both halves out loud: what was asked for, and what this runner could have done.
      // Without the second half the operator has to go read the device's configuration.
      error:
        wanted === ""
          ? `no handler: task requires nothing, and this runner does not pick a capability on its own; granted=[${listed(granted)}] declared=[${listed(caps)}], mode=${mode}`
          : `no handler for requires=[${wanted}]; granted=[${listed(granted)}] declared=[${listed(caps)}], mode=${mode}`,
      retryable: false,
    });
    return;
  }

  const beat = setInterval(() => {
    void call("heartbeat", { leaseId: lease.leaseId }).catch((error) => {
      log(`lease lost: ${error.message}`);
      if (currentChild) currentChild.kill("SIGTERM");
    });
  }, Math.max(1000, Math.floor(leaseTtlMs / 3)));
  beat.unref?.();

  try {
    const outcome = await handler.run(envelope.objective);
    await report(lease.leaseId, taskId, outcome);
  } catch (error) {
    await report(lease.leaseId, taskId, {
      kind: "failed",
      error: String(error?.message ?? error).slice(0, 900),
      retryable: true,
    });
  } finally {
    clearInterval(beat);
  }
}

/**
 * Run one objective as a local harness session and report its answer.
 *
 * `dsh --profile <p> headless "<task>"` is the one-shot surface: the objective is passed as a
 * single argv element (never through a shell), and stdout carries the answer.
 */
async function runDshTask(envelope) {
  const { taskId, lease } = envelope;
  const started = Date.now();
  log(`task ${taskId} (attempt ${envelope.attempt}) -> dsh --profile ${dshProfile}`);
  const beat = startHeartbeat(lease);
  try {
    const { code, stdout, stderr } = await execCommand(dshCommand, [
      "--profile",
      dshProfile,
      ...dshArgs,
      envelope.objective,
    ]);
    const answer = (stdout || "").trim();
    const diagnostics = (stderr || "").trim();
    if (code !== 0) {
      await report(lease.leaseId, taskId, {
        kind: "failed",
        error: (diagnostics || answer || `dsh exited with ${code}`).slice(0, 900),
        retryable: looksTransient(diagnostics),
      });
      return;
    }
    await report(lease.leaseId, taskId, {
      kind: "done",
      summary: (answer || "(no output)").slice(0, 2000),
      exitCode: code,
    });
    log(`task ${taskId} done in ${Date.now() - started}ms`);
  } catch (error) {
    await report(lease.leaseId, taskId, {
      kind: "failed",
      error: String(error?.message ?? error).slice(0, 900),
      retryable: looksTransient(String(error?.message ?? error)),
    });
  } finally {
    clearInterval(beat);
  }
}

// ---------------------------------------------------------------------------
// 常驻 ACP 宿主：一台机器只起一次 dsh，任务之间不重启进程。
// 协议是最小 ACP（initialize / session/new / session/prompt / session/cancel）。
// ---------------------------------------------------------------------------

let acpHost = null;

async function ensureAcpHost() {
  if (acpHost && !acpHost.dead) return acpHost;
  if (acpHost && acpHost.dead) {
    log("ACP 宿主已退出，重启中");
    acpHost = null;
  }
  acpHost = startAcpHost();
  await acpHost.request("initialize", {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
  });
  log(`ACP 宿主就绪：dsh --profile ${acpProfile}`);
  return acpHost;
}

function startAcpHost() {
  const [command, ...args] = acpCommand ?? [dshCommand, "--profile", acpProfile, ...dshArgs];
  const child = spawn(command, args, {
    cwd: dshCwd,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = new Map();
  const inflight = new Set();
  let nextId = 1;
  let buffer = "";
  let closed = false;
  const host = { dead: false, onUpdate: null };

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      handle(line);
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => log("dsh:", String(chunk).trim().slice(0, 300)));
  child.on("exit", (code) => {
    closed = true;
    host.dead = true;
    for (const entry of pending.values()) entry.reject(new Error(`acp host exited with ${code ?? "signal"}`));
    pending.clear();
  });

  function write(line) {
    if (closed) return;
    try { child.stdin.write(line); } catch { /* exit handler settles pending */ }
  }

  function handle(line) {
    const text = line.trim();
    if (text === "" || text[0] !== "{") return;
    let message;
    try { message = JSON.parse(text); } catch { return; }

    if (message.id !== undefined && message.id !== null) {
      if (typeof message.method === "string") {
        // 服务端发来的请求：权限一律拒绝（没人在现场），其余明确报不支持。
        if (message.method === "session/request_permission") {
          write(frame({ jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "cancelled" } } }));
          return;
        }
        write(frame({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `unsupported: ${message.method}` } }));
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
      const pendingUpdate = Promise.resolve(host.onUpdate?.(message.params)).catch(() => {});
      inflight.add(pendingUpdate);
      void pendingUpdate.finally(() => inflight.delete(pendingUpdate));
    }
  }

  host.request = (method, params) => {
    if (closed) return Promise.reject(new Error("acp host is not running"));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      write(frame({ jsonrpc: "2.0", id, method, params }));
    });
  };
  host.notify = (method, params) => write(frame({ jsonrpc: "2.0", method, params }));
  host.settle = async () => {
    while (inflight.size > 0) await Promise.allSettled([...inflight]);
  };
  host.close = () => {
    closed = true;
    for (const entry of pending.values()) entry.reject(new Error("acp host closed"));
    pending.clear();
    try { child.stdin.end(); child.kill(); } catch { /* already gone */ }
  };
  return host;
}

function frame(value) {
  return `${JSON.stringify(value)}\n`;
}

function promptText(params) {
  const content = params?.update?.content;
  if (content && typeof content.text === "string") return content.text;
  if (typeof params?.update?.text === "string") return params.update.text;
  return "";
}

async function runAcpTask(envelope) {
  const { taskId, lease } = envelope;
  const host = await ensureAcpHost();
  let seq = 0;
  let cancelled = false;
  let sessionId;

  host.onUpdate = async (params) => {
    const update = params?.update ?? {};
    const kindOf = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
    const text = promptText(params).slice(0, 4000);
    const mapped =
      kindOf === "agent_message_chunk" ? "message"
      : kindOf === "agent_thought_chunk" ? "log"
      : kindOf === "tool_call" || kindOf === "tool_call_update" ? "tool-call"
      : kindOf === "plan" || kindOf === "plan_update" ? "progress"
      : undefined;
    if (!mapped) return;
    seq += 1;
    await call("event", {
      taskId,
      leaseId: lease.leaseId,
      seq,
      at: Date.now(),
      kind: mapped,
      payload: { update: kindOf, ...(text ? { text } : {}) },
    }).catch((error) => log(`event dropped: ${error.message}`));
    if (kindOf === "agent_message_chunk" && text.length >= 20) {
      await call("log", {
        taskId,
        leaseId: lease.leaseId,
        at: Date.now(),
        kind: "progress",
        text: text.slice(0, 300),
      }).catch(() => {});
    }
  };

  const beat = setInterval(() => {
    void call("heartbeat", { leaseId: lease.leaseId }).catch((error) => {
      cancelled = true;
      log(`lease lost: ${error.message}`);
      if (sessionId) host.notify("session/cancel", { sessionId });
    });
  }, Math.max(1000, Math.floor(leaseTtlMs / 3)));
  beat.unref?.();

  try {
    const created = await host.request("session/new", { cwd: dshCwd, mcpServers: [] });
    sessionId = typeof created?.sessionId === "string" ? created.sessionId : undefined;
    if (!sessionId) throw new Error("session/new returned no sessionId");

    const result = await host.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: envelope.objective }],
    });
    // 少数实现会把最后几个 session/update 排在 prompt 结果之后，给它们一个很短的窗口，
    // 否则这些事件会因为租约已释放而被云端拒收。
    await host.settle();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await host.settle();
    if (!cancelled) {
      const stop = typeof result?.stopReason === "string" ? result.stopReason : "end_turn";
      await report(lease.leaseId, taskId, { kind: "done", summary: `stop: ${stop}`, exitCode: 0 });
    }
  } catch (error) {
    await host.settle().catch(() => {});
    if (sessionId) host.notify("session/cancel", { sessionId });
    const message = String(error?.message ?? error);
    if (!cancelled) {
      await report(lease.leaseId, taskId, {
        kind: "failed",
        error: message.slice(0, 900),
        retryable: looksTransient(message),
      });
    }
  } finally {
    clearInterval(beat);
    host.onUpdate = null;
  }
}

function execCommand(command, args) {
  return new Promise((resolve, reject) => {
    currentChild = execFile(
      command,
      args,
      { cwd: dshCwd, timeout: 60 * 60 * 1000, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        currentChild = null;
        if (error && typeof error.code !== "number") reject(error);
        else resolve({ code: error ? error.code : 0, stdout, stderr });
      },
    );
  });
}

function startHeartbeat(lease) {
  const beat = setInterval(() => {
    void call("heartbeat", { leaseId: lease.leaseId }).catch((error) => {
      log(`lease lost: ${error.message}`);
      if (currentChild) currentChild.kill("SIGTERM");
    });
  }, Math.max(1000, Math.floor(leaseTtlMs / 3)));
  beat.unref?.();
  return beat;
}

/** Retry only what a retry can plausibly fix; an agent that answered wrongly will answer again. */
function looksTransient(text) {
  return /timeout|timed out|ECONN|ECONNRESET|EAI_AGAIN|\b429\b|\b5\d\d\b/i.test(text ?? "");
}

/**
 * The handler for a task, or null when this runner cannot serve it.
 *
 * Two guards, both learned the hard way:
 *
 *   1. No fallback. It used to fall back to the first capability this device announced, which
 *      made the outcome depend on declaration order: on a machine that announced `shell` before
 *      `notify`, a task that only wanted attention ran its objective as a command line. A runner
 *      must not upgrade a vague request into its most dangerous capability.
 *   2. Only what was granted. The handler table is fixed (notify/clipboard/shell), so a table
 *      lookup alone would serve `/bin/sh` to any task that asked for it even when the cloud never
 *      granted `shell` to this device.
 *
 * When nothing matches the task is reported as unservable instead of guessed at.
 */
function pickHandler(requires) {
  for (const capability of requires) {
    if (granted.includes(capability) && handlers[capability]) return handlers[capability];
  }
  return null;
}

/** For an error message: a list that says "empty" instead of nothing at all. */
function listed(capabilities) {
  return capabilities.length === 0 ? "none" : capabilities.join(", ");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const handlers = {
  notify: {
    name: "notify",
    async run(objective) {
      log(`[notify] ${objective}`);
      return { kind: "done", summary: `notified: ${objective}`.slice(0, 500) };
    },
  },
  clipboard: {
    name: "clipboard",
    async run(objective) {
      mkdirSync(scratch, { recursive: true });
      appendFileSync(join(scratch, "clipboard.log"), `${new Date().toISOString()}\t${objective}\n`);
      return { kind: "done", summary: `clipboard: ${objective}`.slice(0, 500) };
    },
  },
  shell: {
    name: "shell",
    async run(objective) {
      // The objective is the command line by convention; see the header comment.
      const { code, stdout, stderr } = await new Promise((resolve) => {
        currentChild = execFile(
          "/bin/sh",
          ["-c", objective],
          { timeout: 10 * 60 * 1000, maxBuffer: 4 * 1024 * 1024 },
          (error, out, err) => {
            currentChild = null;
            resolve({ code: error?.code ?? 0, stdout: out, stderr: err });
          },
        );
      });
      const tail = (stderr || stdout).trim().slice(0, 400);
      if (code !== 0) {
        return { kind: "failed", error: `exit ${code}: ${tail}`, retryable: false };
      }
      return {
        kind: "done",
        summary: `exit 0${tail ? `: ${tail}` : ""}`.slice(0, 500),
        exitCode: code,
      };
    },
  },
};

async function report(leaseId, taskId, outcome) {
  const result = await call("report", { leaseId, taskId, outcome });
  if (!result.accepted) log(`report refused for ${taskId}: ${result.reason ?? "unknown"}`);
  return result;
}

async function call(method, body) {
  const response = await fetch(`${url}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body ?? {}),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`${method} failed: HTTP ${response.status} ${text.slice(0, 200)}`);
  }
  const payload = await response.json();
  if (!payload.ok) throw new Error(`${method} failed: ${payload.error?.message ?? "unknown"}`);
  return payload.result ?? {};
}

function required(name) {
  const value = process.env[name];
  if (!value) {
    console.error(`[runner] missing ${name}`);
    process.exit(2);
  }
  return value;
}

function log(...args) {
  console.error("[runner]", ...args);
}

main().catch((error) => {
  log("fatal:", error?.message ?? error);
  process.exitCode = 1;
});
