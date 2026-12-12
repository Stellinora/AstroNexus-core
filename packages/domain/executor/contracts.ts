/**
 * Executor framework contract: agent registry, task queue, leases, and capability routing.
 *
 * DSH-free on purpose (see docs/15 §3): the queue is the only abstraction the orchestrator
 * knows. A PC runs `dsh --profile worker` per task; a phone runs a capability-scoped runner over
 * reverse connection. Both are just consumers of the same queue, so neither kind needs a branch
 * in the orchestration layer.
 *
 * The design is documented in docs/20-执行器与任务编排框架.md.
 */

/** Stable executor identity. Config-assigned, never derived from a connection. */
export type AgentId = string;

/** How an executor is reachable. Transport lives outside this contract. */
export type AgentKind = "dsh" | "device";

/** Capabilities an executor may use for routing. `x-*` lets a deployment add its own. */
export type AgentCapability = WellKnownCapability | `x-${string}`;

export type WellKnownCapability =
  | "shell"
  | "fs.read"
  | "fs.write"
  | "git"
  | "http"
  | "notify"
  | "clipboard"
  | "intent"
  | "screenshot"
  | "accessibility"
  | "shizuku"
  | "location"
  | "battery";

/** Execution risk, used to decide whether a call needs human approval. */
export type CapabilityRisk = "low" | "high";

/** One registered executor, as the cloud knows it. */
export interface AgentDescriptor {
  readonly agentId: AgentId;
  readonly kind: AgentKind;
  /** Human-facing name shown in task lists. */
  readonly label: string;
  /** What the executor said it can do, at its last hello. */
  readonly declared: readonly AgentCapability[];
  /** Deployment allow list; the effective set is the intersection (see capabilities.ts). */
  readonly allow: readonly AgentCapability[];
  /** Concurrent tasks the executor accepts; phones default to 1. */
  readonly maxConcurrency: number;
  /** Lease lifetime granted to this executor; short for devices, longer for supervised shells. */
  readonly leaseTtlMs: number;
  /** Memory scope these tasks belong to; null means deployment default. */
  readonly projectId: string | null;
  readonly version?: string;
  /**
   * The deployment vouches for this executor: delegating its high-risk capabilities needs no
   * human. Without it, the approval gate reads `effective` — what the executor *can* do —
   * because the caller's `requires` is a routing hint, not a security boundary.
   */
  readonly trusted: boolean;
  readonly online: boolean;
  readonly lastSeenAt: number | null;
}

export type TaskState = "pending" | "running" | "done" | "failed" | "cancelled";

/** Terminal states never move again. */
export type TerminalTaskState = "done" | "failed" | "cancelled";

/** Why a task exists; used for quota and quiet-hours policy later. */
export type TaskOrigin = "human" | "agent" | "schedule";

/**
 * What a pulled task asks the executor to do.
 *
 * `delegation` is the original shape: a self-contained brief an executor runs end to end.
 * `request` is the request/response layer added for workspaces: a bounded operation whose
 * structured answer comes back in `TaskOutcome.done.value`. See docs/26-端云通信.md.
 */
export type TaskKind = "delegation" | "request";

/** Operations a `request` task may carry. `exec` is deliberately absent from this version. */
export type RequestOp = "probe" | "list" | "read";

/** One directory a request may touch. The path is absolute on `device`. */
export interface RequestRoot {
  readonly device: string;
  readonly path: string;
}

/** The payload of a `request` task: which operation, on which directory, with which arguments. */
export interface RequestPayload {
  readonly op: RequestOp;
  readonly root: RequestRoot;
  readonly args: Readonly<Record<string, unknown>>;
}

