/**
 * An agent's access to one account: the workspace's rules, Read access, Full
 * access, or its own rules (Customize…). Each but the first is a rule set on
 * the connector:
 *
 *   read-access   shared by every agent with Read access (template `read_access`)
 *   full-access   shared by every agent with Full access (template `full_access`)
 *   <agent>-<account>   one agent's own rules on one account
 *
 * Its own set holds Allow, Ask or Block per tool, edited in the same rules
 * editor as the connector's Rules tab; a tool it does not name follows the
 * workspace's rules. A workspace rule still wins over every level, and a role
 * still caps what an agent reaches in Kortix.
 */
import { agentRuleSetName } from '../connectors/detail/connector-tools';
import { isAgentOwnStoredSet } from '../connectors/tools/policy-sets';

export const READ_ACCESS_SET = 'read-access';
export const FULL_ACCESS_SET = 'full-access';

export type AccessLevel = 'read' | 'full' | 'custom';

/** The rule set of a preset level. */
export function presetSetName(level: Exclude<AccessLevel, 'custom'>): string {
  return level === 'read' ? READ_ACCESS_SET : FULL_ACCESS_SET;
}

/**
 * The level a row's rule set stands for. Null: the workspace's rules, or a set
 * named by hand. The agent's own set inline in its YAML block (`@<agent>`) is
 * its own picks too.
 */
export function levelOfSet(policySet: string | null, agent: string, account: string | null): AccessLevel | null {
  if (policySet === READ_ACCESS_SET) return 'read';
  if (policySet === FULL_ACCESS_SET) return 'full';
  if (policySet && (policySet === customSetName(agent, account) || isAgentOwnStoredSet(policySet, agent))) return 'custom';
  return null;
}

/** The set of one agent's own picks on one account (no account: Kortix). */
export function customSetName(agent: string, account: string | null): string {
  const base = agentRuleSetName(agent);
  if (!account) return base;
  const slug = account
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return slug ? `${base}-${slug}` : base;
}
