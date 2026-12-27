/**
 * A project's review policy: what Kortix does on its own with proposed changes
 * (change requests) that wait for review. Stored in
 * `projects.metadata.review_policy`, never in `kortix.yaml`: it is a choice of
 * the people who run the workspace, not of the agents that write to the repo.
 *
 * - `reminders`: tell people about changes that wait (`review_waiting`, the
 *   reminder job `worker/jobs/review-reminders.ts`). Default on.
 * - `stale_dismiss_days`: dismiss an open change after this many days with no
 *   activity (`worker/jobs/review-stale-dismiss.ts`). The work is kept and
 *   Reopen brings it back. `null` turns it off. Default 7.
 *
 * Both jobs act only in a project whose `review_automation` flag is on.
 * Nothing in this policy ever merges a change. Auto-merge is the project flag
 * `change_request_automerge` (see `change-request-automerge.ts`).
 *
 * Writes are an atomic subtree merge (`metadataMergeSubtree`): two writers of
 * different keys never lose each other's change, and no other metadata key is
 * touched.
 */
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { metadataMergeSubtree, projectsView, updateProjectRowsReturning } from '../workspaces/rows';

export interface ReviewPolicy {
  reminders: boolean;
  stale_dismiss_days: number | null;
}

/** The keys a write may set. */
export type ReviewPolicyPatch = Partial<ReviewPolicy>;

export const DEFAULT_REVIEW_POLICY: Readonly<ReviewPolicy> = Object.freeze({
  reminders: true,
  stale_dismiss_days: 7,
});

/** Accepted ranges. Outside them a write is refused, and a stored value reads as the default. */
export const STALE_DISMISS_DAYS_RANGE = { min: 1, max: 365 } as const;

const isIntIn = (value: unknown, range: { min: number; max: number }): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= range.min && value <= range.max;

/**
 * The effective policy of a stored `review_policy` value: every key the store
 * lacks, or holds in a shape this code does not accept, reads as its default.
 * Pure; never throws.
 */
export function parseReviewPolicy(stored: unknown): ReviewPolicy {
  const raw = stored && typeof stored === 'object' && !Array.isArray(stored) ? (stored as Record<string, unknown>) : {};
  const policy: ReviewPolicy = {
    reminders: typeof raw.reminders === 'boolean' ? raw.reminders : DEFAULT_REVIEW_POLICY.reminders,
    stale_dismiss_days:
      raw.stale_dismiss_days === null
        ? null
        : isIntIn(raw.stale_dismiss_days, STALE_DISMISS_DAYS_RANGE)
          ? raw.stale_dismiss_days
          : DEFAULT_REVIEW_POLICY.stale_dismiss_days,
  };
  return policy;
}

export type ReviewPolicyPatchResult = { ok: true; patch: ReviewPolicyPatch } | { ok: false; error: string };

/**
 * Validate a write. Unknown keys, a wrong type or a value out of range refuse
 * the whole patch, with one sentence that names the key. Pure.
 */
export function parseReviewPolicyPatch(input: unknown): ReviewPolicyPatchResult {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: 'The review policy must be an object.' };
  const raw = input as Record<string, unknown>;
  const patch: ReviewPolicyPatch = {};
  for (const [key, value] of Object.entries(raw)) {
    switch (key) {
      case 'reminders':
        if (typeof value !== 'boolean') return { ok: false, error: '`reminders` must be true or false.' };
        patch.reminders = value;
        break;
      case 'stale_dismiss_days':
        if (value !== null && !isIntIn(value, STALE_DISMISS_DAYS_RANGE)) {
          return { ok: false, error: `\`stale_dismiss_days\` must be null or a whole number from ${STALE_DISMISS_DAYS_RANGE.min} to ${STALE_DISMISS_DAYS_RANGE.max}.` };
        }
        patch.stale_dismiss_days = value as number | null;
        break;
      default:
        return { ok: false, error: `\`${key}\` is not a review policy setting.` };
    }
  }
  return { ok: true, patch };
}

/** The effective review policy of a project, or null when the project does not exist. */
export async function readReviewPolicy(projectId: string): Promise<ReviewPolicy | null> {
  const [row] = await db
    .select({ metadata: projectsView.metadata })
    .from(projectsView)
    .where(eq(projectsView.projectId, projectId))
    .limit(1);
  if (!row) return null;
  return parseReviewPolicy((row.metadata as Record<string, unknown> | null)?.review_policy);
}

/**
 * Merge `patch` into the project's stored policy in one statement and return
 * the effective policy, or null when the project does not exist. Throws
 * `Error` with the validation sentence on an invalid patch: a route validates
 * with {@link parseReviewPolicyPatch} first and answers 400.
 */
export async function writeReviewPolicy(projectId: string, patch: unknown): Promise<ReviewPolicy | null> {
  const parsed = parseReviewPolicyPatch(patch);
  if (!parsed.ok) throw new Error(parsed.error);
  const [row] = await updateProjectRowsReturning(eq(projectsView.projectId, projectId), {
    metadata: metadataMergeSubtree('review_policy', { ...parsed.patch }),
  });
  if (!row) return null;
  return parseReviewPolicy((row.metadata as Record<string, unknown> | null)?.review_policy);
}

/** The effective policies of many projects from their metadata, as the jobs read them. Pure. */
export function reviewPolicyOfMetadata(metadata: unknown): ReviewPolicy {
  return parseReviewPolicy((metadata as Record<string, unknown> | null)?.review_policy);
}
