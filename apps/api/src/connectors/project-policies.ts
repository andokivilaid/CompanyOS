import { jsonRows } from '../shared/json-rows';
import { projectsView } from '../workspaces/rows';
import { peekRequestMemo } from '../lib/request-context';
/**
 * The workspace's project-level rules (`policies:` in kortix.yaml), and the
 * `kortix` connector's own rules, as the rule engine reads them. Small on
 * purpose: the agent rule gate runs inside auth on every agent request and
 * loads only this.
 */
import { requestMemo } from '../lib/request-context';
import { agentConnectorAccess, connectorPolicies, connectorPolicySets, connectorProjectPolicies, connectors } from '@kortix/db';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { type Policy, type PolicyAction, parseStoredConditions } from './policy';
import { config } from '../config';
import type { AgentGrant } from '@kortix/db';
import { agentPolicySet } from '../iam/agent-scope';
import { KORTIX_CONNECTOR_SLUG, decideAgentBoundary, isKortixPolicy, type KortixRuleDecision } from '../iam/kortix-rules';

export function toPolicy(r: { match: string; action: PolicyAction; position: number; conditions: unknown }): Policy {
  return {
    match: r.match,
    action: r.action,
    position: r.position,
    // Conditions are re-validated on READ, never trusted from storage.
    ...parseStoredConditions(r.conditions),
  };
}

/** One stored set's rules → `Policy[]`, or null when the stored shape is not
 *  a rule list (read as a missing set: the caller blocks). */
export function policiesOfStoredSet(raw: unknown): Policy[] | null {
  if (!Array.isArray(raw)) return null;
  const out: Policy[] = [];
  for (const [position, rule] of raw.entries()) {
    if (!rule || typeof rule !== 'object') return null;
    const { match, action, conditions } = rule as Record<string, unknown>;
    if (typeof match !== 'string' || (action !== 'always_run' && action !== 'require_approval' && action !== 'block')) {
      return null;
    }
    out.push(toPolicy({ match, action, position, conditions }));
  }
  return out;
}

/**
 * The rule gate and the gateway read the same rows in one request: read once
 * per request (`requestMemo`). The sync that rewrites them drops the memo.
 */
export function loadProjectPoliciesFor(projectId: string): Promise<Policy[]> {
  return requestMemo(projectPoliciesMemoKey(projectId), async () => {
    const rows = await db.select().from(connectorProjectPolicies).where(eq(connectorProjectPolicies.projectId, projectId));
    return rows.map((r) => toPolicy({ ...r, action: r.action as PolicyAction }));
  });
}

export const projectPoliciesMemoKey = (projectId: string) => `connector_project_policies:${projectId}`;

/** One gate read. Keep the project/account pair together for the session principal check. */
export function gateProject(projectId: string) {
  return requestMemo(`gate-project:${projectId}`, async () => {
    const policies = db.select({ match: connectorProjectPolicies.match, action: connectorProjectPolicies.action,
      position: connectorProjectPolicies.position, conditions: connectorProjectPolicies.conditions })
      .from(connectorProjectPolicies).where(eq(connectorProjectPolicies.projectId, projectId));
    const [row] = await db.select({ accountId: projectsView.accountId, repoUrl: projectsView.repoUrl,
      defaultBranch: projectsView.defaultBranch, manifestPath: projectsView.manifestPath, metadata: projectsView.metadata,
      policies: jsonRows(policies), platformId: connectors.connectorId })
      .from(projectsView).leftJoin(connectors, and(eq(connectors.projectId, projectsView.projectId),
        eq(connectors.slug, KORTIX_CONNECTOR_SLUG))).where(eq(projectsView.projectId, projectId)).limit(1);
    return row;
  });
}

/** The rows {@link loadGateRules} reads of the `kortix` connector and one agent's access to it. */
interface PlatformRows {
  connectorId: string;
  rules: Parameters<typeof toPolicy>[0][];
  /** The agent's access row on the connector (no connection): its set name, null for no set. Empty: no row. */
  access: { policySet: string | null }[];
}

/**
 * Everything the agent rule gate decides a request with, in one statement
 * (two when the agent is assigned a rule set): the gate runs on every request
 * of every agent, and reading these one after another was most of its time.
 *
 * The project's rules stay in the request, as `loadProjectPoliciesFor` keeps
 * them, and with `keepMetadata` the project's metadata, as
 * `requestProjectMetadata` keeps it. `keepProject`: also the row `gateProject`
 * reads, for a connector call. The connector's rules do not stay: a later
 * read in the same request ({@link loadPlatformConnectorRules}) reads again.
 */
