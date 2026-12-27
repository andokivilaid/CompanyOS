import {
  AGENT_FILES_DIR,
  AGENT_OWN_POLICY_SET_PREFIX,
  agentOwnPolicySetName,
  MANIFEST_FILENAME,
  POLICY_SETS_UNSUPPORTED_PROVIDERS,
  policySetNameError,
} from '@kortix/manifest-schema';

/**
 * Connector policy sets: named rule lists on one connector that an agent is
 * given with `agents.<a>.policy_sets.<slug>` in kortix.yaml. The connector's
 * own `policies:` are the base rules. The API owns the shape; these helpers
 * are what the Tools tab and the agent editor need on top of it.
 */

/**
 * Channel and computer connectors have no kortix.yaml entry, so they cannot
 * carry sets (the API answers 400 `policy_sets_unsupported`). The switcher is
 * hidden there.
 */
export function supportsPolicySets(provider: string | null | undefined): boolean {
  return !(POLICY_SETS_UNSUPPORTED_PROVIDERS as readonly string[]).includes(
    (provider ?? '').trim().toLowerCase(),
  );
}

/**
 * An agent's own rule set, written inline in its YAML block
 * (`agents.<a>.policy_sets.<slug>: { policies }`) and stored on the connector
 * as `@<agent>` (decision AD41). With `agent`: that agent's own set only.
 * Only the YAML block writes it: the rules editor shows it read-only.
 */
export function isAgentOwnStoredSet(name: string | null | undefined, agent?: string): boolean {
  if (!name?.startsWith(AGENT_OWN_POLICY_SET_PREFIX)) return false;
  return agent === undefined || name === agentOwnPolicySetName(agent);
}

/**
 * The stored sets one agent may run under: every shared set, and its own
 * `@<agent>` set. Another agent's own set is never offered (the access route
 * refuses it). No agent (the connector page): no `@` set at all.
 */
export function ruleSetsForAgent(names: readonly string[], agent: string | null): string[] {
  return names.filter((name) => !isAgentOwnStoredSet(name) || (agent !== null && isAgentOwnStoredSet(name, agent)));
}

/**
 * The file that holds an agent's YAML block: `agents/<name>.yaml` once
 * `path_access` has split the agents out, else the root manifest. A manifest
 * at another path, or a block in an `imports:` file, is not read here.
 */
export function agentBlockFile(agent: string, pathAccess: boolean): string {
  return pathAccess ? `${AGENT_FILES_DIR}/${agent}.yaml` : MANIFEST_FILENAME;
}

export type PolicySetNameProblem = 'invalid' | 'taken';

/**
 * Why a name cannot be used for a new or renamed set, or null. `current` is
 * the set being renamed: keeping its own name is not a clash.
 */
export function policySetNameProblem(
  name: string,
  existing: readonly string[],
  current: string | null = null,
): PolicySetNameProblem | null {
  if (policySetNameError(name)) return 'invalid';
  if (name !== current && existing.includes(name)) return 'taken';
  return null;
}

/** The react-query key of one connector's set list. */
export function connectorPolicySetsKey(projectId: string, slug: string) {
  return ['connector-policy-sets', projectId, slug] as const;
}

/** The react-query key of one rule list: the base rules (`null`) or one set. */
export function connectorPoliciesKey(projectId: string, slug: string, policySet: string | null) {
  return ['connector-policies', projectId, slug, policySet] as const;
}

/** A starting point for a new set. `empty` inherits every tool from the base rules. */
export type PolicySetTemplate = 'empty' | 'read_only' | 'ask_before_writes';

export const POLICY_SET_TEMPLATES: readonly PolicySetTemplate[] = ['read_only', 'ask_before_writes', 'empty'];

/** The name a template proposes. */
export const TEMPLATE_NAME: Record<PolicySetTemplate, string> = {
  empty: '',
  read_only: 'read_only',
  ask_before_writes: 'ask_before_writes',
};
