/**
 * Snooze: a person puts an output or a decision off for later (`PUT` and `DELETE
 * /review/items/:id/snooze`), one row per (item, person) in
 * `kortix.review_snoozes`. While it holds, the item is Waiting for that person
 * and leaves their Needs you list, its counts and its badges. Nobody else sees a
 * difference. It holds for the version they saw: a new one needs them again.
 */
import { reviewItems, reviewSnoozes } from '@kortix/db';
import { and, eq, gt, inArray, isNull, or, type SQL, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { qualifiedColumn } from '../shared/sql-qualified-column';

/** The longest a snooze with a date may run. */
const MAX_AHEAD_MS = 366 * 24 * 60 * 60 * 1000;

const running = () => or(isNull(reviewSnoozes.until), gt(reviewSnoozes.until, sql`now()`));

/** True for a `review_items` row that `userId` snoozed at its current version. */
export function snoozedBy(userId: string | null): SQL {
  if (!userId) return sql`false`;
  // Outer columns render qualified: a bare name would bind to the inner table.
  return sql`exists (
    select 1 from ${reviewSnoozes}
    where ${reviewSnoozes.reviewItemId} = ${qualifiedColumn(reviewItems.reviewItemId)}
      and ${reviewSnoozes.userId} = ${userId}::uuid
      and ${reviewSnoozes.revision} = coalesce((${qualifiedColumn(reviewItems.metadata)} #>> '{work,revision}')::int, 0)
      and ${running()}
  )`;
}

/** The snoozes of `userId` that still run, by review item. */
export async function runningSnoozes(ids: readonly string[], userId: string | null) {
  if (!userId || ids.length === 0) return new Map<string, { revision: number; until: Date | null }>();
  const rows = await db
    .select({ id: reviewSnoozes.reviewItemId, revision: reviewSnoozes.revision, until: reviewSnoozes.until })
    .from(reviewSnoozes)
    .where(and(eq(reviewSnoozes.userId, userId), inArray(reviewSnoozes.reviewItemId, [...ids]), running()));
  return new Map(rows.map(({ id, ...row }) => [id, row]));
}

/** The body's `until`: a future time, or null for no end. Undefined when it is neither. */
export function snoozeUntil(value: unknown, now = Date.now()): Date | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) && at > now && at - now <= MAX_AHEAD_MS ? new Date(at) : undefined;
}

export async function snoozeReview(reviewItemId: string, userId: string, revision: number, until: Date | null): Promise<void> {
  await db
    .insert(reviewSnoozes)
    .values({ reviewItemId, userId, revision, until })
    .onConflictDoUpdate({
      target: [reviewSnoozes.reviewItemId, reviewSnoozes.userId],
      set: { revision, until, createdAt: new Date() },
    });
}

export async function unsnoozeReview(reviewItemId: string, userId: string): Promise<void> {
  await db.delete(reviewSnoozes).where(and(eq(reviewSnoozes.reviewItemId, reviewItemId), eq(reviewSnoozes.userId, userId)));
}

/** Account erasure: the person's snoozes, in every workspace. */
export async function deleteUserReviewSnoozes(userId: string): Promise<void> {
  await db.delete(reviewSnoozes).where(eq(reviewSnoozes.userId, userId));
}
