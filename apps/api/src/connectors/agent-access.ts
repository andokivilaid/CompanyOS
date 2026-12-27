/**
 * Reads and writes of `agent_connector_access`: what an agent may do on a
 * connector, one row per account it may run as, each with its rule set.
 * The decisions are pure, in `iam/agent-connector-access.ts`.
 *
 * Every principal that carries an agent grant gets its rows joined here
 * (`joinAgentConnectorAccess`), on the request that resolves it: a change
 * applies from the next call.
 */
import type { AgentConnectorAccessEntry, AgentGrant } from '@kortix/db';
import { agentConnectorAccess, connectorConnections, connectorPolicySets, connectors } from '@kortix/db';
import { AGENT_OWN_POLICY_SET_PREFIX, OWN_POLICY_SET_REF, agentOwnPolicySetName, agentOwnRuleSet } from '@kortix/manifest-schema';
import { isBuiltInConnector } from '@kortix/shared/built-in-connectors';
import { and, eq, inArray, isNull, notInArray, or } from 'drizzle-orm';
import { withConnectorAccess } from '../iam/agent-connector-access';
import { canonicalConnectorAlias } from '../shared/connector-alias';
import { recordAuditEvent } from '../shared/audit';
import { db } from '../shared/db';

/** Every access row of these agents in one project, by agent name. */
export async function loadAgentConnectorAccess(
  projectId: string,
  agentNames: readonly string[],
): Promise<Map<string, AgentConnectorAccessEntry[]>> {
  const names = [...new Set(agentNames.filter(Boolean))];
  const byAgent = new Map<string, AgentConnectorAccessEntry[]>();
  if (names.length === 0) return byAgent;
  const rows = await db
    .select({
      agentName: agentConnectorAccess.agentName,
      slug: connectors.slug,
      connectionId: agentConnectorAccess.connectionId,
      policySet: agentConnectorAccess.policySet,
      isDefault: agentConnectorAccess.isDefault,
    })
    .from(agentConnectorAccess)
    .innerJoin(connectors, eq(connectors.connectorId, agentConnectorAccess.connectorId))
    .where(and(eq(agentConnectorAccess.projectId, projectId), inArray(agentConnectorAccess.agentName, names)));
  for (const { agentName, ...entry } of rows) {
    const list = byAgent.get(agentName);
    if (list) list.push(entry);
    else byAgent.set(agentName, [entry]);
  }
  return byAgent;
}

/** The grant and its ancestors' grants, each with its access rows joined. One read. */
export async function joinAgentConnectorAccess(
  projectId: string,
  agentGrant: AgentGrant | null,
  ancestorGrants: readonly (AgentGrant | null)[],
): Promise<{ agentGrant: AgentGrant | null; ancestorGrants: (AgentGrant | null)[] }> {
  const names = [agentGrant, ...ancestorGrants].flatMap((grant) => (grant?.agent ? [grant.agent] : []));
  if (names.length === 0) return { agentGrant, ancestorGrants: [...ancestorGrants] };
  const byAgent = await loadAgentConnectorAccess(projectId, names);
  const join = (grant: AgentGrant | null) => withConnectorAccess(grant, (grant && byAgent.get(grant.agent)) ?? []);
  return { agentGrant: join(agentGrant), ancestorGrants: ancestorGrants.map(join) };
}

export interface AgentAccessInput {
  /** Null for a connector with no account (Kortix, Kortix Toolbox). */
  connection_id: string | null;
  /** Null = the connector's base rules. */
  policy_set: string | null;
  default?: boolean;
}

export type SetAgentAccessResult =
  | { ok: true; entries: AgentConnectorAccessEntry[] }
  | { ok: false; status: 400 | 403 | 404 | 409; code: string; error: string };