export async function loadGateRules(
  projectId: string,
  agentName: string | null,
  manifestSetName: string | null,
  opts: { keepMetadata: boolean; keepProject: boolean },
): Promise<{ projectPolicies: Policy[]; own: PlatformConnectorRules }> {
  const ruleColumns = (t: typeof connectorPolicies | typeof connectorProjectPolicies) => ({ match: t.match, action: t.action, position: t.position, conditions: t.conditions });
  const kortix = and(eq(connectors.projectId, projectId), eq(connectors.slug, KORTIX_CONNECTOR_SLUG));
  const [row] = await db
    .select({
      accountId: projectsView.accountId,
      repoUrl: projectsView.repoUrl,
      defaultBranch: projectsView.defaultBranch,
      manifestPath: projectsView.manifestPath,
      metadata: projectsView.metadata,
      policies: jsonRows(db.select(ruleColumns(connectorProjectPolicies)).from(connectorProjectPolicies).where(eq(connectorProjectPolicies.projectId, projectId))),
      platformId: connectors.connectorId,
      rules: jsonRows(
        db.select(ruleColumns(connectorPolicies)).from(connectorPolicies).innerJoin(connectors, eq(connectors.connectorId, connectorPolicies.connectorId)).where(kortix),
      ),
      access: jsonRows(
        db
          // `json_agg` names a field by its SQL name: without the alias the set would read as absent.
          .select({ policySet: sql<string | null>`${agentConnectorAccess.policySet}`.as('policySet') })
          .from(agentConnectorAccess)
          .innerJoin(connectors, eq(connectors.connectorId, agentConnectorAccess.connectorId))
          .where(and(kortix, eq(agentConnectorAccess.projectId, projectId), eq(agentConnectorAccess.agentName, agentName ?? ''), isNull(agentConnectorAccess.connectionId))),
      ),
    })
    .from(projectsView)
    .leftJoin(connectors, and(eq(connectors.projectId, projectsView.projectId), eq(connectors.slug, KORTIX_CONNECTOR_SLUG)))
    .where(eq(projectsView.projectId, projectId))
    .limit(1);
  const projectPolicies = await requestMemo(projectPoliciesMemoKey(projectId), async () => row?.policies.map(toPolicy) ?? []);
  if (opts.keepProject) await requestMemo(`gate-project:${projectId}`, async () => row);
  if (opts.keepMetadata) await requestMemo(`project-metadata:${projectId}`, async () => row?.metadata);
  const platform = row?.platformId ? { connectorId: row.platformId, rules: row.rules, access: agentName ? row.access : [] } : null;
  return { projectPolicies, own: await platformRulesOf(platform, manifestSetName) };
}

async function platformRulesOf(platform: PlatformRows | null, manifestSetName: string | null): Promise<PlatformConnectorRules> {
  if (!platform) return { connectorPolicies: [], setPolicies: manifestSetName ? null : undefined };
  const [access] = platform.access;
  const name = access ? access.policySet : manifestSetName;
  const connectorRules = platform.rules.map(toPolicy);
  if (!name) return { connectorPolicies: connectorRules, setPolicies: undefined };
  const [set] = await db
    .select({ policies: connectorPolicySets.policies })
    .from(connectorPolicySets)
    .where(and(eq(connectorPolicySets.connectorId, platform.connectorId), eq(connectorPolicySets.name, name)))
    .limit(1);
  return { connectorPolicies: connectorRules, setPolicies: set ? policiesOfStoredSet(set.policies) : null };
}

/** The rules {@link loadPlatformConnectorRules} answers for one agent. */
export interface PlatformConnectorRules {
  connectorPolicies: Policy[];
  /** Undefined: no set assigned. Null: assigned but missing (the caller blocks). */
  setPolicies: Policy[] | null | undefined;
}

/**
 * A platform connector's own rules and, when the agent is assigned one, its
 * rule set on it, by project. The gate decides a direct API call with them,
 * exactly as the gateway decides a call through the connector.
 * `setPolicies`: undefined = no set assigned, null = assigned but missing
 * (the caller blocks).
 */
export async function loadPlatformConnectorRules(
  projectId: string,
  slug: string,
  manifestSetName: string | null,
  /** The calling agent: its access row on this connector, when it has one, names the set. */
  agentName?: string | null,
): Promise<PlatformConnectorRules> {
  const [rules] = await loadPlatformConnectorRulesForAgents(projectId, slug, [{ agentName: agentName ?? null, manifestSetName }]);
  return rules!;
}