/** One delegation request, as the orchestrator submits it. The task id is server-assigned. */
export interface TaskSubmit {
  /** Target executor, or omit to let routing pick by `requires`. */
  readonly agentId?: AgentId;
  /** Self-contained brief. Memory injection happens before submit, never inside the executor. */
  readonly objective: string;
  /** Capabilities the target must have; empty means "any online executor". */
  readonly requires?: readonly AgentCapability[];
  readonly projectId?: string | null;
  /** At most one active task per (agentId, dedupeKey); replays return the existing task. */
  readonly dedupeKey?: string;
  readonly deadlineAt?: number;
  readonly maxAttempts?: number;
  readonly origin?: TaskOrigin;
  /** Defaults to `delegation`. A `request` task carries `payload` instead of a brief. */
  readonly kind?: TaskKind;
  /** Required for `request`, ignored for `delegation`. */
  readonly payload?: RequestPayload;
}

export type TaskOutcome =
  | {
      readonly kind: "done";
      readonly summary: string;
      readonly exitCode?: number;
      /**
       * Structured answer for a `request` task. `summary` stays human-readable; this is what
       * the waiting caller reads. Kept optional so delegation outcomes are unchanged.
       */
      readonly value?: unknown;
    }
  | { readonly kind: "failed"; readonly error: string; readonly retryable: boolean }
  | { readonly kind: "cancelled"; readonly reason: string };

export interface Task {
  readonly taskId: string;
  readonly agentId: AgentId;
  readonly projectId: string | null;
  readonly objective: string;
  readonly requires: readonly AgentCapability[];
  readonly state: TaskState;
  /** Attempts already started; incremented when a lease is granted. */
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly dedupeKey: string | null;
  readonly origin: TaskOrigin;
  /** Present once the request layer is wired; `delegation` when omitted. */
  readonly kind?: TaskKind;
  readonly payload?: RequestPayload | null;
  readonly deadlineAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly startedAt: number | null;
  readonly endedAt: number | null;
  readonly outcome: TaskOutcome | null;
}

/** Exactly one live lease per task; it is what makes an executor the only writer of a report. */
export interface Lease {
  readonly leaseId: string;
  readonly taskId: string;
  readonly agentId: AgentId;
  readonly attempt: number;
  readonly acquiredAt: number;
  readonly expiresAt: number;
}

/** Event kinds worth keeping; `outcome` mirrors the terminal report for stream consumers. */
export type TaskEventKind =
  | "message"
  | "log"
  | "tool-call"
  | "tool-result"
  | "approval"
  | "progress"
  | "outcome";

/** Ordered, append-only stream for one task; `seq` starts at 1 and never repeats. */
export interface TaskEvent {
  readonly taskId: string;
  readonly leaseId: string;
  readonly seq: number;
  readonly at: number;
  readonly kind: TaskEventKind;
  readonly payload: Readonly<Record<string, unknown>>;
}

/**
 * Rolling, human-readable summary an executor writes while it works.
 *
 * The raw `TaskEvent` stream is for audit and reflection; putting it in front of the cloud agent
 * would burn its whole context. `TaskLog` is what the agent reads to answer "how is it going",
 * and what a phone board renders.
 */
export type TaskLogKind = "plan" | "progress" | "blocker" | "decision" | "result";

export interface TaskLogEntry {
  readonly taskId: string;
  readonly leaseId: string;
  readonly at: number;
  readonly kind: TaskLogKind;
  /** One or two sentences, already condensed; never a raw tool payload. */
  readonly text: string;
}

/**
 * Mode B ("remote hands"): the cloud agent keeps its own tool loop and executes individual
 * tools on an executor. Deliberately NOT ACP — an ACP round trip is a whole agent turn, which
 * would make one `read` cost a model call.
 */
export type RemoteToolName = "read" | "write" | "edit" | "glob" | "grep" | "bash";

export interface RemoteToolCall {
  readonly agentId: AgentId;
  readonly tool: RemoteToolName;
  readonly args: Readonly<Record<string, unknown>>;
  /** Working directory on the executor; the caller must pass the same one it planned against. */
  readonly cwd: string;
  readonly timeoutMs?: number;
}

export interface RemoteToolResult {
  readonly ok: boolean;
  readonly output?: string;
  readonly error?: string;
  readonly durationMs: number;
}

/** One persistent channel per executor; callers must not open a connection per call. */
export interface RemoteToolChannel {
  exec(call: RemoteToolCall, signal?: AbortSignal): Promise<RemoteToolResult>;
}

