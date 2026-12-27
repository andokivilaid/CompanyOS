/**
 * What every agent may do on every connector, in one read: granted or not,
 * the accounts it runs as and the rule set of each, the account a call with
 * no account named runs as, and what is wrong. The agent page's Connectors
 * view and a connector's Agents tab both show it, so the two always agree.
 *
 * An agent's access rows (`agent_connector_access`) decide when it has them;
 * otherwise kortix.yaml does (`agents.<a>.connectors`, `policy_sets`) with
 * the accounts the agent reaches through their sharing.
 */
import type { AgentGrant } from '@kortix/db';
import { connectorConnections, connectorPolicySets, connectors, serviceAccounts } from '@kortix/db';
import { isBuiltInConnector } from '@kortix/shared/built-in-connectors';
import { and, eq, inArray } from 'drizzle-orm';
import { accessEntriesFor, pickAccessAccount } from '../iam/agent-connector-access';
import { agentMayUseConnector, agentPolicySet } from '../iam/agent-scope';
import { listEntitledConnectorConnectionsBatch } from '../projects/surface';
import { db } from '../shared/db';
import { joinAgentConnectorAccess } from './agent-access';
import { KORTIX_CONNECTOR_SLUG } from '../iam/kortix-rules';
import { ensurePlatformConnectors, lacksKortixConnector } from './kortix-agent/ensure';
import { manifestAgentGrantsFor } from './manifest-policies';

export interface AccessAccount {
  connection_id: string;
  label: string;
  owner_type: string;
  is_default: boolean;
}

export interface AccessConnector {
  slug: string;
  name: string;
  policy_sets: string[];
}

export interface AgentAccessCell {
  granted: boolean;
  /** Who decides: the access rows, kortix.yaml, a built-in connector, or nothing. */
  source: 'access' | 'manifest' | 'built_in' | 'none';
  /** The rule set of a call that names no account; null = base rules. */
  policy_set: string | null;
  /** The accounts it runs as, each with its rule set. */
  accounts: Array<{ connection_id: string; label: string; owner_type: string; policy_set: string | null; default: boolean }>;
  /** The account a call that names none runs as. */
  runs_as: { connection_id: string; label: string } | null;
  problem: null | 'no_account' | 'ask_each_time' | 'rule_set_missing';
  /**
   * The default account is one the reader is not shown (another member's
   * private account). A save keeps it the default, and only its owner moves
   * it (AD53): a save that marks another default answers 409
   * `default_account_not_yours`.
   */
  has_hidden_default: boolean;
}

/** One agent × one connector. Pure. `reachable`: the accounts kortix.yaml's grant reaches. */
export function agentAccessCell(
  connector: AccessConnector,
  grant: AgentGrant | null,
  accounts: readonly AccessAccount[],
  reachable: readonly AccessAccount[],
): AgentAccessCell {
  const slug = connector.slug;
  const missing = (set: string | null) => set !== null && !connector.policy_sets.includes(set);
  const rows = accessEntriesFor(grant, slug);
  if (isBuiltInConnector(slug)) {
    const set = rows[0]?.policySet ?? agentPolicySet(grant, slug);
    return { granted: true, source: 'built_in', policy_set: set, accounts: [], runs_as: null, problem: missing(set) ? 'rule_set_missing' : null, has_hidden_default: false };
  }
  if (rows.length > 0) {
    const byId = new Map(accounts.map((a) => [a.connection_id, a]));
    const given = rows.flatMap((row) => {
      const account = row.connectionId ? byId.get(row.connectionId) : undefined;
      return account
        ? [{ connection_id: account.connection_id, label: account.label, owner_type: account.owner_type, policy_set: row.policySet, default: row.isDefault }]
        : [];
    });
    const pick = pickAccessAccount(
      rows,
      null,
      given.map((a) => ({ connectionId: a.connection_id, label: a.label })),
    );
    const runsAs = pick.kind === 'one' ? given.find((a) => a.connection_id === pick.connectionId) ?? null : null;
    const set = runsAs?.policy_set ?? rows[0]!.policySet;
    return {
      granted: true,
      source: 'access',
      policy_set: set,
      accounts: given,
      runs_as: runsAs ? { connection_id: runsAs.connection_id, label: runsAs.label } : null,
      problem: rows.some((row) => missing(row.policySet))
        ? 'rule_set_missing'
        : given.length === 0
          ? 'no_account'
          : runsAs
            ? null
            : 'ask_each_time',
      has_hidden_default: rows.some((row) => row.isDefault && row.connectionId !== null && !byId.has(row.connectionId)),
    };
  }
  if (!grant || !agentMayUseConnector(grant, slug)) {
    return { granted: false, source: 'none', policy_set: null, accounts: [], runs_as: null, problem: null, has_hidden_default: false };
  }
  const set = agentPolicySet(grant, slug);
  const pinned = reachable.find((a) => a.is_default) ?? (reachable.length === 1 ? reachable[0] : undefined);
  return {
    granted: true,
    source: 'manifest',
    policy_set: set,
    accounts: reachable.map((a) => ({ connection_id: a.connection_id, label: a.label, owner_type: a.owner_type, policy_set: set, default: a === pinned })),
    runs_as: pinned ? { connection_id: pinned.connection_id, label: pinned.label } : null,
    problem: missing(set) ? 'rule_set_missing' : reachable.length === 0 ? 'no_account' : pinned ? null : 'ask_each_time',
    has_hidden_default: false,
  };
}

