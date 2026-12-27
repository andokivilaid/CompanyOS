/**
 * Durable removal of the provider box behind a DELETED session.
 *
 * `deleteSession` archives the sandbox row and asks the provider to remove the
 * box. That one call can fail: a network error, or a provider that refuses a
 * remove while the box is mid-transition. The orphan-box reaper only ever
 * STOPS a box, so a failed remove used to leave the deleted session's disk on
 * the provider until the account was deleted.
 *
 * So the intent is recorded first. `deleteSession` stamps
 * `providerRemovalPendingAt` on the archived row in the same statement that
 * archives it, and only a CONFIRMED removal clears the stamp. This lane retries
 * every stamped row with a backoff until the provider confirms the box is gone.
 */

import { sessionSandboxes } from '@kortix/db';
import { type SQL, and, eq, isNotNull, sql } from 'drizzle-orm';

import { type SandboxProviderName, config } from '../../config';
import { getProvider } from '../../platform/providers';
import { removeProviderBox } from '../../platform/providers/remove-box';
import { db } from '../../shared/db';
import { patchedSandboxMetadata } from '../session-lifecycle/status-transitions';
import { mergeMetadata } from './sandbox-state-sync';

export const PROVIDER_REMOVAL_PENDING_KEY = 'providerRemovalPendingAt';
/** Set only when the provider confirmed the archived row's box is gone. */
export const PROVIDER_REMOVED_KEY = 'providerRemovedAt';

/**
 * Lifecycle fences a deleted session must not keep. A detached restart, wake or
 * recovery CASes on these keys; while they survive into the archived row, that
 * task's finalize still matches and can flip the row back to `active`.
 */
export const DELETED_SESSION_CLEARED_KEYS = [
  'runtimeRestartId',
  'runtimeRestartStartedAt',
  'runtimeRestartLeaseExpiresAt',
  'runtimeRestartPhase',
  'runtimeWakeId',
  'runtimeWakeStartedAt',
  'runtimeWakeLeaseExpiresAt',
  'runtimeWakeProviderStatus',
  'runtimeRecoveryLeaseId',
  'runtimeRecoveryLeaseAt',
  'runtimeRecoveryLeaseExpiresAtMs',
  'activeTurns',
] as const;

/** The predicate that names a row whose removal intent is still stamped. */
const removalPending = sql`${sessionSandboxes.metadata} ? ${sql.raw(`'${PROVIDER_REMOVAL_PENDING_KEY}'`)}`;

const REMOVAL_BATCH = 50;
const BASE_BACKOFF_MS = 60_000;
const MAX_BACKOFF_MS = 6 * 60 * 60_000;

/** Wait before the next attempt after `attempts` failures. */
export function removalBackoffMs(attempts: number): number {
  const exponent = Math.max(0, Math.min(attempts - 1, 20));
  return Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** exponent);
}

/** Pure decision for one stamped row: attempt a removal now, or wait. */
export function shouldAttemptRemoval(input: {
  providerAllowed: boolean;
  retryAfterMs: number | null;
  nowMs: number;
}): boolean {
  if (!input.providerAllowed) return false;
  return input.retryAfterMs === null || input.retryAfterMs <= input.nowMs;
}

function isAllowedProvider(provider: string): boolean {
  // `managed_pi` is removed whenever Managed PI is configured, kill switch included.
  return config.canRemoveOnProvider(provider);
}

/** Write `metadata` on the archived row; `pendingOnly` also requires the removal stamp to be present. */
async function patchArchivedRow(
  sandboxId: string,
  metadata: SQL,
  now: Date,
  { pendingOnly }: { pendingOnly: boolean },
): Promise<void> {
  await db
    .update(sessionSandboxes)
    .set({ metadata, updatedAt: now })
    .where(
      and(
        eq(sessionSandboxes.sandboxId, sandboxId),
        eq(sessionSandboxes.status, 'archived'),
        ...(pendingOnly ? [removalPending] : []),
      ),
    );
}

async function markRemoved(sandboxId: string, now: Date): Promise<void> {
  await patchArchivedRow(
    sandboxId,
    patchedSandboxMetadata({
      strip: [PROVIDER_REMOVAL_PENDING_KEY, 'providerRemovalAttempts', 'providerRemovalRetryAfterAt', 'providerRemovalError'],
      merge: { [PROVIDER_REMOVED_KEY]: now.toISOString() },
    }),
    now,
    { pendingOnly: false },
  );
}

