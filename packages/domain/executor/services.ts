/**
 * The contracts between our own plugins.
 *
 * Cordis wires plugins together by *name*: one plugin calls `ctx.provide("something")`, another
 * lists `"something"` in its `inject`. That is a fine mechanism and a terrible source of truth —
 * the name is a bare string in two places, and when one side is renamed or removed nothing fails
 * loudly. It just never activates.
 *
 * This repository has already paid for that: a transport entry once injected `astronexus` long
 * after that service had moved, so it would silently never have mounted if it were switched on.
 * So the names
 * live here, once, as constants, and the reading side goes through a typed accessor:
 *
 *   - the providing plugin passes `GATEWAY_SERVICE` to `ctx.provide`;
 *   - the consuming plugin calls `readGatewayService(ctx)` and gets a typed handle;
 *   - `services/dsh/tests/plugin-wiring.test.ts` walks the composed patch and fails when an
 *     `inject` name is neither provided by one of our plugins nor known to come from DSH.
 *
 * Only plugin *services* belong here. Domain stores and pure logic keep their own modules.
 *
 * @module @astronexus/dsh-domain/executor/services
 */
import type { AgentRegistry } from "./registry.ts";
import type { RequestPayload, TaskOutcome, TaskStore } from "./contracts.ts";
import type { BootRequest, BootSnapshot } from "../memory/contracts.ts";
import type { ExperienceHit, ExperienceSearchQuery } from "../experience/contracts.ts";

/** The connection layer: queue, device registry, and the waiting half of requests. */
export const GATEWAY_SERVICE = "astronexusGateway";

/** The memory plugin's read-mostly handle, used to build delegation briefs. */
export const MEMORY_SERVICE = "astronexusMemory";

/** The workspace trust root: which directories a workspace may reach, on which device. */
export const WORKSPACE_SERVICE = "astronexusWorkspaces";

