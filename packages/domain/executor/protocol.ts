import type {
  AgentCapability,
  AgentId,
  AgentKind,
  ExecutorHello,
  ExecutorPullRequest,
  ExecutorReport,
  TaskEvent,
  TaskEventKind,
  TaskLogEntry,
  TaskLogKind,
  TaskOutcome,
  RequestOp,
  RequestPayload,
} from "./contracts.ts";

/** Rejection of one protocol frame, carrying enough detail for a JSON-RPC error reply. */
export class ProtocolError extends Error {
  readonly field: string;

  constructor(field: string, message: string) {
    super(`${field}: ${message}`);
    this.name = "ProtocolError";
    this.field = field;
  }
}

const EVENT_KINDS: readonly TaskEventKind[] = [
  "message",
  "log",
  "tool-call",
  "tool-result",
  "approval",
  "progress",
  "outcome",
];

const LOG_KINDS: readonly TaskLogKind[] = ["plan", "progress", "blocker", "decision", "result"];

/**
 * Extract a bearer token from an Authorization header.
 * @param header - raw header value, when present.
 * @returns the token, or undefined when the header is missing or malformed.
 */
export function bearerToken(header: string | undefined): string | undefined {
  if (typeof header !== "string") return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : undefined;
}

/**
 * Validate one `hello` frame.
 * @param raw - decoded JSON body.
 * @returns the normalized hello.
 */
export function parseHello(raw: unknown): ExecutorHello {
  const body = record(raw);
  const maxConcurrency = positiveInt(body["maxConcurrency"], "maxConcurrency", 1);
  const declared = capabilityList(body["declared"], "declared");
  const version = optionalString(body["version"], "version");
  return {
    agentId: requiredString(body["agentId"], "agentId"),
    kind: agentKind(body["kind"]),
    declared,
    maxConcurrency,
    ...(version === undefined ? {} : { version }),
  };
}

/**
 * Validate one `pull` frame.
 * @param raw - decoded JSON body.
 * @returns the normalized request.
 */
export function parsePull(raw: unknown): ExecutorPullRequest {
  const body = record(raw);
  return { capacity: positiveInt(body["capacity"], "capacity", 1) };
}

/**
 * Validate one `report` frame.
 * @param raw - decoded JSON body.
 * @returns the normalized report.
 */
export function parseReport(raw: unknown): ExecutorReport {
  const body = record(raw);
  return {
    taskId: requiredString(body["taskId"], "taskId"),
    leaseId: requiredString(body["leaseId"], "leaseId"),
    outcome: outcome(body["outcome"]),
  };
}

/**
 * Validate one `event` frame.
 * @param raw - decoded JSON body.
 * @returns the normalized event.
 */
export function parseEvent(raw: unknown): TaskEvent {
  const body = record(raw);
  const kind = requiredString(body["kind"], "kind") as TaskEventKind;
  if (!EVENT_KINDS.includes(kind)) throw new ProtocolError("kind", `unknown kind ${kind}`);
  const payload = body["payload"];
  return {
    taskId: requiredString(body["taskId"], "taskId"),
    leaseId: requiredString(body["leaseId"], "leaseId"),
    seq: nonNegativeInt(body["seq"], "seq"),
    at: nonNegativeInt(body["at"], "at"),
    kind,
    payload: payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {},
  };
}

/**
 * Validate one `log` frame.
 * @param raw - decoded JSON body.
 * @returns the normalized log entry.
 */
export function parseLog(raw: unknown): TaskLogEntry {
  const body = record(raw);
  const kind = requiredString(body["kind"], "kind") as TaskLogKind;
  if (!LOG_KINDS.includes(kind)) throw new ProtocolError("kind", `unknown kind ${kind}`);
  return {
    taskId: requiredString(body["taskId"], "taskId"),
    leaseId: requiredString(body["leaseId"], "leaseId"),
    at: nonNegativeInt(body["at"], "at"),
    kind,
    text: requiredString(body["text"], "text").slice(0, 2000),
  };
}

/**
 * Validate one `request` payload: which operation, on which directory, with which arguments.
 *
 * The cloud and the device both call this. Validating on the device matters as much as on the
 * cloud: a payload that reaches an executor has crossed a store and a lease, so what arrives is
 * a claim about what was asked, not a guarantee.
 *
 * @param raw - the task's `payload` field.
 * @returns the normalized payload.
 */
