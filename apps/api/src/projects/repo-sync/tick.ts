/**
 * The schedule of GitHub sync: every 20 seconds, each workspace with the sync
 * on is asked whether anything moved (one `ls-remote`, two indexed reads, one
 * storage call), and a pass runs only when something did.
 */
import { failureText } from '../../shared/error-cause';
import { findProjectDrive } from '../../drives/service';
import { logger } from '../../lib/logger';
import { mapWithConcurrency } from '../../shared/map-with-concurrency';
import { DriveStorageError } from '../../drives/volumes';
import { backoffMs } from '../config-git-export/export';
import { configVolumeFlag } from '../config-source';
import { withProjectGitAuth } from '../lib/git';
import { loadProjectRow } from '../lib/project-access';
import type { ProjectRow } from '../lib/serializers';
import { NEEDS_PERSON, RepoSyncError, type RepoSyncErrorCode, SyncAgainError } from './errors';
import { folderToken } from './folder-side';
import { remoteTip } from './git';
import { type PassOptions, runPass } from './pass';
import { claimSyncLink, dueSyncLinks, recordedConfigHead, SyncLeaseLostError, type SyncLink, type SyncLinkWrite, touchSyncLink, writeSyncLink } from './store';

const LINKS_PER_TICK = 200;
const LINK_CONCURRENCY = 4;
/** A part that waits for a person is tried again after this long: they may have acted on GitHub, where Kortix sees nothing. */
const BLOCKED_RETRY_MS = 30 * 60_000;
/** A pass that cannot start until a person acts. */
const REFUSED_RETRY_MS = 5 * 60_000;

/** One tick: every link that is due, the longest unseen first. Answers how many passes ran. */
export async function runRepoSyncTick(opts: PassOptions = {}): Promise<number> {
  const links = await dueSyncLinks(LINKS_PER_TICK);
  const ran = await mapWithConcurrency(links, LINK_CONCURRENCY, (link) =>
    syncLink(link, opts).catch((err) => {
      // One workspace's failure never stops another's.
      logger.error(`[repo-sync] project ${link.projectId}: the sync could not record its result`, { error: failureText(err) });
      return false;
    }),
  );
  return ran.filter(Boolean).length;
}

async function syncLink(link: SyncLink, opts: PassOptions): Promise<boolean> {
  const project = await loadProjectRow(link.projectId);
  if (!project || !(await configVolumeFlag(project))) return false;
  if (!link.pending && !(await somethingMoved(link, project))) {
    await touchSyncLink(link.linkId);
    return false;
  }
  const claimed = await claimSyncLink(link.linkId, project);
  if (!claimed) return false;
  let result: SyncLinkWrite;
  try {
    result = await runPass(claimed, project, opts);
  } catch (err) {
    if (err instanceof SyncLeaseLostError) return true;
    result = failure(claimed, err);
  }
  await writeSyncLink(claimed, result, { done: true });
  return true;
}

/** Whether either side holds something else than at the end of the last pass. A side that does not answer counts: the pass says why. */
async function somethingMoved(link: SyncLink, project: ProjectRow): Promise<boolean> {
  if (link.status === 'blocked' && Date.now() - link.updatedAt.getTime() > BLOCKED_RETRY_MS) return true;
  if (link.seenCommitSha === null || (await recordedConfigHead(project.projectId)) !== link.seenVersionId) return true;
  const asked = async <T>(read: Promise<T>): Promise<T | undefined> => read.catch(() => undefined);
  const [tip, token] = await Promise.all([
    asked(withProjectGitAuth(project).then((authed) => remoteTip(authed, project.defaultBranch))),
    asked(findProjectDrive(project.projectId).then(folderToken)),
  ]);
  return tip !== link.seenCommitSha || token !== link.seenFolderToken;
}

/** Passes a store that does not answer may stop before it counts as a failure: about 3 minutes with the growing wait. */
const PASSES_BEFORE_WARN = 3;

/**
 * A store that did not answer once heals on its own, and a stop a person has
 * to clear shows in the workspace: neither is a failure of Kortix. An error
 * nobody expected is one the first time.
 */
export function failureLevel(code: RepoSyncErrorCode, attempts: number): 'info' | 'warn' {
  if (code === 'unexpected') return 'warn';
  return NEEDS_PERSON.has(code) || attempts < PASSES_BEFORE_WARN ? 'info' : 'warn';
}

/** What a stopped pass writes: the state both sides are in stays as it is, and the next pass starts over. */
function failure(link: SyncLink, err: unknown): SyncLinkWrite {
  if (err instanceof SyncAgainError) return { pending: true, retryInMs: null };
  const known =
    err instanceof RepoSyncError ? err
    : err instanceof DriveStorageError ? new RepoSyncError('storage_unavailable', 'Files did not answer; the sync tries again.')
    : new RepoSyncError('unexpected', 'The sync stopped; it tries again.');
  const attempts = link.attempts + 1;
  const cause = known === err ? known.cause : err;
  logger[failureLevel(known.code, attempts)](`[repo-sync] project ${link.projectId}: ${known.code}`, {
    attempts,
    said: known.message,
    ...(cause instanceof Error ? { error: cause.name, code: (cause as { code?: unknown }).code ?? null, at: cause.stack?.split('\n').slice(1, 4).join(' ') } : {}),
  });
  return {
    status: NEEDS_PERSON.has(known.code) ? 'blocked' : 'retrying',
    lastErrorCode: known.code,
    lastErrorMessage: known.message,
    lastErrorPaths: known.paths.length ? [...known.paths] : null,
    pending: true,
    attempts,
    retryInMs: NEEDS_PERSON.has(known.code) ? REFUSED_RETRY_MS : backoffMs(attempts),
  };
}
