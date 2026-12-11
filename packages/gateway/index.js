/**
 * Device gateway: the single connection layer for every device-cloud link.
 *
 * It owns three things that used to be scattered:
 *
 *   1. the device registry — who exists, what they can do, whether they are reachable;
 *   2. the task queue — one SQLite store, one writer, leases and reaping;
 *   3. the inbound protocol — hello / pull / heartbeat / report / event / log.
 *
 * Everything that talks to a device depends on the service this plugin provides
 * (`astronexusGateway`) instead of opening its own store or connection state. That keeps one
 * authoritative answer to "who is online" and "what is queued", which is the whole point of
 * making this one plugin rather than a transport helper.
 *
 * The HTTP route is registered only when a web server exists: a headless profile has no
 * `webServer`, and there the gateway still serves its queue and registry to other plugins, it
 * just has no inbound door. That is why `webServer` is read optionally instead of injected.
 *
 * @module @astronexus/dsh-plugin-gateway
 */
import { homedir } from "node:os";
import { join } from "node:path";

import { AgentRegistry } from "@astronexus/dsh-domain/executor/registry.ts";
import { SqliteTaskStore } from "@astronexus/dsh-domain/executor/sqlite-store.ts";
import {
  MAX_BODY_BYTES,
  ProtocolError,
  bearerToken,
  parseEvent,
  parseHello,
  parseLog,
  parsePull,
  parseReport,
} from "@astronexus/dsh-domain/executor/protocol.ts";

import { GATEWAY_SERVICE } from "@astronexus/dsh-domain/executor/services.ts";

import { RequestBroker } from "./requests.js";

/** Stable Loader identity. */
const name = "astronexus-gateway";

/** No hard service dependency: `webServer` is read optionally, see the module comment. */
const inject = [];

/** Read a service without making it a hard activation requirement. */
function optionalService(ctx, service) {
  try {
    // `get` may be a real registry that knows nothing about property-style services
    // (a test harness, or a host that only sets ctx[name]); fall back before giving up.
    const viaGetter = typeof ctx.get === "function" ? ctx.get(service) : undefined;
    return viaGetter ?? ctx[service];
  } catch {
    return undefined;
  }
}

/**
 * Build the queue, the registry, and the plugin's service handle.
 * @param ctx - plugin context.
 * @param config - row configuration.
 */
