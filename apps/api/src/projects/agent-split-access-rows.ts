/**
 * The database side of the access move at the switch of `path_access`
 * (owner decision M5, `agent-split-access.ts`): the project's access rows as
 * the plan reads them, their hash, and the stored sets and rows that follow
 * an own set that moved inline.
 *
 * The hash (`count:max(updated_at):md5`) covers every access row of the
 * project. The switch reads it before the rows, and the flag write compares
 * it again inside its transaction (feature-flags/write.ts): a row written in
 * between refuses the switch with 409 `agent_split_access_moved`, and the
 * flag stays off.
 */
import { agentConnectorAccess, connectorConnections, connectorPolicySets, connectors } from '@kortix/db';
import { agentOwnPolicySetName } from '@kortix/manifest-schema';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import type { MovedOwnSet, SplitAccessInput, SplitAccessRow } from './agent-split-access';

type Executor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

const access = agentConnectorAccess;

/** The hash of a project with no access row (`md5('')`). */
export const NO_AGENT_ACCESS_HASH = '0:-:d41d8cd98f00b204e9800998ecf8427e';

/** The hash of every access row of `projectId`: changes on any insert, delete or update. */
export async function agentAccessHash(projectId: string, executor: Executor = db): Promise<string> {
  const field = (column: unknown) => sql`coalesce(${column}::text, '-')`;
  const [row] = await executor
    .select({
      count: sql<number>`count(*)::int`,
      at: sql<string | null>`max(${access.updatedAt})::text`,
      digest: sql<string>`md5(coalesce(string_agg(concat_ws('|', ${access.accessId}, ${access.agentName}, ${access.connectorId}, ${field(access.connectionId)}, ${field(access.policySet)}, ${access.isDefault}), ',' order by ${access.accessId}), ''))`,
    })
    .from(access)
    .where(eq(access.projectId, projectId));
  return `${row?.count ?? 0}:${row?.at ?? '-'}:${row?.digest ?? ''}`;
}

/**
 * Every access row of `projectId`, joined to its connector's slug and stored
 * set names, and to its account when the account is of the same connector.
 * The hash is read first: a row written after it makes the hash differ later.
 */
export async function loadSplitAccess(projectId: string): Promise<SplitAccessInput> {
  const hash = await agentAccessHash(projectId);
  const rows = await db
    .select({
      agent: access.agentName,
      connector: connectors.slug,
      connectorId: access.connectorId,
      connectionId: access.connectionId,
      policySet: access.policySet,
      isDefault: access.isDefault,
      accountConnectorId: connectorConnections.connectorId,
      label: connectorConnections.label,
      ownerType: connectorConnections.ownerType,
      ownerId: connectorConnections.ownerId,
      status: connectorConnections.status,
    })
    .from(access)
    .innerJoin(connectors, eq(connectors.connectorId, access.connectorId))
    .leftJoin(connectorConnections, eq(connectorConnections.connectionId, access.connectionId))
    .where(eq(access.projectId, projectId))
    .orderBy(access.agentName, connectors.slug, access.accessId);
  if (rows.length === 0) return { rows: [], hash };
  const connectorIds = [...new Set(rows.map((r) => r.connectorId))];
  const sets = await db
    .select({ connectorId: connectorPolicySets.connectorId, name: connectorPolicySets.name })
    .from(connectorPolicySets)
    .where(inArray(connectorPolicySets.connectorId, connectorIds));
  const stored = new Map<string, string[]>();
  for (const set of sets) stored.set(set.connectorId, [...(stored.get(set.connectorId) ?? []), set.name]);
  return {
    hash,
    rows: rows.map(
      (r): SplitAccessRow => ({
        agent: r.agent,
        connector: r.connector,
        connectionId: r.connectionId,
        account:
          r.connectionId !== null && r.label !== null && r.accountConnectorId === r.connectorId
            ? { label: r.label, ownerType: r.ownerType!, ownerId: r.ownerId, status: r.status! }
            : null,
        policySet: r.policySet,
        isDefault: r.isDefault,
        storedSets: stored.get(r.connectorId) ?? [],
      }),
    ),
  };
}

/**
 * After the version that moved own sets inline is saved: each moved set's
 * rows name `@<agent>`, and the stored set `@<agent>` exists (a copy of the
 * old one, unless the access sync stored it already). The rows never name a
 * set the version removed, even with the flag still off (while git serves the
 * workspace, they change with the flag write instead). One transaction.
 * `moved` when the hash at its start is not `expected` (a row was written
 * after the plan read them); `hash` is the hash after its writes.
 */
export async function retireMovedOwnSets(projectId: string, expected: string, moves: readonly MovedOwnSet[], executor: Executor = db): Promise<{ moved: boolean; hash: string }> {
  return executor.transaction(async (tx) => {
    const moved = (await agentAccessHash(projectId, tx)) !== expected;
    for (const move of moves) {
      const [connector] = await tx
        .select({ id: connectors.connectorId })
        .from(connectors)
        .where(and(eq(connectors.projectId, projectId), eq(connectors.slug, move.connector)))
        .limit(1);
      if (!connector) continue;
      const own = agentOwnPolicySetName(move.agent);
      await tx.execute(sql`
        insert into ${connectorPolicySets} (connector_id, name, description, policies)
        select connector_id, ${own}, description, policies from ${connectorPolicySets}
        where connector_id = ${connector.id} and name = ${move.from}
        on conflict do nothing`);
      await tx
        .update(access)
        .set({ policySet: own, updatedAt: sql`now()` })
        .where(and(eq(access.projectId, projectId), eq(access.agentName, move.agent), eq(access.connectorId, connector.id), eq(access.policySet, move.from)));
    }
    return { moved, hash: await agentAccessHash(projectId, tx) };
  });
}
