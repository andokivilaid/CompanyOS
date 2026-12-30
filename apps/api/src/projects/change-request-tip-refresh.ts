import { logger } from '../lib/logger';
import { changeRequests } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { withTimeout } from '../shared/with-timeout';
import { db } from '../shared/db';
import { resolveLiveBranchTips } from './git';

/** Best-effort metadata refresh: Git and credential lookup get 3 s, not the
 * entire HTTP deadline. Git results arriving after this budget cannot write cached tips. */
export async function refreshCrTips(input: {
  cr: { crId: string; status: string; baseRef: string; headRef: string; headCommitSha: string | null; baseCommitSha: string | null };
  project: () => Promise<{
    projectId: string;
    repoUrl: string;
    defaultBranch: string;
    manifestPath: string;
    gitAuthToken?: string | null;
  }>;
}) {
  const { cr, project } = input;
  if (cr.status !== 'open') return;
  try {
    const { baseSha, headSha } = await withTimeout(
      project().then((authenticated) => resolveLiveBranchTips(authenticated, cr.baseRef, cr.headRef)),
      3_000,
      'Change request tip refresh',
    );
    if (cr.headCommitSha === headSha && cr.baseCommitSha === baseSha) return;
    await db
      .update(changeRequests)
      .set({
        headCommitSha: headSha,
        baseCommitSha: baseSha,
        updatedAt: new Date(),
      })
      // Open only: a merge that lands between the read above and this write
      // has recorded the base before the merge, which a revert reads.
      .where(and(eq(changeRequests.crId, cr.crId), eq(changeRequests.status, 'open')));
  } catch (error) {
    // Repo unreachable or branch missing — leave the CR alone so the UI can
    // still render the metadata it has.
    logger.warn('[change-requests] tip refresh failed', {
      crId: cr.crId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
