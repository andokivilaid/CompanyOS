/**
 * The review policy as the HTTP route serves it (`review-policy.ts`), and the
 * display-name helpers the review routes share.
 */
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { metadataMergeSubtree, projectsView, updateProjectRowsReturning } from '../workspaces/rows';
import { resolveUserIdentities } from './lib/user-identity';
import { parseReviewPolicy, type ReviewPolicyPatch } from './review-policy';

/** The wire shape of `GET` / `PATCH …/review-policy` (`{ review_policy }`). */
export interface ReviewPolicyView {
  reminders: boolean;
  stale_dismiss_days: number | null;
}

/** A person's display name: the profile name, else the part of the email before `@`. Pure. */
export function personDisplayName(identity: { displayName: string | null; email: string | null } | undefined): string | null {
  const name = identity?.displayName?.trim();
  if (name) return name;
  const local = identity?.email?.split('@')[0]?.trim();
  return local || null;
}

/** The display name of one person, or null. Never throws. */
export async function displayNameOf(userId: string): Promise<string | null> {
  try {
    const identities = await resolveUserIdentities([userId]);
    return personDisplayName(identities.get(userId));
  } catch {
    return null;
  }
}

function viewOf(storedPolicy: unknown): ReviewPolicyView {
  const policy = parseReviewPolicy(storedPolicy);
  return { reminders: policy.reminders, stale_dismiss_days: policy.stale_dismiss_days };
}

/** The project's review policy view, or null when the project does not exist. */
export async function readReviewPolicyView(projectId: string): Promise<ReviewPolicyView | null> {
  const [row] = await db
    .select({ metadata: projectsView.metadata })
    .from(projectsView)
    .where(eq(projectsView.projectId, projectId))
    .limit(1);
  if (!row) return null;
  return viewOf((row.metadata as Record<string, unknown> | null)?.review_policy);
}

/**
 * Merge a person's validated patch into the stored policy in one statement and
 * return the new view, or null when the project does not exist.
 */
export async function writeReviewPolicyAsPerson(projectId: string, patch: ReviewPolicyPatch): Promise<ReviewPolicyView | null> {
  const [row] = await updateProjectRowsReturning(eq(projectsView.projectId, projectId), {
    metadata: metadataMergeSubtree('review_policy', { ...patch }),
  });
  if (!row) return null;
  return viewOf((row.metadata as Record<string, unknown> | null)?.review_policy);
}