/** One request the gateway will put to a device and wait for. */
export interface GatewayRequest {
  /** Device to ask; it must be online and granted `fs.read`. */
  readonly agentId: string;
  /** Which operation. `exec` is deliberately not in this version (docs/26 §五). */
  readonly op: RequestPayload["op"];
  /** Where the device should look. The device validates this against its own roots. */
  readonly root: { readonly device: string; readonly path: string };
  readonly args?: Readonly<Record<string, unknown>>;
  /** How long to wait; defaults to the gateway's configuration. */
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

/**
 * Why there is no answer. Each one calls for a different fix, which is the whole reason they are
 * not collapsed into "failed" (docs/26 §六).
 */
export type GatewayAnswerReason =
  | "offline"
  | "denied"
  | "unsupported"
  | "device-error"
  | "timeout"
  | "cancelled";

/** The answer to one `GatewayRequest`. */
export type GatewayAnswer =
  | {
      readonly ok: true;
      readonly value: unknown;
      readonly summary: string;
      readonly taskId: string;
    }
  | {
      readonly ok: false;
      readonly reason: GatewayAnswerReason;
      readonly error?: string;
      readonly taskId?: string;
    };

/**
 * What the gateway plugin provides. Anything that talks to a device reads this instead of opening
 * its own store: one writer, one notion of "online", one place leases are reaped.
 */
export interface GatewayService {
  /** The task queue. Single writer: this plugin owns the lifecycle, not the consumer. */
  readonly tasks: TaskStore;
  /** The device registry: who exists, what they were granted, whether they are reachable. */
  readonly agents: AgentRegistry;
  readonly leaseTtlMs: number;
  /** After this long without a `hello` or `pull`, a device stops being a routing candidate. */
  readonly staleAfterMs: number;
  /** Ask one device one bounded question and wait for the answer. */
  request(request: GatewayRequest): Promise<GatewayAnswer>;
  /** Whether this deployment can accept inbound device connections at all. */
  readonly inbound: boolean;
}

/**
 * What the memory plugin provides to its siblings.
 *
 * Deliberately narrow: `store` and the event stores stay inside the memory plugin so a sibling
 * cannot start writing memory rows behind the single-writer rule. A consumer may read the prompt
 * snapshot and search experience; nothing else is part of the contract.
 */
export interface MemoryService {
  readonly projectId: string | null;
  /** The startup snapshot: the text injected at `order 1200`, rebuilt on demand. */
  boot(request?: BootRequest): BootSnapshot;
  /** Situational experience lookup used to brief an executor. */
  searchSync(query: ExperienceSearchQuery): readonly ExperienceHit[];
}

/** One directory of a workspace, as the trust root records it. */
export interface WorkspaceRoot {
  readonly device: string;
  readonly path: string;
  readonly name?: string;
  readonly role: string;
  readonly mode: string;
}

/** A workspace as listed for a caller that only needs to know it exists. */
export interface WorkspaceSummary {
  readonly workspaceId: string;
  readonly name: string;
  readonly rootCount: number;
}

/**
 * Picking one directory out of a workspace.
 *
 * `ok: false` is not an error: "this workspace has no root matching what you asked for" is a
 * fact the caller must report as such (docs/25 §选目录确定性). The reasons stay separate so a
 * tool can say "no such root" instead of "something failed".
 */
export type WorkspaceResolution =
  | {
      readonly ok: true;
      readonly intent: "read" | "write";
      readonly root: WorkspaceRoot;
      readonly workspaceId: string;
      readonly workspaceName: string;
      /** More than one root matched: the pick is still deterministic, but worth reporting. */
      readonly ambiguous: boolean;
      readonly candidates: readonly string[];
    }
  | {
      readonly ok: false;
      readonly intent: "read" | "write";
      readonly reason: string;
      readonly candidates: readonly string[];
    };

/**
 * What the workspace plugin provides. Read-only on purpose: a sibling must not write the trust
 * root behind the plugin's back (that is what the workspace_* tools are for).
 */
export interface WorkspaceService {
  /** Resolve one directory of one workspace by id, name or unique id prefix. */
  resolve(
    reference: string,
    options?: {
      readonly name?: string;
      readonly device?: string;
      readonly intent?: "read" | "write";
    },
  ): Promise<WorkspaceResolution>;
  /** Every workspace in the trust root, for tools that list them. */
  list(): Promise<readonly WorkspaceSummary[]>;
}

/** The shape a Cordis plugin context has for our purposes; a subset, not DSH's type. */
interface ServiceContext {
  get?(service: string): unknown;
  readonly [service: string]: unknown;
}

/**
 * Read a service without making it a hard `inject`.
 *
 * Some consumers live in profiles that omit the provider (a worker profile has no approval chain,
 * a headless profile has no web server). A hard `inject` would keep them from mounting at all, so
 * they read optionally and decide what to do when it is missing.
 * @param ctx - plugin context.
 * @param service - service name.
 * @returns the service, or undefined when nobody provides it.
 */
function readOptional(ctx: unknown, service: string): unknown {
  const context = ctx as ServiceContext;
  try {
    if (typeof context.get === "function") return context.get(service) ?? context[service];
    return context[service];
  } catch {
    return undefined;
  }
}

/**
 * The gateway service, or a thrown error naming the missing dependency.
 *
 * Failing here is better than half-working without a queue: a plugin that delegates tasks with no
 * gateway would accept calls and drop them.
 * @param ctx - plugin context.
 * @returns the gateway service.
 * @throws when no gateway is composed with this plugin.
 */
export function readGatewayService(ctx: unknown): GatewayService {
  const service = readOptional(ctx, GATEWAY_SERVICE);
  if (service === undefined || service === null) {
    throw new Error(
      `this plugin requires the gateway service (${GATEWAY_SERVICE}); compose @astronexus/dsh-plugin-gateway before it`,
    );
  }
  return service as GatewayService;
}

/**
 * The memory service, or undefined when the profile has no memory plugin.
 * @param ctx - plugin context.
 * @returns the memory service, if composed.
 */
export function readMemoryService(ctx: unknown): MemoryService | undefined {
  const service = readOptional(ctx, MEMORY_SERVICE);
  if (service === undefined || service === null) return undefined;
  return service as MemoryService;
}

/**
 * The workspace service, or a thrown error naming the missing dependency.
 * @param ctx - plugin context.
 * @returns the workspace trust root service.
 * @throws when no workspace plugin is composed with this plugin.
 */
export function readWorkspaceService(ctx: unknown): WorkspaceService {
  const service = readOptional(ctx, WORKSPACE_SERVICE);
  if (service === undefined || service === null) {
    throw new Error(
      `this plugin requires the workspace service (${WORKSPACE_SERVICE}); compose @astronexus/dsh-plugin-workspace before it`,
    );
  }
  return service as WorkspaceService;
}

/**
 * Narrow a device's report to the value a caller asked for, or explain what came back instead.
 * Kept here so the classification of a `request` outcome has exactly one implementation.
 * @param outcome - what the device reported.
 * @returns the value, or undefined for any non-done outcome.
 */
export function requestValue(outcome: TaskOutcome | null): unknown {
  if (outcome === null || outcome.kind !== "done") return undefined;
  return outcome.value ?? null;
}
