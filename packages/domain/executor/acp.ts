import type { TaskEvent, TaskEventKind, TaskLogKind } from "./contracts.ts";

/**
 * ACP (Agent Client Protocol) wire helpers for the `dsh` transport.
 *
 * The cloud is the ACP *client*: DSH only ships a server (`dsh --profile acp`, JSON-RPC over
 * stdio) and `@agentclientprotocol/sdk` is not resolvable from this bundle, so the framing
 * lives here. Wire method names are taken from that SDK's schema:
 * `initialize`, `session/new`, `session/prompt`, `session/cancel`, `session/update`,
 * `session/request_permission`.
 */

export interface JsonRpcMessage {
  readonly jsonrpc?: string;
  readonly id?: number | string | null;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly code?: number; readonly message?: string };
}

/** One framed JSON-RPC request line. ACP is newline-delimited over stdio, never raw stdout. */
export function encodeRequest(id: number, method: string, params: unknown): string {
  return `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
}

/** One framed notification line (no id, no response). */
export function encodeNotification(method: string, params: unknown): string {
  return `${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`;
}

/** Reply to a server-initiated request such as `session/request_permission`. */
export function encodeResponse(id: number | string | null, result: unknown): string {
  return `${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`;
}

/** Reply with an error, used to fail an unsupported server request loudly but safely. */
export function encodeErrorResponse(
  id: number | string | null,
  code: number,
  message: string,
): string {
  return `${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`;
}

/**
 * Parse one line of stdout into a JSON-RPC message.
 * @param line - one complete line without its trailing newline.
 * @returns the message, or undefined for blank or non-JSON lines (a server may log to stdout
 * by accident; ACP itself says stdout belongs to the protocol, so such a line is dropped).
 */
export function decodeMessage(line: string): JsonRpcMessage | undefined {
  const trimmed = line.trim();
  if (trimmed === "" || trimmed[0] !== "{") return undefined;
  try {
    const value: unknown = JSON.parse(trimmed);
    if (!value || typeof value !== "object") return undefined;
    return value as JsonRpcMessage;
  } catch {
    return undefined;
  }
}

/**
 * Split a buffer into complete lines, keeping the remainder.
 * @param buffer - accumulated text.
 * @returns completed lines and the unconsumed tail.
 */
export function takeLines(buffer: string): { lines: string[]; rest: string } {
  const parts = buffer.split("\n");
  const rest = parts.pop() ?? "";
  return { lines: parts, rest };
}

/** Text of one ACP prompt content block, when it carries text. */
export function promptText(prompt: unknown): string {
  if (typeof prompt === "string") return prompt;
  if (!Array.isArray(prompt)) return "";
  const chunks: string[] = [];
  for (const block of prompt) {
    if (!block || typeof block !== "object") continue;
    const candidate = block as { type?: unknown; text?: unknown };
    if (candidate.type === "text" && typeof candidate.text === "string") chunks.push(candidate.text);
  }
  return chunks.join("\n");
}

/** ACP content block list for one objective string. */
export function objectivePrompt(objective: string): readonly Record<string, unknown>[] {
  return [{ type: "text", text: objective }];
}

/**
 * Map one ACP `session/update` notification onto the task stream.
 * @param params - the notification params (`{ sessionId, update }`).
 * @param leaseId - lease that owns the run.
 * @param taskId - task being reported on.
 * @param seq - sequence to stamp, assigned by the caller.
 * @param at - arrival time.
 * @returns the mapped event, or undefined for updates that carry nothing worth keeping.
 */
export function mapSessionUpdate(
  params: unknown,
  leaseId: string,
  taskId: string,
  seq: number,
  at: number,
): TaskEvent | undefined {
  const body = asRecord(params);
  const update = asRecord(body?.["update"]);
  if (!update) return undefined;
  const kindOfUpdate = typeof update["sessionUpdate"] === "string" ? update["sessionUpdate"] : "";
  const text = textOf(update);

  const mapped = classify(kindOfUpdate);
  if (!mapped) return undefined;
  const payload: Record<string, unknown> = { update: kindOfUpdate };
  if (text !== "") payload["text"] = text.slice(0, 4000);
  const title = update["title"] ?? update["kind"] ?? update["status"];
  if (typeof title === "string") payload["title"] = title;

  return { taskId, leaseId, seq, at, kind: mapped.event, payload };
}

/**
 * Condense one update into a rolling-log line, when it is worth remembering.
 * @param params - the notification params.
 * @returns a short log line, or undefined for noisy per-chunk updates.
 */
export function condenseUpdate(params: unknown): { kind: TaskLogKind; text: string } | undefined {
  const body = asRecord(params);
  const update = asRecord(body?.["update"]);
  if (!update) return undefined;
  const kindOfUpdate = typeof update["sessionUpdate"] === "string" ? update["sessionUpdate"] : "";
  const text = textOf(update).trim();
  if (kindOfUpdate === "agent_message_chunk") {
    // Chunks are streaming fragments; only a sentence-ish piece is worth logging. The bound is
    // low because CJK carries far more meaning per character than Latin text.
    if (text.length < 20) return undefined;
    return { kind: "progress", text: text.slice(0, 300) };
  }
  if (kindOfUpdate === "tool_call") {
    const title = typeof update["title"] === "string" ? update["title"] : "tool call";
    return { kind: "progress", text: `调用 ${title}`.slice(0, 300) };
  }
  if (kindOfUpdate === "plan") return { kind: "plan", text: "已给出执行计划" };
  return undefined;
}

/**
 * Human-readable description of a prompt outcome.
 * @param result - the `session/prompt` result.
 * @returns a summary string for `outcome.summary`.
 */
export function summarizePrompt(result: unknown): string {
  const body = asRecord(result);
  const stopReason = body?.["stopReason"];
  if (typeof stopReason === "string" && stopReason !== "") return `stop: ${stopReason}`;
  return "stop: end_turn";
}

function classify(updateKind: string): { event: TaskEventKind } | undefined {
  switch (updateKind) {
    case "agent_message_chunk":
      return { event: "message" };
    case "agent_thought_chunk":
      return { event: "log" };
    case "tool_call":
    case "tool_call_update":
      return { event: "tool-call" };
    case "plan":
    case "plan_update":
      return { event: "progress" };
    default:
      return undefined;
  }
}

function textOf(update: Record<string, unknown>): string {
  const content = asRecord(update["content"]);
  if (content && typeof content["text"] === "string") return content["text"];
  if (typeof update["text"] === "string") return update["text"];
  return "";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
