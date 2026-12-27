/**
 * The pin of a change of the served manifest's root (`PATCH /workspaces/:id`
 * with `default_branch` or `manifest_path`). The route compares the grants of
 * the manifest the new root serves with those served now. A commit that lands
 * on the new branch between that comparison and the row update would be
 * served without a comparison. So the route reads the branch tip before the
 * comparison and again after the update: a tip that moved puts the old root
 * back and answers 409, and the writer retries against the new tip.
 */
import { failureText } from '../../shared/error-cause';
import { resolveBranchTip } from '../git/commits';
import { remoteBranchExists } from '../git/branches';
import { servedConfigVolume } from '../lib/config-volume-files';
import { withProjectGitAuth } from '../lib/git';
import type { ProjectRow } from '../lib/serializers';
import { logger } from '../../lib/logger';

/**
 * The commit at the tip of `branch`, fetched now. Null for a workspace its
 * config volume serves (its manifest does not come from the branch), one with
 * no repository, a branch that does not exist, and an upstream that does not
 * answer: a default branch is set without a reachable upstream, as before.
 * A tip read once and not the other time counts as a move.
 */
export async function servedRootTip(row: ProjectRow, branch: string): Promise<string | null> {
  try {
    if (!row.repoUrl || (await servedConfigVolume(row))) return null;
    const project = await withProjectGitAuth(row);
    if (!(await remoteBranchExists(project, branch))) return null;
    return await resolveBranchTip(project, branch, true);
  } catch (error) {
    logger.warn('[served-root] could not read the branch tip', { projectId: row.projectId, branch, error: failureText(error) });
    return null;
  }
}
