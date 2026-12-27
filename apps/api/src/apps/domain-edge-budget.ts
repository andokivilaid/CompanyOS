import { appDomainEdgeBudgets } from '@kortix/db';
import { sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { DomainEdgeError, type DomainEdge } from './domain-edge';

/**
 * Edge operations one account gets a minute: an attach, a status read or a
 * detach, each a few Cloudflare calls. Every account shares the deployment's
 * one Cloudflare token, so no account may spend more than its share of it.
 */
export const EDGE_OPERATIONS_PER_MINUTE = 12;
const PER_SECOND = EDGE_OPERATIONS_PER_MINUTE / 60;

/**
 * Spend one edge operation of the account's budget, as of `now`. False when
 * the budget is spent. The budget is a token bucket in Postgres, so every web
 * process and the worker spend from the same one: 12 at once, then one every
 * 5 s. A clock that runs behind another process's refills nothing.
 */
export async function spendEdgeOperation(accountId: string, now: Date): Promise<boolean> {
  const at = sql`${now.toISOString()}::timestamptz`;
  const refilled = sql`least(${EDGE_OPERATIONS_PER_MINUTE}::float8, b.tokens + greatest(0, extract(epoch from (${at} - b.refilled_at)))::float8 * ${PER_SECOND}::float8)`;
  const rows = (await db.execute(sql`
    insert into ${appDomainEdgeBudgets} as b (account_id, tokens, refilled_at)
    values (${accountId}::uuid, ${EDGE_OPERATIONS_PER_MINUTE - 1}::float8, ${at})
    on conflict (account_id) do update
      set tokens = ${refilled} - 1, refilled_at = greatest(b.refilled_at, ${at})
      where ${refilled} >= 1
    returning b.account_id
  `)) as unknown as Array<{ account_id: string }>;
  return rows.length > 0;
}

/** Why an edge operation did not run: the account's budget is spent. */
export const edgeBudgetSpent = () => new DomainEdgeError(
  'app_domain_edge_busy',
  `this account used its ${EDGE_OPERATIONS_PER_MINUTE} edge operations of the last minute`,
);

/**
 * `edge` with every operation spent from the account's budget first. An
 * operation past the budget throws `app_domain_edge_busy` and calls nothing.
 * The direct edge (self-host) calls no shared API, so it spends nothing.
 */
export function budgetedEdge(edge: DomainEdge, accountId: string, now: Date): DomainEdge {
  if (edge.kind !== 'cloudflare') return edge;
  const spend = async () => {
    if (!(await spendEdgeOperation(accountId, now))) throw edgeBudgetSpent();
  };
  return {
    kind: edge.kind,
    attach: async (hostname) => {
      await spend();
      return edge.attach(hostname);
    },
    status: async (hostname, edgeHostnameId) => {
      await spend();
      return edge.status(hostname, edgeHostnameId);
    },
    detach: async (hostname, edgeHostnameId) => {
      await spend();
      return edge.detach(hostname, edgeHostnameId);
    },
  };
}