/**
 * {@link loadPlatformConnectorRules} for many agents at once, in the order of
 * `agents`: the same answer for each, in at most four statements however many
 * agents there are (the connector, its rules, the agents' access rows, the
 * named sets). A reader that decides every agent of a workspace (what each
 * agent reads on its own, decision AD83) reads with this, never once per agent.
 */
export async function loadPlatformConnectorRulesForAgents(
  projectId: string,
  slug: string,
  agents: ReadonlyArray<{ agentName: string | null; manifestSetName: string | null }>,
): Promise<PlatformConnectorRules[]> {
  if (agents.length === 0) return [];
  const gate = slug === KORTIX_CONNECTOR_SLUG ? peekRequestMemo<Awaited<ReturnType<typeof gateProject>>>(`gate-project:${projectId}`) : undefined;
  const [row] = gate ? [{ id: (await gate)?.platformId }] : await db
    .select({ id: connectors.connectorId })
    .from(connectors)
    .where(and(eq(connectors.projectId, projectId), eq(connectors.slug, slug)))
    .limit(1);
  const connectorId = row?.id;
  if (!connectorId) return agents.map(({ manifestSetName }) => ({ connectorPolicies: [], setPolicies: manifestSetName ? null : undefined }));
  const names = [...new Set(agents.flatMap(({ agentName }) => (agentName ? [agentName] : [])))];
  const access = new Map<string, string | null>();
  if (names.length > 0) {
    const rows = await db
      .select({ agentName: agentConnectorAccess.agentName, policySet: agentConnectorAccess.policySet })
      .from(agentConnectorAccess)
      .where(
        and(
          eq(agentConnectorAccess.projectId, projectId),
          inArray(agentConnectorAccess.agentName, names),
          eq(agentConnectorAccess.connectorId, connectorId),
          isNull(agentConnectorAccess.connectionId),
        ),
      );
    // One row per agent: the access row with no connection (the single read took the first).
    for (const r of rows) if (!access.has(r.agentName)) access.set(r.agentName, r.policySet);
  }
  const setNameOf = ({ agentName, manifestSetName }: { agentName: string | null; manifestSetName: string | null }) =>
    agentName && access.has(agentName) ? access.get(agentName)! : manifestSetName;
  const setNames = [...new Set(agents.flatMap((agent) => {
    const name = setNameOf(agent);
    return name ? [name] : [];
  }))];
  const [rules, sets] = await Promise.all([
    db.select().from(connectorPolicies).where(eq(connectorPolicies.connectorId, connectorId)),
    setNames.length > 0
      ? db
          .select({ name: connectorPolicySets.name, policies: connectorPolicySets.policies })
          .from(connectorPolicySets)
          .where(and(eq(connectorPolicySets.connectorId, connectorId), inArray(connectorPolicySets.name, setNames)))
      : Promise.resolve([]),
  ]);
  const connectorRules = rules.map((r) => toPolicy({ ...r, action: r.action as PolicyAction }));
  const setByName = new Map<string, unknown>();
  for (const set of sets) if (!setByName.has(set.name)) setByName.set(set.name, set.policies);
  return agents.map((agent) => {
    const name = setNameOf(agent);
    return {
      connectorPolicies: connectorRules,
      setPolicies: !name ? undefined : setByName.has(name) ? policiesOfStoredSet(setByName.get(name)) : null,
    };
  });
}

/**
 * May the agent `grant` names configure (or, with `call`, call) `targets`
 * (agent names)? The agent boundary outside the gate: a change-request merge
 * and a push to the default branch, which change agents through git, and the
 * session handlers' backstop for a call. Reads the rules the gate reads.
 * Runs (`always_run`) for a person, an empty list, and with the rules off.
 */
export async function decideAgentBoundaryFor(
  projectId: string,
  grant: AgentGrant | null,
  targets: string[],
  call?: { unattended: boolean },
): Promise<KortixRuleDecision> {
  const run: KortixRuleDecision = { action: 'always_run', source: 'default' };
  if (!grant?.agent || targets.length === 0 || config.KORTIX_AGENT_RULES === false) return run;
  const [stored, own] = await Promise.all([
    loadProjectPoliciesFor(projectId),
    loadPlatformConnectorRules(projectId, KORTIX_CONNECTOR_SLUG, agentPolicySet(grant, KORTIX_CONNECTOR_SLUG), grant.agent),
  ]);
  return (
    decideAgentBoundary({
      projectPolicies: stored.filter(isKortixPolicy),
      setPolicies: own.setPolicies,
      connectorPolicies: own.connectorPolicies,
      boundary: { caller: grant.agent, targets, ...(call ? { kind: 'call' as const, unattended: call.unattended } : {}) },
    }) ?? run
  );
}
