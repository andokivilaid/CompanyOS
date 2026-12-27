/**
 * What a push to the repository may not bring into the config while GitHub
 * sync is on: rights over who has access.
 *
 * Whoever pushes decides what agents say, read and run, without a level in
 * Kortix: the setting says so, and it ends when the sync is turned off. An
 * agent that may change members, roles, groups, rules or credentials is
 * different: its pusher runs it once and keeps that access for good. Nobody
 * is named here to hold the right (a normal save asks its writer,
 * `kortixPermissionsBeyondCaller`; a push has none), so nobody may give it.
 * It is given in Kortix, and the sync then finds both sides equal.
 *
 * Refused: a permission of that class an agent or a `default` session gains
 * (`all` and an ungoverned manifest hold every one), and any change of the
 * rules on the `kortix` connector, which decide whether such an action of an
 * agent, or of a `default` session, asks a person first.
 */
import type { AgentGrant } from '@kortix/db';
import type { ConfigChangeRefused } from '@kortix/api-contract';
import { isHumanOnlyAction, toLegacyAction, toWorkspaceAction } from '@kortix/shared/workspace-actions';
import { AGENT_DEFAULT_CEILING } from '../../iam/agent-principal';
import { changedPolicySet, DEFAULT_TARGET, findPermissionBeyond } from '../../iam/grant-escalation';
import { KORTIX_CONNECTOR_SLUG } from '../../iam/kortix-rules';
import { canonicalConnectorAlias } from '../../shared/connector-alias';
import type { CompiledVersion } from '../config-volume/record';
import { canonicalJson } from '../trigger-events/canonical-json';
import { grantsOf, parsedManifest, refused } from './apply-change';

export const SYNCED_ACCESS_CHANGE_CODE = 'synced_access_change';

type Side = Pick<CompiledVersion, 'valid'> & { manifest: (Pick<NonNullable<CompiledVersion['manifest']>, 'path' | 'content'> & Partial<NonNullable<CompiledVersion['manifest']>>) | null };

/** Actions inside a workspace that give a person access to it, or a new workspace. */
const WORKSPACE_ACCESS: ReadonlySet<string> = new Set(['project.members.manage', 'project.create']);

/**
 * True for an action whose effect stays after the sync is off: credentials,
 * money and deletes (`HUMAN_ONLY`), and every account action (members, groups,
 * roles, rules, tokens) but a plain read. A new account action counts until
 * it is named a read.
 */
export function givesLastingAccess(action: string): boolean {
  const legacy = toLegacyAction(action);
  if (isHumanOnlyAction(legacy) || WORKSPACE_ACCESS.has(legacy)) return true;
  return !legacy.startsWith('project.') && !legacy.endsWith('.read');
}

const isTable = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** Every rule a manifest holds on the `kortix` connector outside its agents, as one comparable text. */
function kortixRules(side: Side): string {
  const raw = parsedManifest(side as CompiledVersion) ?? {};
  const connectors = Array.isArray(raw.connectors) ? raw.connectors.filter(isTable) : [];
  const policies = Array.isArray(raw.policies) ? raw.policies.filter(isTable) : [];
  return canonicalJson([
    connectors.filter((c) => typeof c.slug === 'string' && canonicalConnectorAlias(c.slug.trim()) === KORTIX_CONNECTOR_SLUG),
    policies.filter((p) => typeof p.match === 'string' && p.match.trim().toLowerCase().startsWith(`${KORTIX_CONNECTOR_SLUG}.`)),
  ]);
}

const kortixSetOnly = (grant: AgentGrant | undefined): AgentGrant | undefined => {
  if (!grant) return undefined;
  const only = (map: Record<string, string> | undefined) => Object.fromEntries(Object.entries(map ?? {}).filter(([slug]) => slug === '*' || canonicalConnectorAlias(slug) === KORTIX_CONNECTOR_SLUG));
  return { ...grant, policySets: only(grant.policySets), policyDigests: only(grant.policyDigests) };
};

/** A `default` session with no `default_agent`: it follows no agent's rules. */
const NO_AGENT: AgentGrant = { agent: DEFAULT_TARGET, permissions: [], connectors: [], env: [], apps: [] };

/** What every refusal of a push ends with. */
export const IN_KORTIX = 'A push cannot do that: make this change in Kortix, then the sync goes on.';

/** Why the change from `before` to `after` may not come from a push; null when it may. */
export async function syncedRightsRefusal(before: Side, after: Side): Promise<ConfigChangeRefused | null> {
  const [was, now] = [grantsOf(before as CompiledVersion), grantsOf(after as CompiledVersion)];
  const refuse = (what: string, agent?: string) => {
    const file = (agent && after.manifest?.imports?.origins.agents[agent]) || after.manifest?.path || before.manifest?.path;
    return refused(403, SYNCED_ACCESS_CHANGE_CODE, `${what} ${IN_KORTIX}`, file ? { paths: [file] } : {});
  };

  const beyond = await findPermissionBeyond({ mayGive: async (action) => !givesLastingAccess(action), allPermissions: AGENT_DEFAULT_CEILING, before: was, after: now });
  if (beyond) {
    const action = toWorkspaceAction(beyond.action);
    if (beyond.governance || beyond.target === DEFAULT_TARGET) return refuse(`This change lets a session with no agent of its own run with ${action}, a right over who has access.`);
    return refuse(`This change gives agent "${beyond.target}" ${action}, a right over who has access.`, beyond.target);
  }
  for (const [agent, grant] of now) {
    if (changedPolicySet(kortixSetOnly(was.get(agent)), kortixSetOnly(grant)!)) return refuse(`This change edits the rules agent "${agent}" follows in Kortix.`, agent);
  }
  // Each agent keeps its rules when `default_agent` names another one, but a session with no agent of its own does not.
  const [ranAs, runsAs] = [was.governance.defaultGrant, now.governance.defaultGrant];
  if (changedPolicySet(kortixSetOnly(ranAs ?? NO_AGENT), kortixSetOnly(runsAs ?? NO_AGENT)!)) return refuse('This change edits the rules a session with no agent of its own follows in Kortix.');
  if (kortixRules(before) !== kortixRules(after)) return refuse('This change edits the rules agents follow in Kortix.');
  return null;
}