/**
 * Decision AD53 (Drive-style Access Plan A7.4, A7.6; fail closed): a save of
 * an agent's accounts on a connector keeps every account the saver cannot
 * see, and replaces only the accounts the saver sees. The saver sees what
 * the access view shows them (`agent-access-view.ts`): workspace accounts
 * and their own private accounts. Another member's private account that the
 * request does not name stays as it was: its rule set and its default flag
 * (the database path keeps its row; the YAML path, `agent-access-yaml.ts`,
 * keeps its entry in place). A default that is such an account stays the
 * default: a request that marks another default, or a save that would make
 * such an account the default, answers 409 {@link DEFAULT_ACCOUNT_NOT_YOURS_CODE}.
 * False: the request replaces every account of the agent on the connector,
 * on both paths.
 */
export const SAVE_KEEPS_ACCOUNTS_THE_SAVER_CANNOT_SEE = true;

/** The 409 of a save that would move the default away from, or onto, an account the saver cannot see (AD53). */
export const DEFAULT_ACCOUNT_NOT_YOURS_CODE = 'default_account_not_yours';

/** Why a save refused (AD53): the default account is, or would become, one the saver cannot see. */
export type KeptDefaultRefusal = 'second_default' | 'would_become_default';

/**
 * Whether the save keeps an account whose private owner is `owner` (a user
 * id; null: a workspace account): another member's private account, with
 * {@link SAVE_KEEPS_ACCOUNTS_THE_SAVER_CANNOT_SEE}. `saver`: the person saving.
 */
export function keptFromSaver(owner: string | null | undefined, saver: string | null): boolean {
  const who = (id: string | null | undefined) => id?.trim().toLowerCase() || null;
  return SAVE_KEEPS_ACCOUNTS_THE_SAVER_CANNOT_SEE && who(owner) !== null && who(owner) !== who(saver);
}

/** The 409 answer of a {@link KeptDefaultRefusal} on agent `agentName` × connector `slug`: the same sentences on both paths. */
export function keptDefaultRefusal(refusal: KeptDefaultRefusal, agentName: string, slug: string): { status: 409; code: string; error: string } {
  const where = `${agentName} on ${slug}`;
  return {
    status: 409,
    code: DEFAULT_ACCOUNT_NOT_YOURS_CODE,
    error:
      refusal === 'second_default'
        ? `The default account of ${where} is another member's private account, and only its owner can change that. Save without marking a default, or ask its owner.`
        : `After this save, another member's private account would become the default account of ${where}, and only its owner can make it the default. Keep one of your accounts, or ask its owner.`,
  };
}

/**
 * Replace what one agent may do on one connector: the accounts it runs as,
 * each with its rule set. The rows of accounts `userId` cannot see stay
 * ({@link SAVE_KEEPS_ACCOUNTS_THE_SAVER_CANNOT_SEE}, AD53). An empty list
 * removes the other rows; with none left, kortix.yaml decides again. A
 * private account is given only by its owner; an account owned by an agent
 * is reachable by nobody and never given. One row is the default (the first
 * when none is marked).
 */