export function parseRequestPayload(raw: unknown): RequestPayload {
  const body = record(raw);
  const op = requiredString(body["op"], "payload.op");
  if (!REQUEST_OPS.includes(op as RequestOp)) throw new ProtocolError("payload.op", `unknown op ${op}`);
  const root = record(body["root"]);
  const args = body["args"] === undefined || body["args"] === null ? {} : record(body["args"]);
  return {
    op: op as RequestOp,
    root: {
      device: requiredString(root["device"], "payload.root.device"),
      path: requiredString(root["path"], "payload.root.path"),
    },
    args: plainJson(args, "payload.args") as Record<string, unknown>,
  };
}

/** Reject payloads above this size before parsing; a task brief is never this large. */
export const MAX_BODY_BYTES = 256 * 1024;

/** Operations a `request` task may carry in this version. */
export const REQUEST_OPS = ["probe", "list", "read"] as const;

/**
 * Reject anything that cannot survive a JSON round trip unchanged.
 *
 * A request result is persisted as JSON and read back by a different process, so Date,
 * Map, class instances, undefined holes and cycles are all errors here rather than a
 * silent shape change later.
 */
export function plainJson(value: unknown, field: string): unknown {
  const seen = new Set<object>();
  const walk = (item: unknown, path: string): unknown => {
    if (item === null || typeof item === "string" || typeof item === "boolean") return item;
    if (typeof item === "number") {
      if (!Number.isFinite(item)) throw new ProtocolError(path, "expected a finite number");
      return item;
    }
    if (Array.isArray(item)) {
      if (seen.has(item)) throw new ProtocolError(path, "cycle");
      seen.add(item);
      const out = item.map((entry, index) => walk(entry, `${path}[${index}]`));
      seen.delete(item);
      return out;
    }
    if (typeof item === "object") {
      const object = item as Record<string, unknown>;
      if (seen.has(object)) throw new ProtocolError(path, "cycle");
      seen.add(object);
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(object)) {
        if (entry === undefined) continue;
        out[key] = walk(entry, `${path}.${key}`);
      }
      seen.delete(object);
      return out;
    }
    throw new ProtocolError(path, `expected plain JSON, got ${typeof item}`);
  };
  return walk(value, field);
}

function record(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ProtocolError("body", "expected a JSON object");
  }
  return raw as Record<string, unknown>;
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ProtocolError(field, "expected a non-empty string");
  }
  return value;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new ProtocolError(field, "expected a string");
  return value;
}

function nonNegativeInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new ProtocolError(field, "expected a non-negative integer");
  }
  return value;
}

function positiveInt(value: unknown, field: string, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new ProtocolError(field, "expected a positive integer");
  }
  return value;
}

function capabilityList(value: unknown, field: string): readonly AgentCapability[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new ProtocolError(field, "expected an array");
  return value.map((item, index) => requiredString(item, `${field}[${index}]`)) as AgentCapability[];
}

function agentKind(value: unknown): AgentKind {
  if (value === undefined || value === null) return "device";
  if (value !== "dsh" && value !== "device") {
    throw new ProtocolError("kind", "expected dsh or device");
  }
  return value;
}

function outcome(value: unknown): TaskOutcome {
  const body = record(value);
  const kind = requiredString(body["kind"], "outcome.kind");
  if (kind === "done") {
    const exitCode = body["exitCode"];
    const value = body["value"];
    return {
      kind: "done",
      summary: requiredString(body["summary"], "outcome.summary"),
      ...(typeof exitCode === "number" ? { exitCode } : {}),
      // Structured answers ride `value`; only plain JSON is accepted so the store can
      // round-trip it through JSON without surprises.
      ...(value === undefined ? {} : { value: plainJson(value, "outcome.value") }),
    };
  }
  if (kind === "failed") {
    return {
      kind: "failed",
      error: requiredString(body["error"], "outcome.error"),
      retryable: body["retryable"] === true,
    };
  }
  if (kind === "cancelled") {
    return { kind: "cancelled", reason: requiredString(body["reason"], "outcome.reason") };
  }
  throw new ProtocolError("outcome.kind", `unknown kind ${kind}`);
}
