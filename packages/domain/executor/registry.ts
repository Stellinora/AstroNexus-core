import type {
  AgentCapability,
  AgentDescriptor,
  AgentId,
  AgentKind,
} from "./contracts.ts";
import { effectiveCapabilities, satisfies } from "./capabilities.ts";

/** One executor as it appears in deployment config. Everything beyond `agentId` has a default. */
export interface AgentConfig {
  readonly agentId: AgentId;
  readonly kind?: AgentKind;
  readonly label?: string;
  readonly declared?: readonly AgentCapability[];
  readonly allow?: readonly AgentCapability[];
  readonly maxConcurrency?: number;
  readonly leaseTtlMs?: number;
  readonly projectId?: string | null;
  readonly version?: string;
  /** Override the kind-derived default; mostly useful in tests and single-machine setups. */
  readonly online?: boolean;
  /**
   * The deployment vouches for this executor, so delegating its high-risk capabilities does not
   * need a human. `requires` is a routing hint, never a security boundary: what an executor *can*
   * do is `effective`, and that is what the approval gate reads.
   */
  readonly trusted?: boolean;
}

export interface AgentRegistryOptions {
  readonly leaseTtlMs?: number;
  readonly now?: () => number;
  /**
   * Force the initial reachability of every configured executor. When omitted the kind decides:
   * `dsh` starts online because the cloud drives it outbound, `device` starts offline because a
   * phone must announce itself before it can be handed work.
   */
  readonly onlineByDefault?: boolean;
}

/** Build one descriptor from config, applying the documented defaults. */
export function descriptorFromConfig(
  input: AgentConfig,
  options: AgentRegistryOptions = {},
): AgentDescriptor {
  const kind = input.kind ?? "dsh";
  return {
    agentId: input.agentId,
    kind,
    label: input.label ?? input.agentId,
    declared: [...(input.declared ?? [])],
    allow: [...(input.allow ?? [])],
    maxConcurrency: Math.max(1, Math.floor(input.maxConcurrency ?? 1)),
    leaseTtlMs: input.leaseTtlMs ?? options.leaseTtlMs ?? 5 * 60 * 1000,
    projectId: input.projectId ?? null,
    ...(input.version === undefined ? {} : { version: input.version }),
    trusted: input.trusted === true,
    online: input.online ?? options.onlineByDefault ?? kind === "dsh",
    lastSeenAt: null,
  };
}

interface Entry {
  readonly descriptor: AgentDescriptor;
  online: boolean;
  lastSeenAt: number | null;
  /**
   * What the executor reported at its last `hello`, if it reports one. Kept beside the frozen
   * config so a deploy can tell which device is running which runner build without editing the
   * config of every machine.
   */
  version: string | undefined;
}

/**
 * In-memory view of the deployment's executors: frozen config plus the mutable reachability
 * fact that a transport updates. Task state lives in the store; this is only who is reachable.
 */
export class AgentRegistry {
  readonly #entries = new Map<AgentId, Entry>();
  readonly #now: () => number;

  constructor(configs: readonly AgentConfig[], options: AgentRegistryOptions = {}) {
    this.#now = options.now ?? (() => Date.now());
    for (const config of configs) {
      const descriptor = descriptorFromConfig(config, options);
      this.#entries.set(descriptor.agentId, {
        descriptor,
        online: descriptor.online,
        lastSeenAt: descriptor.lastSeenAt,
        version: descriptor.version,
      });
    }
  }

  get size(): number {
    return this.#entries.size;
  }

  list(): readonly AgentDescriptor[] {
    return [...this.#entries.values()].map((entry) => this.#project(entry));
  }

  get(agentId: AgentId): AgentDescriptor | undefined {
    const entry = this.#entries.get(agentId);
    return entry ? this.#project(entry) : undefined;
  }

  /** Capabilities the deployment actually granted this executor (declared ∩ allow). */
  effective(agentId: AgentId): readonly AgentCapability[] {
    const entry = this.#entries.get(agentId);
    return entry
      ? effectiveCapabilities(entry.descriptor.declared, entry.descriptor.allow)
      : [];
  }

  /** Executors a task with these requirements could run on right now. */
  candidates(requires: readonly AgentCapability[]): readonly AgentDescriptor[] {
    const result: AgentDescriptor[] = [];
    for (const entry of this.#entries.values()) {
      if (!entry.online) continue;
      if (!satisfies(this.effective(entry.descriptor.agentId), requires)) continue;
      result.push(this.#project(entry));
    }
    return result;
  }

  /**
   * A transport saw this executor; it may receive work again.
   * @param agentId - which executor.
   * @param at - cloud time of the handshake.
   * @param version - the build the executor reported, when it reports one. Absent means "no news",
   *   not "no version": an older runner should not erase what a newer one already told us.
   */
  markSeen(agentId: AgentId, at = this.#now(), version?: string): AgentDescriptor | undefined {
    const entry = this.#entries.get(agentId);
    if (!entry) return undefined;
    entry.online = true;
    entry.lastSeenAt = at;
    if (version !== undefined) entry.version = version;
    return this.#project(entry);
  }

  /**
   * Flip executors whose last handshake is older than the window. A phone that was suspended,
   * or whose network died, otherwise stays "online" forever and keeps receiving work that can
   * only be reaped later.
   * @param now - cloud time.
   * @param windowMs - how long a handshake stays credible.
   * @returns the descriptors that were flipped offline.
   */
  expireStale(now: number, windowMs: number): readonly AgentDescriptor[] {
    if (windowMs <= 0) return [];
    const flipped: AgentDescriptor[] = [];
    for (const entry of this.#entries.values()) {
      if (!entry.online || entry.lastSeenAt === null) continue;
      if (now - entry.lastSeenAt <= windowMs) continue;
      entry.online = false;
      flipped.push(this.#project(entry));
    }
    return flipped;
  }

  /** A transport lost this executor; it stops being a routing candidate. */
  markOffline(agentId: AgentId): AgentDescriptor | undefined {
    const entry = this.#entries.get(agentId);
    if (!entry) return undefined;
    entry.online = false;
    return this.#project(entry);
  }

  #project(entry: Entry): AgentDescriptor {
    return {
      ...entry.descriptor,
      online: entry.online,
      lastSeenAt: entry.lastSeenAt,
      // `exactOptionalPropertyTypes` forbids writing `version: undefined`, so spread it only
      // when there is something to say.
      ...(entry.version === undefined ? {} : { version: entry.version }),
    };
  }
}