export async function setAgentConnectorAccess(input: {
  projectId: string;
  accountId: string;
  userId: string;
  agentName: string;
  slug: string;
  entries: readonly AgentAccessInput[];
}): Promise<SetAgentAccessResult> {
  const fail = (status: 400 | 403 | 404 | 409, code: string, error: string): SetAgentAccessResult => ({ ok: false, status, code, error });
  const [connector] = await db
    .select({ connectorId: connectors.connectorId, slug: connectors.slug })
    .from(connectors)
    .where(and(eq(connectors.projectId, input.projectId), eq(connectors.slug, input.slug)))
    .limit(1);
  if (!connector) return fail(404, 'connector_not_found', `No connector "${input.slug}" in this workspace.`);
  const builtIn = isBuiltInConnector(connector.slug);

  const ids = input.entries.map((entry) => entry.connection_id);
  if (new Set(ids).size !== ids.length) return fail(400, 'duplicate_account', 'Each account appears once.');
  if (builtIn ? ids.some((id) => id !== null) || ids.length > 1 : ids.some((id) => id === null)) {
    return fail(
      400,
      'invalid_account',
      builtIn
        ? `${connector.slug} has no accounts: it acts as its caller. Send one entry with connection_id null.`
        : 'Each entry names an account (connection_id).',
    );
  }
  const [accounts, sets, held] = await Promise.all([
    ids.some(Boolean)
      ? db
          .select({
            connectionId: connectorConnections.connectionId,
            connectorId: connectorConnections.connectorId,
            ownerType: connectorConnections.ownerType,
            ownerId: connectorConnections.ownerId,
            status: connectorConnections.status,
          })
          .from(connectorConnections)
          .where(inArray(connectorConnections.connectionId, ids.filter((id): id is string => id !== null)))
      : Promise.resolve([]),
    db.select({ name: connectorPolicySets.name }).from(connectorPolicySets).where(eq(connectorPolicySets.connectorId, connector.connectorId)),
    // AD53: the agent's rows on the connector, with the owner of each account.
    SAVE_KEEPS_ACCOUNTS_THE_SAVER_CANNOT_SEE
      ? db
          .select({
            connectionId: agentConnectorAccess.connectionId,
            isDefault: agentConnectorAccess.isDefault,
            ownerType: connectorConnections.ownerType,
            ownerId: connectorConnections.ownerId,
          })
          .from(agentConnectorAccess)
          .leftJoin(connectorConnections, eq(connectorConnections.connectionId, agentConnectorAccess.connectionId))
          .where(
            and(
              eq(agentConnectorAccess.projectId, input.projectId),
              eq(agentConnectorAccess.agentName, input.agentName),
              eq(agentConnectorAccess.connectorId, connector.connectorId),
            ),
          )
      : Promise.resolve([]),
  ]);
  for (const entry of input.entries) {
    // An agent's own set, inline in its YAML block (`@<agent>`, AD41), is that agent's alone.
    const othersOwn = entry.policy_set?.startsWith(AGENT_OWN_POLICY_SET_PREFIX) && entry.policy_set !== agentOwnPolicySetName(input.agentName);
    if (entry.policy_set !== null && (othersOwn || !sets.some((set) => set.name === entry.policy_set))) {
      return fail(400, 'policy_set_missing', `${connector.slug} has no rule set "${entry.policy_set}".`);
    }
    if (entry.connection_id === null) continue;
    const account = accounts.find((a) => a.connectionId === entry.connection_id);
    if (!account || account.connectorId !== connector.connectorId || account.status !== 'active') {
      return fail(404, 'account_not_found', `No active ${connector.slug} account ${entry.connection_id}.`);
    }
    if (account.ownerType === 'agent') return fail(400, 'account_not_givable', 'No caller can reach this account (its owner type is agent). Connect a workspace or personal account, then give that one.');
    if (account.ownerType === 'member' && account.ownerId !== input.userId) {
      return fail(403, 'account_owner_only', "Only the person who owns a private account can give it to an agent.");
    }
  }

  // AD53: the rows of another member's private accounts the request does not name stay (the checks above
  // refuse naming one). Such a default stays the default; a save that leaves only them, none the default: 409.
  const kept = held.filter((row) => row.ownerType === 'member' && keptFromSaver(row.ownerId, input.userId) && !ids.includes(row.connectionId));
  const keptDefault = kept.some((row) => row.isDefault);
  const marked = input.entries.findIndex((entry) => entry.default === true);
  if (keptDefault && marked >= 0) return { ok: false, ...keptDefaultRefusal('second_default', input.agentName, connector.slug) };
  if (kept.length > 0 && !keptDefault && input.entries.length === 0) {
    return { ok: false, ...keptDefaultRefusal('would_become_default', input.agentName, connector.slug) };
  }
  const defaultIndex = input.entries.length === 0 || keptDefault ? -1 : marked >= 0 ? marked : 0;
  const keptIds = kept.map((row) => row.connectionId!);
  const entries: AgentConnectorAccessEntry[] = input.entries.map((entry, index) => ({
    slug: connector.slug,
    connectionId: entry.connection_id,
    policySet: entry.policy_set,
    isDefault: index === defaultIndex,
  }));
  await db.transaction(async (tx) => {
    await tx
      .delete(agentConnectorAccess)
      .where(
        and(
          eq(agentConnectorAccess.projectId, input.projectId),
          eq(agentConnectorAccess.agentName, input.agentName),
          eq(agentConnectorAccess.connectorId, connector.connectorId),
          keptIds.length > 0 ? or(isNull(agentConnectorAccess.connectionId), notInArray(agentConnectorAccess.connectionId, keptIds)) : undefined,
        ),
      );
    if (entries.length === 0) return;
    await tx.insert(agentConnectorAccess).values(
      entries.map((entry) => ({
        projectId: input.projectId,
        agentName: input.agentName,
        connectorId: connector.connectorId,
        connectionId: entry.connectionId,
        policySet: entry.policySet,
        isDefault: entry.isDefault,
        grantedBy: input.userId,
      })),
    );
  });
  await recordAuditEvent({
    accountId: input.accountId,
    projectId: input.projectId,
    actorType: 'human',
    actorUserId: input.userId,
    agentName: input.agentName,
    source: 'connectors',
    action: 'connector.agent_access.set',
    outcome: 'success',
    resourceType: 'connector',
    resourceId: connector.connectorId,
    metadata: {
      agent: input.agentName,
      connector: connector.slug,
      accounts: entries.map((entry) => ({ connection_id: entry.connectionId, policy_set: entry.policySet, default: entry.isDefault })),
    },
  });
  return { ok: true, entries };
}

