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

export const name = "astronexus-executor-gateway";
export const inject = ["webServer", "astronexus"];

/**
 * Inbound transport for `device` executors.
 *
 * A phone cannot host an inbound port, so it dials out and long-polls `pull`. Everything runs
 * on the existing Web listener (same port, same TLS), which is why this plugin injects
 * `webServer`: a headless profile has none and must not mount it.
 */
export function apply(ctx, config = {}) {
  const basePath = (config.path || "/_astronexus/executor").replace(/\/+$/, "");
  const tokens = new Map();
  for (const [token, agentId] of Object.entries(config.tokens ?? {})) {
    tokens.set(String(token), String(agentId));
  }
  const pullTimeoutMs = Number(config.pullTimeoutMs ?? 15_000);
  const pollMs = Number(config.pollMs ?? 250);
  const log = (...args) => {
    if (config.debug === true) console.error("[astronexus-gateway]", ...args);
  };

  const service = ctx.astronexus;
  const tasks = service.tasks;
  const agents = service.agents;

  const handler = (req, res) => {
    void dispatch(req, res).catch((error) => {
      log("unhandled", error && error.message ? error.message : error);
      if (!res.writableEnded) send(res, 500, { ok: false, error: { message: "internal error" } });
    });
  };

  ctx.effect(() =>
    ctx.webServer.register({ kind: "prefix", path: basePath, handler }),
  );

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
          return send(res, 200, {
            ok: true,
            result: await heartbeat(stringField(body, "leaseId")),
          });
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
    agents.markSeen(agentId, Date.now());
    return {
      accepted: true,
      granted: [...agents.effective(agentId)],
      leaseTtlMs: descriptor.leaseTtlMs,
    };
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
      const granted = await tasks.claim({
        agentId,
        capacity: budget,
        now: Date.now(),
        leaseTtlMs: descriptor.leaseTtlMs,
      });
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
    throw new Error("invalid JSON body");
  }
}

function send(res, status, payload) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === "function") timer.unref();
  });
}
