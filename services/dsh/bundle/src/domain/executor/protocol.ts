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

/** Reject payloads above this size before parsing; a task brief is never this large. */
export const MAX_BODY_BYTES = 256 * 1024;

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
    return {
      kind: "done",
      summary: requiredString(body["summary"], "outcome.summary"),
      ...(typeof exitCode === "number" ? { exitCode } : {}),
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
