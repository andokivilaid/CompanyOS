/**
 * A sandbox row on a provider this deployment no longer runs: Daytona
 * (removed 2026-12) and E2B (removed 2026-10). The `sandbox_provider` enum
 * keeps both values, so old rows still carry them. No code here can reach
 * their boxes.
 *
 * Such a row has no live box. It becomes a retired row (`isRetiredSandboxRow`),
 * as a session restore or a lost-session recovery makes one. The next open
 * claims it and starts a fresh box on the default provider;
 * `allocateRuntimeOnOpen` records that provider on the session. The fresh box
 * restores the conversation from the session log at boot, as every fresh box
 * does.
 */
import { sessionSandboxes } from '@kortix/db';
import { eq, isNull } from 'drizzle-orm';

import { endComputeSession } from '../../billing/services/compute-metering';
import { logger } from '../../lib/logger';
import { isProviderName } from '../../platform/providers';
import { RETIRED_EXTERNAL_ID_KEY, isRetiredSandboxRow } from '../../platform/services/retired-sandbox-row';
import { db } from '../../shared/db';
import { STOPPED_SANDBOX_CLEARED_KEYS, type SessionSandboxRow, transitionSandbox } from './status-transitions';

/** Sandbox metadata: when the row gave up a box on a removed provider. Stored data: never rename it. */
export const REMOVED_PROVIDER_RETIRED_AT_KEY = 'removedProviderRetiredAt';

/** True when the row names a provider this deployment no longer runs. */
export function onRemovedProvider(row: { provider: string }): boolean {
  return !isProviderName(row.provider);
}

/**
 * Retire the row of a removed provider, and return the row as it now stands:
 * the retired row, the row a concurrent open left, or `undefined` when that
 * open already claimed it. A row on a live provider, a retired row and a
 * deleted session's `archived` row come back unchanged.
 */
export async function retireRemovedProviderRow(
  row: SessionSandboxRow,
  now: Date = new Date(),
): Promise<SessionSandboxRow | undefined> {
  if (!onRemovedProvider(row) || row.status === 'archived' || isRetiredSandboxRow(row)) return row;
  const retired = await transitionSandbox('retireRemovedProvider', row.sandboxId, {
    at: now,
    // The identity guard admits a null external id only with this marker
    // naming the old one (migration 20261010040239500).
    columns: { externalId: null },
    metadata: {
      strip: STOPPED_SANDBOX_CLEARED_KEYS,
      merge: {
        [RETIRED_EXTERNAL_ID_KEY]: row.externalId ?? '',
        [REMOVED_PROVIDER_RETIRED_AT_KEY]: now.toISOString(),
      },
    },
    // Still the box this call saw: of two concurrent opens one retires it.
    guard: row.externalId ? eq(sessionSandboxes.externalId, row.externalId) : isNull(sessionSandboxes.externalId),
  });
  if (!retired) {
    const [current] = await db
      .select()
      .from(sessionSandboxes)
      .where(eq(sessionSandboxes.sandboxId, row.sandboxId))
      .limit(1);
    return current;
  }
  logger.info('[removed-provider] a row on a removed provider gave up its box; the next open starts a fresh one', {
    sandboxId: row.sandboxId,
    sessionId: row.sessionId,
    provider: row.provider,
    externalId: row.externalId,
    status: row.status,
  });
  // The box is unreachable, so nothing else closes its meter.
  await endComputeSession(row.sandboxId).catch((error) =>
    logger.warn('[removed-provider] closing compute failed', {
      sandboxId: row.sandboxId,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
  return retired;
}
