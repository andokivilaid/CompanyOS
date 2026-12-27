/**
 * The agent grants a file editor save on a workspace served from git would
 * land (`PUT /workspaces/:id/files/content` on the default branch). That route
 * commits straight to the branch, so it runs the grant ceiling the shared
 * config save runs (`config-source/apply-change.ts` check 4) itself: the
 * manifest at the branch tip, then the same manifest with the edited file in
 * place (`readManifestFromRepo` `withFile`), compared by
 * `assertWriterMayGiveGrants`. A file the manifest does not reach leaves the
 * grants equal, so nothing is asked. Both reads are at one commit, the tip,
 * and the save commits on that commit only (`expectedCommit`): a branch that
 * moved in between answers 409, never a tree the ceiling did not read.
 */
import { ManifestImportError, manifestCandidatePaths } from '@kortix/manifest-schema';
import type { Actor } from '../../iam/actor';
import { assertWriterMayGiveGrants } from '../../iam/agent-grant-ceiling';
import { grantsOfManifestText, unreadManifestGrants } from '../agents/grants';
import { resolveBranchTip } from '../git/commits';
import { readManifestFromRepo } from '../git/files';
import type { GitBackedProject } from '../git/types';

/** The grants of the manifest at `ref`, with `file` in place when given. A manifest whose imports do not resolve reads as `apply-change.ts` reads one: the root's grants, governed. */
async function grantsAt(project: GitBackedProject, ref: string, file?: { path: string; content: string }) {
  const candidates = manifestCandidatePaths(project.manifestPath);
  const withFile = file ? { withFile: file } : {};
  try {
    const read = await readManifestFromRepo(project, candidates, ref, { strictRef: true, ...withFile });
    return grantsOfManifestText(read?.content ?? null);
  } catch (error) {
    if (!(error instanceof ManifestImportError)) throw error;
    const root = await readManifestFromRepo(project, candidates, ref, { strictRef: true, resolveImports: false, ...withFile });
    return unreadManifestGrants(grantsOfManifestText(root?.content ?? null));
  }
}

/** The grants a save of `file` on `branch` compares, both read at `tip`, the branch's commit now. */
export async function fileSaveGrants(project: GitBackedProject, branch: string, file: { path: string; content: string }) {
  const tip = await resolveBranchTip(project, branch, true);
  const [before, after] = await Promise.all([grantsAt(project, tip), grantsAt(project, tip, file)]);
  return { tip, before, after };
}

/**
 * Throws 403 when saving `file` on `branch` gives an agent more than `actor`
 * may give (`assertWriterMayGiveGrants`). Returns the commit both manifests
 * were read at: the save passes it as `expectedCommit`.
 */
export async function assertFileSaveGivesNoGrant(actor: Actor, project: GitBackedProject, branch: string, file: { path: string; content: string }): Promise<string> {
  const { tip, before, after } = await fileSaveGrants(project, branch, file);
  await assertWriterMayGiveGrants(actor, project.projectId, before, after);
  return tip;
}