// ─── path_access on: the agents' YAML is the access rows (Drive-style Access Plan A1.5) ───

/**
 * The rule set of the one row an agent gets on a connector whose `accounts`
 * entries name no account the workspace holds, or only under a rule set the
 * connector does not declare; also of a built-in connector's row whose
 * `policy_sets.<slug>` names a set the connector does not declare. No set can
 * have this name (`POLICY_SET_NAME_RE` refuses `!`), so the gateway blocks
 * every call there (`policy_set_missing`): an entry that resolves to nothing
 * fails closed. A row with no account and no set would let the call run as
 * any account the session reaches.
 */
export const UNRESOLVED_ACCOUNT_POLICY_SET = '!account-unresolved';

/** Fence scope of the access rows (connectors/sync.ts `withConnectorSyncWrite`). */
export const AGENT_ACCESS_SCOPE = 'agent-access';

type AccessTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

interface AccessRow {
  agentName: string;
  connectorId: string;
  connectionId: string | null;
  policySet: string | null;
  isDefault: boolean;
}

export interface AgentAccessReconcile {
  inserted: number;
  deleted: number;
  /** The (agent, connector) pairs whose rows changed. */
  changed: Array<{ agent: string; connector: string }>;
}

const tableOf = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

/** The set names each connector entry of the manifest declares (`connectors[].policy_sets`), by canonical slug. */
function declaredPolicySets(connectorEntries: unknown): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const entry of Array.isArray(connectorEntries) ? connectorEntries : []) {
    const row = tableOf(entry);
    if (!row || typeof row.slug !== 'string') continue;
    out.set(canonicalConnectorAlias(row.slug.trim()), new Set(Object.keys(tableOf(row.policy_sets) ?? {}).map((name) => name.trim())));
  }
  return out;
}

/**
 * Whether `block` holds its own set inline on connector `slug` (`policy_sets.<slug>` as a table): what `own` names.
 * A `kortix` set of permission rules only is no rule set (AD95, `agentOwnRuleSet`).
 */
const holdsInlineSet = (block: Record<string, unknown>, slug: string) =>
  Object.entries(tableOf(block.policy_sets) ?? {}).some(([key, set]) => canonicalConnectorAlias(key.trim()) === slug && agentOwnRuleSet(slug, set) !== null);

