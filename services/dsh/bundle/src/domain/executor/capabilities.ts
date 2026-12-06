import type {
  AgentCapability,
  CapabilityRisk,
  WellKnownCapability,
} from "./contracts.ts";

/**
 * Canonical capability table. Risk decides whether a call needs human approval, so an unknown
 * (`x-*`) capability is treated as high risk rather than trusted by default.
 */
export const WELL_KNOWN_CAPABILITIES: Readonly<Record<WellKnownCapability, CapabilityRisk>> = {
  "shell": "high",
  "fs.read": "low",
  "fs.write": "high",
  "git": "high",
  "http": "low",
  "notify": "low",
  "clipboard": "low",
  "intent": "high",
  "screenshot": "high",
  "accessibility": "high",
  "shizuku": "high",
  "location": "high",
  "battery": "low",
};

/** Declaration order for results, so two runs never disagree on ordering. */
const CAPABILITY_ORDER: readonly WellKnownCapability[] = Object.keys(
  WELL_KNOWN_CAPABILITIES,
) as WellKnownCapability[];

/**
 * Effective capabilities: what the executor declared, intersected with what the deployment
 * allows. The allow list wins, which is what lets a compromised device be narrowed without
 * touching the device itself.
 * @param declared - capabilities reported by the executor at hello.
 * @param allow - deployment allow list, or empty for "allow everything declared".
 * @returns the granted set, in canonical order.
 */
export function effectiveCapabilities(
  declared: readonly AgentCapability[],
  allow: readonly AgentCapability[],
): readonly AgentCapability[] {
  if (allow.length === 0) return [...declared];
  const allowed = new Set<AgentCapability>(allow);
  const granted = declared.filter((capability) => allowed.has(capability));
  return [...granted].sort((left, right) => rank(left) - rank(right));
}

/**
 * Whether a held set covers every requirement.
 * @param held - granted capabilities.
 * @param required - capabilities the task needs.
 * @returns true when every requirement is held (an empty requirement needs nothing).
 */
export function satisfies(
  held: readonly AgentCapability[],
  required: readonly AgentCapability[],
): boolean {
  if (required.length === 0) return true;
  const owned = new Set<AgentCapability>(held);
  return required.every((capability) => owned.has(capability));
}

/**
 * Risk of one capability. Unknown `x-*` capabilities count as high risk: a deployment that
 * invents a capability must also declare how dangerous it is.
 * @param capability - capability name.
 * @returns the risk level.
 */
export function capabilityRisk(capability: AgentCapability): CapabilityRisk {
  return WELL_KNOWN_CAPABILITIES[capability as WellKnownCapability] ?? "high";
}

/**
 * Capabilities that need human approval before use.
 * @param capabilities - capabilities to classify.
 * @returns the high-risk subset, in canonical order.
 */
export function highRiskCapabilities(
  capabilities: readonly AgentCapability[],
): readonly AgentCapability[] {
  return capabilities
    .filter((capability) => capabilityRisk(capability) === "high")
    .sort((left, right) => rank(left) - rank(right));
}

/**
 * Declared capabilities this deployment does not know. Reported, not granted: an unrecognised
 * name is never silently allowed.
 * @param declared - capabilities reported by an executor.
 * @returns unknown capability names, sorted.
 */
export function unknownCapabilities(
  declared: readonly AgentCapability[],
): readonly AgentCapability[] {
  const known = new Set<AgentCapability>(CAPABILITY_ORDER);
  return declared.filter((capability) => !known.has(capability)).sort();
}

function rank(capability: AgentCapability): number {
  const index = CAPABILITY_ORDER.indexOf(capability as WellKnownCapability);
  return index === -1 ? CAPABILITY_ORDER.length : index;
}