/** What an executor pulls: the task plus the lease it just acquired. */
export interface TaskEnvelope {
  readonly taskId: string;
  readonly lease: Lease;
  /** Present once the request layer is wired; `delegation` when omitted. */
  readonly kind?: TaskKind;
  /** Present exactly when `kind` is `request`. */
  readonly payload?: RequestPayload | null;
  readonly objective: string;
  readonly requires: readonly AgentCapability[];
  readonly projectId: string | null;
  readonly deadlineAt: number | null;
  readonly attempt: number;
}

/** One pull from one executor: how many tasks, how long a lease, at which cloud time. */
export interface ClaimRequest {
  readonly agentId: AgentId;
  readonly capacity: number;
  readonly now: number;
  /** Lease lifetime; the gateway passes the target descriptor's `leaseTtlMs`. */
  readonly leaseTtlMs: number;
}

/**
 * Cloud-side queue and state store. One implementation, SQLite, same database as memory.
 *
 * Invariants the implementation must keep:
 * - `claim` grants at most one live lease per task and increments `attempts`;
 * - `report` and `appendEvent` reject a lease that is not the live one;
 * - `reapExpired` turns an expired `running` lease back into `pending`, or into `failed`
 *   once `maxAttempts` is exhausted, and is safe to run concurrently with `claim`.
 */
export interface TaskStore {
  submit(input: TaskSubmit): Promise<Task>;
  /** Grant up to `capacity` pending tasks to one executor, oldest first. */
  claim(request: ClaimRequest): Promise<readonly TaskEnvelope[]>;
  heartbeat(leaseId: string, now: number): Promise<Lease>;
  report(leaseId: string, outcome: TaskOutcome, now: number): Promise<Task>;
  /** Cancel by task id: a pending task has no lease yet, and a human cancels outcomes, not leases. */
  cancel(taskId: string, reason: string, now: number): Promise<Task>;
  get(taskId: string): Promise<Task | undefined>;
  appendEvent(event: TaskEvent): Promise<void>;
  events(taskId: string, afterSeq?: number): Promise<readonly TaskEvent[]>;
  /** Condensed progress the cloud agent may read; keep this small on purpose. */
  appendLog(entry: TaskLogEntry): Promise<void>;
  readLog(taskId: string, limit?: number): Promise<readonly TaskLogEntry[]>;
  reapExpired(now: number): Promise<readonly Task[]>;
}

/**
 * Transport-agnostic executor protocol. Both backends implement these five calls; only the
 * framing differs (a spawned `dsh` per task for `dsh`, JSON frames over a reverse socket for `device`).
 */
export interface ExecutorClient {
  hello(hello: ExecutorHello): Promise<ExecutorWelcome>;
  /** Acquire work; an empty array means keep polling or wait for the next heartbeat window. */
  pull(leaseIdFreeDemand: ExecutorPullRequest): Promise<ExecutorPullResult>;
  heartbeat(leaseId: string): Promise<{ readonly expiresAt: number }>;
  report(report: ExecutorReport): Promise<{ readonly accepted: boolean }>;
  event(event: TaskEvent): Promise<void>;
}

export interface ExecutorHello {
  readonly agentId: AgentId;
  readonly kind: AgentKind;
  readonly version?: string;
  readonly declared: readonly AgentCapability[];
  readonly maxConcurrency: number;
}

export interface ExecutorWelcome {
  readonly accepted: boolean;
  /** Effective set granted by the deployment, already intersected with `allow`. */
  readonly granted: readonly AgentCapability[];
  readonly leaseTtlMs: number;
  /** Present when `accepted` is false. */
  readonly reason?: string;
}

export interface ExecutorPullRequest {
  /** How many more tasks this executor can take right now. */
  readonly capacity: number;
}

export interface ExecutorPullResult {
  readonly tasks: readonly TaskEnvelope[];
}

export interface ExecutorReport {
  readonly leaseId: string;
  readonly taskId: string;
  readonly outcome: TaskOutcome;
}