/**
 * The rows the agents' blocks say: `accounts.<slug>` (account connectors) and
 * `policy_sets.<slug>` (built-in connectors). A set reference resolves only
 * to a set the connector entry declares (`declared`), or, `own` or an inline
 * table, to the agent's own `@<agent>`: never to another agent's set. An
 * account entry under any other name is not given; a built-in connector's
 * row under one gets {@link UNRESOLVED_ACCOUNT_POLICY_SET}. The manifest
 * validation refuses such a file already; this holds for any version.
 */
function desiredAccessRows(
  agents: Record<string, unknown>,
  connectorBySlug: ReadonlyMap<string, string>,
  accounts: ReadonlyArray<{ connectionId: string; connectorId: string; ownerType: string; ownerId: string | null; label: string; status: string }>,
  declared: ReadonlyMap<string, ReadonlySet<string>>,
): AccessRow[] {
  const out: AccessRow[] = [];
  const declares = (slug: string, set: string) => !set.startsWith(AGENT_OWN_POLICY_SET_PREFIX) && declared.get(slug)?.has(set) === true;
  for (const [agentName, value] of Object.entries(agents)) {
    const block = tableOf(value);
    if (!block) continue;
    for (const [key, set] of Object.entries(tableOf(block.policy_sets) ?? {})) {
      const slug = canonicalConnectorAlias(key.trim());
      const connectorId = connectorBySlug.get(slug);
      if (!connectorId || !isBuiltInConnector(slug)) continue;
      const name = typeof set === 'string' ? set.trim() : null;
      const policySet = name ? (declares(slug, name) ? name : UNRESOLVED_ACCOUNT_POLICY_SET) : agentOwnRuleSet(slug, set) ? agentOwnPolicySetName(agentName) : null;
      if (policySet) out.push({ agentName, connectorId, connectionId: null, policySet, isDefault: true });
    }
    for (const [key, list] of Object.entries(tableOf(block.accounts) ?? {})) {
      const slug = canonicalConnectorAlias(key.trim());
      const connectorId = connectorBySlug.get(slug);
      if (!connectorId || isBuiltInConnector(slug) || !Array.isArray(list)) continue;
      const entries = list.map((entry) => tableOf(entry) ?? {});
      const marked = entries.findIndex((entry) => entry.default === true);
      const rows: AccessRow[] = [];
      entries.forEach((entry, index) => {
        const label = typeof entry.account === 'string' ? entry.account.trim() : '';
        const owner = typeof entry.owner === 'string' ? entry.owner.trim() : null;
        const account = accounts.find(
          (a) =>
            a.connectorId === connectorId &&
            a.status === 'active' &&
            a.label.trim() === label &&
            (owner ? a.ownerType === 'member' && a.ownerId === owner : a.ownerType === 'project'),
        );
        if (!label || !account || rows.some((row) => row.connectionId === account.connectionId)) return;
        const set = typeof entry.policy_set === 'string' ? entry.policy_set.trim() : '';
        const policySet = set === '' ? null : set === OWN_POLICY_SET_REF ? (holdsInlineSet(block, slug) ? agentOwnPolicySetName(agentName) : undefined) : declares(slug, set) ? set : undefined;
        // A set the connector does not declare (another agent's `@<agent>` among them): the account is not given.
        if (policySet === undefined) return;
        rows.push({ agentName, connectorId, connectionId: account.connectionId, policySet, isDefault: index === (marked >= 0 ? marked : 0) });
      });
      out.push(...(rows.length > 0 ? rows : [{ agentName, connectorId, connectionId: null, policySet: UNRESOLVED_ACCOUNT_POLICY_SET, isDefault: false }]));
    }
  }
  return out;
}

/** One (agent, connector) group's rows as one comparable value. */
const groupValue = (rows: readonly AccessRow[]) =>
  rows
    .map((row) => `${row.connectionId ?? ''}|${row.policySet ?? ''}|${row.isDefault}`)
    .sort()
    .join(',');