export interface AgentAccessView {
  connectors: Array<AccessConnector & { built_in: boolean; available_accounts: AccessAccount[] }>;
  agents: Array<{ agent: string; cells: Record<string, AgentAccessCell> }>;
}

/** Every declared agent × every enabled connector of a project. Null: the manifest cannot be read. */
/** `viewerUserId`: the person reading. Of the private accounts, only their own are offered. */
export async function agentAccessView(projectId: string, accountId: string, viewerUserId: string): Promise<AgentAccessView | null> {
  const manifestGrants = await manifestAgentGrantsFor(projectId);
  if (!manifestGrants) return null;
  const readConnectorRows = () =>
    db
      .select({
        connectorId: connectors.connectorId,
        projectId: connectors.projectId,
        slug: connectors.slug,
        name: connectors.name,
        providerType: connectors.providerType,
        config: connectors.config,
        enabled: connectors.enabled,
        status: connectors.status,
      })
      .from(connectors)
      .where(and(eq(connectors.projectId, projectId), eq(connectors.enabled, true)));
  let connectorRows = await readConnectorRows();
  // The agent page's Agents and Kortix API views edit the `kortix` rules: a
  // project with no row for it yet gets it here (`kortix-agent/ensure.ts`).
  if (lacksKortixConnector(connectorRows)) {
    await ensurePlatformConnectors(projectId, [KORTIX_CONNECTOR_SLUG]);
    connectorRows = await readConnectorRows();
  }
  // Channels and the computer reach every agent through their own rules.
  const listed = connectorRows.filter((row) => row.providerType !== 'channel' && row.providerType !== 'computer');
  const ids = listed.map((row) => row.connectorId);
  const [sets, accountRows, agentIdentities] = await Promise.all([
    ids.length
      ? db.select({ connectorId: connectorPolicySets.connectorId, name: connectorPolicySets.name }).from(connectorPolicySets).where(inArray(connectorPolicySets.connectorId, ids))
      : [],
    ids.length
      ? db
          .select({
            connectorId: connectorConnections.connectorId,
            connectionId: connectorConnections.connectionId,
            label: connectorConnections.label,
            ownerType: connectorConnections.ownerType,
            ownerId: connectorConnections.ownerId,
            isDefault: connectorConnections.isDefault,
          })
          .from(connectorConnections)
          .where(and(inArray(connectorConnections.connectorId, ids), eq(connectorConnections.status, 'active')))
      : [],
    db
      .select({ serviceAccountId: serviceAccounts.serviceAccountId, name: serviceAccounts.name })
      .from(serviceAccounts)
      .where(eq(serviceAccounts.projectId, projectId)),
  ]);
  const toAccount = (row: (typeof accountRows)[number]): AccessAccount => ({
    connection_id: row.connectionId,
    label: row.label,
    owner_type: row.ownerType,
    is_default: row.isDefault,
  });
  const view: AgentAccessView = {
    connectors: listed
      .map((row) => ({
        slug: row.slug,
        name: row.name,
        built_in: isBuiltInConnector(row.slug),
        policy_sets: sets.filter((set) => set.connectorId === row.connectorId).map((set) => set.name).sort(),
        // Shared accounts, and the reader's own private ones: another member's
        // private account is theirs to give (and to see). Agent, subject and
        // external rows are reachable by nobody (`connection-access.ts`). A
        // built-in connector runs as its caller: it offers none.
        available_accounts: isBuiltInConnector(row.slug)
          ? []
          : accountRows
              .filter((a) => a.connectorId === row.connectorId && (a.ownerType === 'project' || (a.ownerType === 'member' && a.ownerId === viewerUserId)))
              .map(toAccount),
      }))
      .sort((a, b) => Number(b.built_in) - Number(a.built_in) || a.name.localeCompare(b.name)),
    agents: [],
  };
  const saByAgent = new Map(agentIdentities.map((sa) => [sa.name, sa.serviceAccountId]));
  const names = [...manifestGrants.keys()].sort((a, b) => a.localeCompare(b));
  const joined = await joinAgentConnectorAccess(projectId, null, names.map((name) => manifestGrants.get(name)!));
  for (const [index, name] of names.entries()) {
    const grant = joined.ancestorGrants[index] ?? null;
    // The accounts the kortix.yaml grant reaches with no person present: a
    // shared account, or one shared with this agent.
    const reachable = await listEntitledConnectorConnectionsBatch({
      accountId,
      projectId,
      connectors: listed,
      visibility: 'project',
      agentPrincipal: { onBehalfOfUserId: null, agentId: saByAgent.get(name) ?? null },
    });
    const cells: Record<string, AgentAccessCell> = {};
    for (const connector of view.connectors) {
      const row = listed.find((r) => r.slug === connector.slug)!;
      const reach = (reachable.get(row.connectorId) ?? []).map((a) => ({
        connection_id: a.connectionId,
        label: a.label,
        owner_type: a.ownerType,
        is_default: a.isDefault,
      }));
      cells[connector.slug] = agentAccessCell(connector, grant, connector.available_accounts, reach);
    }
    view.agents.push({ agent: name, cells });
  }
  return view;
}
