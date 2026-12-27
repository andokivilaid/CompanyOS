/**
 * Per-agent capabilities (Bots v1, flag `kortix_v2_ux`). Pure: no database.
 *
 * A workspace flag decides whether a capability exists in the workspace at
 * all (`agent_vault`, `agent_payments`, `platinum_browser`). Email and phone
 * are channel features, not capabilities. `agent_profiles.capabilities`
 * decides which of those one agent may use, with `kortix_v2_ux` on or off: a
 * stored list is a restriction, and turning the Bots UI off does not lift it.
 * A null list (no row, or a row that sets none) means no per-agent limit:
 * every capability whose workspace flag is on, which is the behavior without
 * Bots.
 *
 * Three places apply the result: the box flag env
 * (projects/lib/feature-flag-env.ts, so kortixd withholds the managed skill),
 * the in-process MCP server (./server.ts, which refuses the call) and the
 * connector access predicate (../principal-access.ts).
 */
import { BOT_CAPABILITIES, type BotCapability } from '@kortix/api-contract';
import { type FeatureFlagKey, resolveFeatureFlag } from '../../feature-flags/registry';
import { type KortixAgentService, perCallerConnectorService } from './host';

/** The workspace flag each capability ships behind. */
export const AGENT_CAPABILITY_FLAGS: Readonly<Record<BotCapability, FeatureFlagKey>> = {
  vault: 'agent_vault',
  payments: 'agent_payments',
  browser: 'platinum_browser',
};

/** The capability behind each Kortix agent service; null: the service is in every session (the Kortix API, the Toolbox). */
const SERVICE_CAPABILITIES: Readonly<Record<KortixAgentService, BotCapability | null>> = {
  vault: 'vault',
  payments: 'payments',
  browser: 'browser',
  kortix: null,
  toolbox: null,
};

// replica-local: an empty set that is never written; every replica holds the same one.
const EMPTY: ReadonlySet<FeatureFlagKey> = new Set();

/** The capability a Kortix agent service needs, or null. */
export function capabilityOfService(service: KortixAgentService): BotCapability | null {
  return SERVICE_CAPABILITIES[service];
}

/** The capability a reserved Kortix agent connector slug needs (`kortix_vault` → `vault`), or null for any other slug. */
export function capabilityOfConnectorSlug(slug: string): BotCapability | null {
  const service = perCallerConnectorService(slug);
  return service ? capabilityOfService(service) : null;
}

/** Is any capability's workspace flag on? When none is, no per-agent list can withhold anything. */
export function anyCapabilityFlagOn(metadata: unknown): boolean {
  return BOT_CAPABILITIES.some((capability) => resolveFeatureFlag(metadata, AGENT_CAPABILITY_FLAGS[capability]));
}

/**
 * The per-agent list as `agent_profiles.capabilities` stores it: null when
 * there is none, else the known capabilities in it. An unknown value is
 * dropped, so a stored list can only narrow, never name a new capability.
 */
export function storedCapabilityList(value: unknown): BotCapability[] | null {
  if (!Array.isArray(value)) return null;
  return BOT_CAPABILITIES.filter((capability) => value.includes(capability));
}

/**
 * The capabilities an agent may use now, in `BOT_CAPABILITIES` order: those
 * whose workspace flag is on and, with a per-agent list (`profileCapabilities`
 * not null), that the list names. No list: every capability whose workspace
 * flag is on. `kortix_v2_ux` does not change the result.
 */
export function resolveAgentCapabilities(metadata: unknown, profileCapabilities: readonly string[] | null | undefined): BotCapability[] {
  const available = BOT_CAPABILITIES.filter((capability) => resolveFeatureFlag(metadata, AGENT_CAPABILITY_FLAGS[capability]));
  const own = profileCapabilities == null ? null : storedCapabilityList(profileCapabilities);
  return own === null ? available : available.filter((capability) => own.includes(capability));
}

/** The capabilities whose workspace flag is on but the agent may not use ({@link resolveAgentCapabilities}). */
export function withheldAgentCapabilities(metadata: unknown, profileCapabilities: readonly string[] | null | undefined): BotCapability[] {
  if (profileCapabilities == null) return [];
  const allowed = new Set(resolveAgentCapabilities(metadata, profileCapabilities));
  return BOT_CAPABILITIES.filter((capability) => resolveFeatureFlag(metadata, AGENT_CAPABILITY_FLAGS[capability]) && !allowed.has(capability));
}

/** The workspace flags the box withholds from an agent: the flags of {@link withheldAgentCapabilities}. Empty for no list. */
export function withheldCapabilityFlags(metadata: unknown, profileCapabilities: readonly string[] | null | undefined): ReadonlySet<FeatureFlagKey> {
  const withheld = withheldAgentCapabilities(metadata, profileCapabilities);
  return withheld.length ? new Set(withheld.map((capability) => AGENT_CAPABILITY_FLAGS[capability])) : EMPTY;
}