/**
 * With `path_access` on, make `agent_connector_access` what the agents'
 * blocks say (`agents`: the merged manifest's map; `connectors`: its
 * connector entries, whose `policy_sets` keys are the sets a row may name).
 * Each (agent, connector) whose rows differ is deleted and written again;
 * rows of an agent the manifest does not declare go. `tx` is one fenced sync write
 * (connectors/sync.ts); the caller records {@link auditAgentAccessSync}.
 */
export async function reconcileAgentConnectorAccess(
  tx: AccessTx,
  input: { projectId: string; agents: Record<string, unknown>; connectors: unknown },
): Promise<AgentAccessReconcile> {
  const projectConnectors = await tx
    .select({ connectorId: connectors.connectorId, slug: connectors.slug })
    .from(connectors)
    .where(eq(connectors.projectId, input.projectId));
  const connectorBySlug = new Map(projectConnectors.map((c) => [canonicalConnectorAlias(c.slug), c.connectorId]));
  const slugOf = new Map(projectConnectors.map((c) => [c.connectorId, c.slug]));
  const wantsAccounts = Object.values(input.agents).some((block) => tableOf(tableOf(block)?.accounts) !== null);
  const accounts = wantsAccounts
    ? await tx
        .select({
          connectionId: connectorConnections.connectionId,
          connectorId: connectorConnections.connectorId,
          ownerType: connectorConnections.ownerType,
          ownerId: connectorConnections.ownerId,
          label: connectorConnections.label,
          status: connectorConnections.status,
        })
        .from(connectorConnections)
        .where(eq(connectorConnections.projectId, input.projectId))
    : [];
  const desired = desiredAccessRows(input.agents, connectorBySlug, accounts, declaredPolicySets(input.connectors));
  const current = await tx
    .select({
      accessId: agentConnectorAccess.accessId,
      agentName: agentConnectorAccess.agentName,
      connectorId: agentConnectorAccess.connectorId,
      connectionId: agentConnectorAccess.connectionId,
      policySet: agentConnectorAccess.policySet,
      isDefault: agentConnectorAccess.isDefault,
    })
    .from(agentConnectorAccess)
    .where(eq(agentConnectorAccess.projectId, input.projectId));
  const group = <R extends AccessRow>(rows: readonly R[]) => {
    const out = new Map<string, R[]>();
    for (const row of rows) out.set(`${row.agentName}\u0000${row.connectorId}`, [...(out.get(`${row.agentName}\u0000${row.connectorId}`) ?? []), row]);
    return out;
  };
  const want = group(desired);
  const have = group(current);
  const changedKeys = [...new Set([...want.keys(), ...have.keys()])].filter((key) => groupValue(want.get(key) ?? []) !== groupValue(have.get(key) ?? [])).sort();
  if (changedKeys.length === 0) return { inserted: 0, deleted: 0, changed: [] };
  const stale = changedKeys.flatMap((key) => (have.get(key) ?? []).map((row) => row.accessId));
  const fresh = changedKeys.flatMap((key) => want.get(key) ?? []);
  if (stale.length > 0) await tx.delete(agentConnectorAccess).where(inArray(agentConnectorAccess.accessId, stale));
  if (fresh.length > 0) await tx.insert(agentConnectorAccess).values(fresh.map((row) => ({ projectId: input.projectId, ...row, grantedBy: null })));
  const changed = changedKeys.map((key) => {
    const [agent, connectorId] = key.split('\u0000') as [string, string];
    return { agent, connector: slugOf.get(connectorId) ?? connectorId };
  });
  return { inserted: fresh.length, deleted: stale.length, changed };
}

/** The one audit event of a reconcile that changed rows, after its transaction committed. Names agents and connectors, never an account. */
export async function auditAgentAccessSync(projectId: string, accountId: string, result: AgentAccessReconcile): Promise<void> {
  await recordAuditEvent({
    accountId,
    projectId,
    actorType: 'system',
    source: 'connector_sync',
    action: 'connector.agent_access.sync',
    outcome: 'success',
    resourceType: 'project',
    resourceId: projectId,
    metadata: { inserted: result.inserted, deleted: result.deleted, changed: result.changed.slice(0, 50) },
  });
}