function apply(ctx, config = {}) {
  const home = process.env.DSH_HOME || join(homedir(), ".dsh");
  const dbPath = config.dbPath || join(home, "memory", "memory.db");
  const leaseTtlMs = Number(config.leaseTtlMs ?? 5 * 60 * 1000);
  const reapIntervalMs = Number(config.reapIntervalMs ?? 15_000);
  const staleAfterMs = Number(config.staleAfterMs ?? 5 * 60 * 1000);
  const log = (...args) => {
    if (config.debug === true) console.error("[astronexus-gateway]", ...args);
  };

  // 嵌入接缝：组合方（组合部署或测试）可以把自己的队列与注册表交进来，
  // 这时网关只负责协议、不负责生命周期。默认自己建，自己管。
  const embedded = optionalService(ctx, "astronexus");
  const tasks = embedded?.tasks ?? new SqliteTaskStore(dbPath, { leaseTtlMs });
  const agents = embedded?.agents ?? new AgentRegistry(config.agents ?? [], { leaseTtlMs });
  const ownsStore = embedded === undefined;

  /**
   * The one handle every device-facing plugin reads. It carries the queue, the registry, and the
   * waiting half of the request/response layer: a plugin that needs to ask a device a question
   * calls `request` here instead of importing the broker, so there is one place to change when
   * the transport grows.
   */
  const requests = new RequestBroker({
    tasks,
    agents,
    now: () => Date.now(),
    pollMs: Number(config.requestPollMs ?? 100),
    defaultTimeoutMs: Number(config.requestTimeoutMs ?? 15_000),
  });
  const service = {
    tasks,
    agents,
    leaseTtlMs,
    staleAfterMs,
    /** Submit one request task and wait for the answer; see requests.js. */
    request: (request) => requests.request(request),
    /** The broker itself, for callers that would rather hold it than call through us. */
    requests,
    /** Whether this deployment can accept inbound device connections at all. */
    inbound: false,
  };
  // 测试或极简宿主可能没有 provide；此时网关仍可被嵌入方直接使用。
  // 名字来自 domain 的常量：提供方和消费方共用一个定义，改名不会再变成「静默不激活」。
  if (typeof ctx.provide === "function") {
    ctx.effect(() => ctx.provide(GATEWAY_SERVICE, service));
  }

  // Close the store last: the reaper below is cleared first, so no write races the close.
  // An embedded queue belongs to its owner; closing it here would pull it out from under them.
  if (ownsStore) {
    ctx.effect(() => () => {
      tasks.close().catch(() => {});
    });
  }

  const timer = setInterval(() => {
    const now = Date.now();
    // Stale devices stop being routing candidates in the same pass that reclaims their leases.
    const dropped = agents.expireStale(now, staleAfterMs);
    if (dropped.length > 0) log("offline:", dropped.map((agent) => agent.agentId).join(","));
    tasks.reapExpired(now).then(
      (reaped) => {
        if (reaped.length > 0) log("reaped", reaped.length);
      },
      (error) => log("reap error", error && error.message ? error.message : error),
    );
  }, reapIntervalMs);
  if (typeof timer.unref === "function") timer.unref();
  ctx.effect(() => () => clearInterval(timer));

  /**
   * The inbound route needs a web server; a headless profile has none.
   *
   * `ctx.inject` is how this version of DSH expresses an optional dependency: the body runs when
   * the service exists and never otherwise. Reading `ctx.webServer` once during `apply` is NOT
   * equivalent, and this plugin paid for it — with no declared dependency the gateway activated
   * before the web server existed, read `undefined`, and never registered the route. The queue
   * looked healthy while every device got 405 on `hello` (2026-12-11).
   */
  const registerInbound = (host) => {
    const webServer = host.webServer;
    if (!webServer || typeof webServer.register !== "function") return;
    service.inbound = true;
    host.effect(() =>
      webServer.register({
        kind: "prefix",
        path: String(config.path || "/_astronexus/executor").replace(/\/+$/, ""),
        handler: inbound(config, service, log),
      }),
    );
  };
  if (typeof ctx.inject === "function") {
    ctx.inject(["webServer"], registerInbound);
  } else if (optionalService(ctx, "webServer") !== undefined) {
    // A minimal host (a test harness) has no `inject`: treat the current context as the scope.
    registerInbound(ctx);
  } else {
    log("no web server: queue and registry stay available, inbound route not registered");
  }
}

/**
 * The inbound protocol handler.
 * @param config - row configuration.
 * @param service - the gateway service (queue + registry).
 * @param log - debug logger.
 * @returns a `node:http` request handler.
 */