async function markRemovalFailed(
  sandboxId: string,
  attempts: number,
  error: unknown,
  now: Date,
): Promise<void> {
  const patch = {
    providerRemovalAttempts: attempts,
    providerRemovalRetryAfterAt: new Date(now.getTime() + removalBackoffMs(attempts)).toISOString(),
    providerRemovalError: (error instanceof Error ? error.message : String(error)).slice(0, 300),
  };
  await patchArchivedRow(sandboxId, mergeMetadata(patch), now, { pendingOnly: true });
}

/**
 * One removal attempt for one archived row. Clears the pending stamp only when
 * the provider confirms the box is gone; otherwise records the failure and the
 * next retry time. Never throws.
 */
export async function attemptArchivedBoxRemoval(
  row: { sandboxId: string; externalId: string; provider: string; metadata: unknown },
  now = new Date(),
): Promise<'removed' | 'failed' | 'skipped'> {
  if (!isAllowedProvider(row.provider)) return 'skipped';
  const metadata = (row.metadata ?? {}) as Record<string, unknown>;
  const attempts = Number(metadata.providerRemovalAttempts ?? 0) || 0;
  let provider: ReturnType<typeof getProvider>;
  try {
    // Throws synchronously for a provider this deployment cannot construct.
    provider = getProvider(row.provider as SandboxProviderName);
  } catch (error) {
    await markRemovalFailed(row.sandboxId, attempts + 1, error, now).catch(() => undefined);
    return 'failed';
  }
  // A remove that fails because the box is already gone is a success.
  const result = await removeProviderBox(provider, row.externalId);
  let removeError: unknown;
  if ('error' in result) {
    if (result.removed) {
      await markRemoved(row.sandboxId, now);
      return 'removed';
    }
    removeError = result.error;
  } else {
    try {
      await markRemoved(row.sandboxId, now);
      return 'removed';
    } catch (stampError) {
      // A failed stamp is a failed attempt: re-check the box, else record the failure and retry later.
      removeError = stampError;
      const status = await provider.getStatus(row.externalId).catch(() => 'unknown' as const);
      if (status === 'removed') {
        await markRemoved(row.sandboxId, now);
        return 'removed';
      }
    }
  }
  await markRemovalFailed(row.sandboxId, attempts + 1, removeError, now).catch(() => undefined);
  console.warn(
    `[archived-box-removal] remove failed for ${row.externalId} (attempt ${attempts + 1}):`,
    removeError instanceof Error ? removeError.message : removeError,
  );
  return 'failed';
}

/** The maintenance lane: retry every archived row whose removal is unconfirmed. */
export async function removeArchivedProviderBoxes(now = new Date()): Promise<{
  examined: number;
  removed: number;
  failed: number;
}> {
  const rows = await db
    .select({
      sandboxId: sessionSandboxes.sandboxId,
      externalId: sessionSandboxes.externalId,
      provider: sessionSandboxes.provider,
      metadata: sessionSandboxes.metadata,
    })
    .from(sessionSandboxes)
    .where(
      and(
        eq(sessionSandboxes.status, 'archived'),
        isNotNull(sessionSandboxes.externalId),
        removalPending,
      ),
    )
    .orderBy(sql`${sessionSandboxes.metadata}->>'providerRemovalRetryAfterAt' asc nulls first`)
    .limit(REMOVAL_BATCH);

  let examined = 0;
  let removed = 0;
  let failed = 0;
  for (const row of rows) {
    if (!row.externalId) continue;
    const metadata = (row.metadata ?? {}) as Record<string, unknown>;
    const retryAfter = Date.parse(String(metadata.providerRemovalRetryAfterAt ?? ''));
    const due = shouldAttemptRemoval({
      providerAllowed: isAllowedProvider(row.provider),
      retryAfterMs: Number.isFinite(retryAfter) ? retryAfter : null,
      nowMs: now.getTime(),
    });
    if (!due) continue;
    examined += 1;
    const outcome = await attemptArchivedBoxRemoval(
      { ...row, externalId: row.externalId },
      now,
    );
    if (outcome === 'removed') removed += 1;
    else if (outcome === 'failed') failed += 1;
  }
  return { examined, removed, failed };
}
