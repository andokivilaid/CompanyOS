/**
 * An agent's access rows on its grant (`agent_connector_access`, joined as
 * `grant.connectorAccess`): per connector, the accounts it may run as, each
 * with its rule set. Pure; the reads live in `connectors/agent-access.ts`.
 *
 *   worker › Gmail › Sales team     (default) under "send"
 *                  › Marko's inbox            under "read_only"
 *
 * A connector with rows is granted whatever kortix.yaml lists, its calls run
 * only as those accounts, and the account a call runs as picks the rule set.
 * A connector with no rows keeps the kortix.yaml grant and rule set.
 */
import type { AgentConnectorAccessEntry, AgentGrant } from '@kortix/db';

/** The rows of one connector, default first. */
export function accessEntriesFor(grant: AgentGrant | null | undefined, slug: string): AgentConnectorAccessEntry[] {
  const rows = grant?.connectorAccess?.filter((entry) => entry.slug === slug) ?? [];
  return rows.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
}

/**
 * The rule set a call made as `connectionId` runs under. Null when the agent
 * has no rows for the connector (kortix.yaml decides). `given: false` when it
 * has rows but not this account: the call must not run.
 */
export function accessPolicySet(
  grant: AgentGrant | null | undefined,
  slug: string,
  connectionId: string | null,
): { given: true; policySet: string | null } | { given: false } | null {
  const rows = accessEntriesFor(grant, slug);
  if (rows.length === 0) return null;
  const row = rows.find((entry) => entry.connectionId === connectionId) ?? (connectionId === null ? rows[0] : undefined);
  return row ? { given: true, policySet: row.policySet } : { given: false };
}

export type AccessAccountPick = { kind: 'one'; connectionId: string } | { kind: 'ambiguous' } | { kind: 'not_given' };

/**
 * The account a call runs as, among the accounts the agent was given:
 * the one it names (by id or label), else the default row, else the only row.
 */
export function pickAccessAccount(
  rows: readonly AgentConnectorAccessEntry[],
  requested: string | null | undefined,
  accounts: readonly { connectionId: string; label: string }[],
): AccessAccountPick {
  const given = rows.filter((row): row is AgentConnectorAccessEntry & { connectionId: string } => row.connectionId !== null);
  const wanted = requested?.trim().toLowerCase();
  if (wanted) {
    const named =
      accounts.find((a) => a.connectionId.toLowerCase() === wanted) ??
      accounts.find((a) => a.label.trim().toLowerCase() === wanted);
    return named && given.some((row) => row.connectionId === named.connectionId)
      ? { kind: 'one', connectionId: named.connectionId }
      : { kind: 'not_given' };
  }
  const pinned = given.find((row) => row.isDefault) ?? (given.length === 1 ? given[0] : undefined);
  return pinned ? { kind: 'one', connectionId: pinned.connectionId } : { kind: 'ambiguous' };
}

/** The grant with its access rows joined; the same object when there are none. */
export function withConnectorAccess<G extends AgentGrant | null>(grant: G, rows: readonly AgentConnectorAccessEntry[]): G {
  if (!grant || rows.length === 0) return grant;
  return { ...grant, connectorAccess: [...rows] };
}
