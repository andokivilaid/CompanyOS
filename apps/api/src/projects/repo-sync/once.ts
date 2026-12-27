/**
 * One sync in one direction, whether GitHub sync is on or not: what a switch
 * of `config_volume` needs at its two ends (projects/config-switch).
 *
 * - `inbound`, right after it went on: a commit that reached the default
 *   branch while the switch ran comes into Kortix. Nothing is pushed.
 * - `outbound`, right before it goes off: every change made in Kortix goes to
 *   the default branch, which serves the workspace from then on.
 *
 * It is the sync's own pass, with its three-way comparison and its checks.
 */
import { findProjectDrive } from '../../drives/service';
import type { ProjectRow } from '../lib/serializers';
import { RepoSyncError, SyncAgainError } from './errors';
import { listProjectFolder, readFolderFile } from './folder-side';
import { type PassReport, remoteKeyOf, runPass } from './pass';
import { blobOid, folderPathOf } from './plan';
import { claimLinkOnce, type SyncLink, SyncLeaseLostError, writeSyncLink } from './store';

/** Passes one call runs: a push that lost a race, or more changed files than one pass holds in memory. */
const PASSES = 6;
/** How long it waits for a pass of the schedule to finish. */
const CLAIM_WAIT_S = 60;

export async function syncOnce(project: ProjectRow, only: 'inbound' | 'outbound'): Promise<PassReport> {
  const link = await claim(project);
  try {
    for (let pass = 1; ; pass++) {
      let report: PassReport | null = null;
      try {
        await writeSyncLink(link, Object.assign(link, await runPass(link, project, { only, onReport: (said) => (report = said) })));
      } catch (err) {
        if (!(err instanceof SyncAgainError) || pass === PASSES) throw err;
        continue;
      }
      const said = report as PassReport | null;
      if (said && (!said.again || pass === PASSES)) return { ...said, unsent: only === 'outbound' ? await withoutEqualLargeFiles(project, said.unsent) : [] };
    }
  } finally {
    // A sync that is on looks at both sides again at its next tick.
    await writeSyncLink(link, { pending: true, retryInMs: null }, { done: true }).catch((err: unknown) => {
      if (!(err instanceof SyncLeaseLostError)) throw err;
    });
  }
}

async function claim(project: ProjectRow): Promise<SyncLink> {
  for (let second = 0; second < CLAIM_WAIT_S; second++) {
    const link = await claimLinkOnce(project.projectId, remoteKeyOf(project));
    if (link) return link;
    await Bun.sleep(1_000);
  }
  throw new RepoSyncError('unexpected', 'GitHub sync is working on this workspace. Try again in a few minutes.');
}

/** The sync never reads a file too large to send, so it cannot tell that git holds the same bytes: asked here. */
async function withoutEqualLargeFiles(project: ProjectRow, unsent: PassReport['unsent']): Promise<PassReport['unsent']> {
  const large = unsent.filter(({ reason, side }) => reason === 'too_large' && side === 'folder');
  if (!large.length) return unsent;
  const drive = await findProjectDrive(project.projectId);
  const folder = await listProjectFolder(drive);
  const equal = new Set<string>();
  for (const { path, key } of large) {
    const file = folder.files.get(folderPathOf(path, { oneTree: false }));
    const bytes = file && drive ? await readFolderFile(drive, file) : null;
    if (bytes && key.split('|')[0]?.split(':')[1] === blobOid(bytes)) equal.add(path);
  }
  return unsent.filter(({ path }) => !equal.has(path));
}