function inbound(config, service, log) {
  const basePath = String(config.path || "/_astronexus/executor").replace(/\/+$/, "");
  const tokens = new Map();
  for (const [token, agentId] of Object.entries(config.tokens ?? {})) {
    tokens.set(String(token), String(agentId));
  }
  const pullTimeoutMs = Number(config.pullTimeoutMs ?? 15_000);
  const pollMs = Number(config.pollMs ?? 250);
  const tasks = service.tasks;
  const agents = service.agents;

  return (req, res) => {
    void dispatch(req, res).catch((error) => {
      log("unhandled", error && error.message ? error.message : error);
      if (!res.writableEnded) send(res, 500, { ok: false, error: { message: "internal error" } });
    });
  };

  async function dispatch(req, res) {
    const method = methodOf(req.url, basePath);
    if (method === undefined) {
      send(res, 404, { ok: false, error: { message: "unknown method" } });
      return;
    }
    if (req.method !== "POST") {
      send(res, 405, { ok: false, error: { message: "POST only" } });
      return;
    }
    const token = bearerToken(req.headers.authorization);
    const agentId = token === undefined ? undefined : tokens.get(token);
    if (agentId === undefined) {
      send(res, 401, { ok: false, error: { message: "unknown executor token" } });
      return;
    }

    let body;
    try {
      body = await readJson(req);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      send(res, message === "payload too large" ? 413 : 400, { ok: false, error: { message } });
      return;
    }

    try {
      switch (method) {
        case "hello":
          return send(res, 200, { ok: true, result: hello(agentId, body) });
        case "pull":
          return send(res, 200, { ok: true, result: await pull(agentId, body, req) });
        case "heartbeat":
          return send(res, 200, { ok: true, result: await heartbeat(stringField(body, "leaseId")) });
        case "report": {
          const report = parseReport(body);
          if (report.taskId === "" || report.leaseId === "") throw new ProtocolError("body", "incomplete");
          const task = await tasks.report(report.leaseId, report.outcome, Date.now());
          return send(res, 200, { ok: true, result: { accepted: true, state: task.state } });
        }
        case "event": {
          const event = parseEvent(body);
          await tasks.appendEvent(event);
          // A progress event carrying text is by definition a rolling-log line; devices that
          // only speak `event` should not have to send the same sentence twice.
          if (event.kind === "progress" && typeof event.payload.text === "string") {
            const text = event.payload.text.trim();
            if (text !== "") {
              await tasks.appendLog({
                taskId: event.taskId,
                leaseId: event.leaseId,
                at: event.at,
                kind: "progress",
                text: text.slice(0, 2000),
              });
            }
          }
          return send(res, 200, { ok: true, result: { accepted: true } });
        }
        case "log": {
          const entry = parseLog(body);
          await tasks.appendLog(entry);
          return send(res, 200, { ok: true, result: { accepted: true } });
        }
        default:
          return send(res, 404, { ok: false, error: { message: "unknown method" } });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(method, "rejected:", message);
      // A stale lease or an unknown task is a client-side fact, not a server fault.
      if (/lease is not live|task not found|does not own task/.test(message)) {
        send(res, 200, { ok: true, result: { accepted: false, reason: message } });
        return;
      }
      send(res, 400, { ok: false, error: { message } });
    }
  }

  function hello(agentId, body) {
    const parsed = parseHello(body);
    const descriptor = agents.get(agentId);
    if (!descriptor) {
      return { accepted: false, granted: [], leaseTtlMs: service.leaseTtlMs, reason: "unknown executor" };
    }
    if (parsed.kind !== descriptor.kind) {
      return {
        accepted: false,
        granted: [],
        leaseTtlMs: service.leaseTtlMs,
        reason: `kind mismatch: configured ${descriptor.kind}, declared ${parsed.kind}`,
      };
    }
    // A device may report the build it runs; keeping it on the descriptor is what lets an
    // operator see which machines still run an old runner (the roster shows it).
    agents.markSeen(agentId, Date.now(), parsed.version);
    return { accepted: true, granted: [...agents.effective(agentId)], leaseTtlMs: descriptor.leaseTtlMs };
  }

  async function pull(agentId, body, req) {
    const { capacity } = parsePull(body);
    const descriptor = agents.get(agentId);
    if (!descriptor) throw new ProtocolError("agentId", "unknown executor");
    agents.markSeen(agentId, Date.now());

    const budget = Math.min(capacity, descriptor.maxConcurrency);
    const deadline = Date.now() + pullTimeoutMs;
    let closed = false;
    req.on("close", () => {
      closed = true;
    });

    for (;;) {
      const granted = await tasks.claim({ agentId, capacity: budget, now: Date.now(), leaseTtlMs: descriptor.leaseTtlMs });
      if (granted.length > 0) return { tasks: granted };
      if (closed || Date.now() >= deadline) return { tasks: [] };
      await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
      if (closed) return { tasks: [] };
    }
  }

  async function heartbeat(leaseId) {
    const lease = await tasks.heartbeat(leaseId, Date.now());
    return { accepted: true, expiresAt: lease.expiresAt };
  }
}

function methodOf(url, basePath) {
  if (typeof url !== "string") return undefined;
  const path = url.split("?")[0] ?? "";
  if (!path.startsWith(`${basePath}/`)) return undefined;
  const method = path.slice(basePath.length + 1);
  return method === "" || method.includes("/") ? undefined : method;
}

function stringField(body, field) {
  const value = body && typeof body === "object" ? body[field] : undefined;
  if (typeof value !== "string" || value === "") {
    throw new ProtocolError(field, "expected a non-empty string");
  }
  return value;
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error("payload too large");
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("invalid json");
  }
}

function send(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export { apply, inject, name };
