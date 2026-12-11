/**
 * Request/response over the device channel: ask one device one bounded question, wait for the
 * answer, and say precisely why there is no answer.
 *
 * The transport is the existing one (docs/26 §一). A request is a task with `kind: "request"`
 * and a payload, so it inherits lease, deadline, reaping and audit instead of growing a second
 * RPC path with its own — subtly different — error handling. This module is the waiting half:
 *
 *   submit a request task → poll until it is terminal or the deadline passes → classify
 *
 * The reasons are deliberately separate (docs/26 §六). "The device is offline" and "the device
 * said no" call for different fixes, and collapsing them into one "failed" makes the operator
 * guess. Device-originated verdicts (denied / unsupported) come from what the device reported,
 * never from the cloud guessing about a filesystem it cannot see.
 *
 * @module @astronexus/dsh-plugin-gateway/requests
 */

/**
 * The capability a request needs to be routed at all.
 *
 * `fs.read` is `low` risk in the canonical table, which is the point: a probe or a listing must
 * not require a human approval each time, while `fs.write` or `shell` still would. Devices that
 * have not been granted it are not candidates, so the request fails at routing instead of on the
 * device.
 */
export const REQUEST_CAPABILITY = "fs.read";

/** How long a caller waits by default. A probe is cheap; making the user wait 30s is worse. */
export const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * Ask devices about themselves and wait for the answer.
 *
 * One instance per gateway; it reads the queue and the registry the gateway already owns, so
 * there is still exactly one writer and one notion of "online".
 */
export class RequestBroker {
  #tasks;
  #agents;
  #now;
  #pollMs;
  #defaultTimeoutMs;

  /**
   * @param options.tasks - the task queue (gateway-owned).
   * @param options.agents - the device registry (gateway-owned).
   * @param options.now - clock, for tests.
   * @param options.pollMs - how often to look for the answer.
   * @param options.defaultTimeoutMs - wait budget when the caller names none.
   */
  constructor(options) {
    this.#tasks = options.tasks;
    this.#agents = options.agents;
    this.#now = options.now ?? (() => Date.now());
    this.#pollMs = options.pollMs ?? 100;
    this.#defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /**
   * Submit one request task and wait for its outcome.
   *
   * @param request - `{agentId, op, root, args?, timeoutMs?, signal?}`.
   * @returns `{ok: true, value, summary, taskId}` or `{ok: false, reason, error?, taskId?}`.
   *   `reason` is one of `offline` / `denied` / `unsupported` / `device-error` / `timeout` /
   *   `cancelled`.
   */
  async request(request) {
    const { agentId, op, root, args = {}, signal } = request;
    const descriptor = this.#agents.get(agentId);
    // Not "unknown device" but "it is not pulling right now": from the caller's side those are
    // the same fact, and the fix is the same (wake the device), so they share one reason.
    if (!descriptor || descriptor.online !== true) {
      return { ok: false, reason: "offline" };
    }

    const timeoutMs = Number(request.timeoutMs ?? this.#defaultTimeoutMs);
    const startedAt = this.#now();
    const deadlineAt = startedAt + timeoutMs;

    let task;
    try {
      task = await this.#tasks.submit({
        agentId,
        // Kept readable for the task log and the UI; the device executes `payload`, not this.
        objective: `${op} ${root.path}`,
        requires: [REQUEST_CAPABILITY],
        kind: "request",
        payload: { op, root, args },
        // A request is cheap and idempotent, but a second attempt only helps when the first
        // died on the device; more than two just delays the honest answer.
        maxAttempts: 2,
        origin: "agent",
        deadlineAt,
      });
    } catch (error) {
      return { ok: false, reason: "device-error", error: messageOf(error) };
    }

    for (;;) {
      if (signal?.aborted === true) {
        await this.#cancel(task.taskId, "request cancelled by caller");
        return { ok: false, reason: "cancelled", taskId: task.taskId };
      }
      const current = await this.#tasks.get(task.taskId);
      if (current === undefined) return { ok: false, reason: "device-error", error: "task vanished", taskId: task.taskId };

      if (current.state === "done") {
        const outcome = current.outcome;
        if (outcome !== null && outcome.kind === "done") {
          return {
            ok: true,
            value: outcome.value ?? null,
            summary: outcome.summary,
            taskId: task.taskId,
          };
        }
        return { ok: false, reason: "device-error", error: "done without a done outcome", taskId: task.taskId };
      }
      if (current.state === "failed") {
        const error = current.outcome !== null && current.outcome.kind === "failed" ? current.outcome.error : "";
        return { ok: false, reason: classifyError(error), error, taskId: task.taskId };
      }
      if (current.state === "cancelled") {
        return { ok: false, reason: "cancelled", taskId: task.taskId };
      }

      // The device stopped pulling while we were waiting: say so now instead of letting the
      // caller sit through the whole deadline to learn the same thing.
      const live = this.#agents.get(agentId);
      if (!live || live.online !== true) return { ok: false, reason: "offline", taskId: task.taskId };

      if (this.#now() >= deadlineAt) {
        // Leave nothing claimable behind: an expired answer is worse than no answer.
        await this.#cancel(task.taskId, "request timed out");
        return { ok: false, reason: "timeout", taskId: task.taskId };
      }
      await sleep(this.#pollMs);
    }
  }

  async #cancel(taskId, reason) {
    try {
      await this.#tasks.cancel(taskId, reason, this.#now());
    } catch {
      // Cancelling is housekeeping; a race with the device's own report is not an error.
    }
  }
}

/**
 * Which reason a device-side failure maps to.
 *
 * The device is the only one that can know whether a path was outside the workspace roots
 * (`denied`) or the op is not implemented there (`unsupported`); it says so in the error text,
 * and this keeps that verdict instead of flattening it to "failed".
 * @param error - the failure text the device reported.
 * @returns one of `denied` / `unsupported` / `device-error`.
 */
export function classifyError(error) {
  const text = String(error ?? "");
  if (/^\s*denied\b/i.test(text)) return "denied";
  if (/^\s*unsupported\b/i.test(text)) return "unsupported";
  return "device-error";
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
