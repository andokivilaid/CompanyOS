import { parseManifestText } from '@kortix/manifest-schema';
import { KORTIX_CONNECTOR_SLUG, KORTIX_TOOLBOX_CONNECTOR_SLUG } from '@kortix/shared/built-in-connectors';
import type { AgentGrantSet } from '@kortix/sdk';

/**
 * Which agents can use which connector, and with which rule set, read from
 * the root kortix.yaml: `agents.<a>.connectors` is the grant and
 * `agents.<a>.policy_sets.<slug>` the set. The connector page's Agents tab and
 * the Rules matrix both read this, and both write through `setAgentScope`.
 *
 * ponytail: agents declared in an `imports:` file are not read. Read the
 * merged grants from the API when it serves them (`GET …/connectors/{slug}/agents`).
 */
export interface AgentConnectorAccess {
  granted: boolean;
  /** The set the agent names on this connector, or null for the base rules. */
  policySet: string | null;
  /** Kortix only: its `kortix_permissions`, the Kortix switch on the agent's page. */
  kortix?: KortixApiState;
  /** Kortix Toolbox: every agent holds it. */
  builtIn?: true;
}

/** `"*"` on, `none` or absent off, a list limited. */
export type KortixApiState = 'on' | 'off' | 'limited';

export interface AgentGrants {
  /** `all`, or the granted slugs. An absent grant is none (deny by default). */
  connectors: 'all' | string[];
  policySets: Record<string, string>;
  kortix: KortixApiState;
}

/** Every declared agent's connector grant and sets, by agent name. Empty when there is no manifest or it does not parse. */
export function manifestAgentGrants(manifestRaw: string | null | undefined): Record<string, AgentGrants> {
  if (!manifestRaw) return {};
  let manifest: Record<string, unknown>;
  try {
    manifest = parseManifestText(manifestRaw);
  } catch {
    return {};
  }
  const agents = manifest.agents;
  if (!agents || typeof agents !== 'object' || Array.isArray(agents)) return {};
  const out: Record<string, AgentGrants> = Object.create(null);
  for (const [name, block] of Object.entries(agents as Record<string, unknown>)) {
    const entry = (block && typeof block === 'object' ? block : {}) as {
      connectors?: unknown;
      policy_sets?: unknown;
      kortix_permissions?: unknown;
      kortix_cli?: unknown;
    };
    const connectors =
      entry.connectors === 'all'
        ? 'all'
        : Array.isArray(entry.connectors)
          ? entry.connectors.filter((slug): slug is string => typeof slug === 'string')
          : [];
    const sets =
      entry.policy_sets && typeof entry.policy_sets === 'object' && !Array.isArray(entry.policy_sets)
        ? Object.fromEntries(
            Object.entries(entry.policy_sets as Record<string, unknown>).filter(
              (pair): pair is [string, string] => typeof pair[1] === 'string',
            ),
          )
        : {};
    out[name] = { connectors, policySets: sets, kortix: kortixApiState(entry.kortix_permissions ?? entry.kortix_cli) };
  }
  return out;
}

function kortixApiState(value: unknown): KortixApiState {
  if (value === '*' || value === 'all') return 'on';
  if (Array.isArray(value) && value.length > 0) return value.includes('*') ? 'on' : 'limited';
  return 'off';
}

export function agentConnectorAccess(grants: AgentGrants | undefined, slug: string): AgentConnectorAccess {
  if (slug === KORTIX_TOOLBOX_CONNECTOR_SLUG) return { granted: true, policySet: grants?.policySets[slug] ?? null, builtIn: true };
  if (slug === KORTIX_CONNECTOR_SLUG) {
    const kortix = grants?.kortix ?? 'off';
    return { granted: kortix !== 'off', policySet: grants?.policySets[slug] ?? null, kortix };
  }
  if (!grants) return { granted: false, policySet: null };
  return {
    granted: grants.connectors === 'all' || grants.connectors.includes(slug),
    policySet: grants.policySets[slug] ?? null,
  };
}

/**
 * The agent's connector grant after giving or taking one connector. Taking one
 * from `all` lists every other connector the project has.
 */
export function withConnectorGrant(
  grants: AgentGrants | undefined,
  slug: string,
  on: boolean,
  allSlugs: readonly string[],
): AgentGrantSet {
  const current = grants?.connectors ?? [];
  if (current === 'all') return on ? 'all' : allSlugs.filter((other) => other !== slug);
  if (on) return current.includes(slug) ? current : [...current, slug];
  return current.filter((other) => other !== slug);
}

/** One rule set of a connector and how many agents use it. */
export interface RuleSetUsage {
  name: string;
  agents: number;
}

/** Each connector's rule sets (`connectors[].policy_sets`) with their agent count, by slug. */
export function connectorRuleSetUsage(manifestRaw: string | null | undefined): Record<string, RuleSetUsage[]> {
  if (!manifestRaw) return {};
  const grants = manifestAgentGrants(manifestRaw);
  let manifest: Record<string, unknown>;
  try {
    manifest = parseManifestText(manifestRaw);
  } catch {
    return {};
  }
  const out: Record<string, RuleSetUsage[]> = Object.create(null);
  for (const entry of Array.isArray(manifest.connectors) ? manifest.connectors : []) {
    const { slug, policy_sets: sets } = (entry ?? {}) as { slug?: unknown; policy_sets?: unknown };
    if (typeof slug !== 'string' || !sets || typeof sets !== 'object' || Array.isArray(sets)) continue;
    out[slug] = Object.keys(sets).map((name) => ({
      name,
      agents: Object.values(grants).filter((agent) => agent.policySets[slug] === name).length,
    }));
  }
  return out;
}
