/**
 * The setting of GitHub sync: its status, on and off, run now, and the
 * confirmation of a large delete. The routes are `routes/git-sync.ts`.
 */
import type { GitSyncState, GitSyncStatus } from '@kortix/api-contract';
import type { ProjectRow } from '../lib/serializers';
import { remoteKeyOf, repositoryUrl } from './pass';
import { confirmSyncDeletes, disableSyncLink, enableSyncLink, findSyncLink, listConflicts, listHeldFiles, makeRepoSyncDue, repoSyncEnabled, type SyncLink } from './store';

const CONFLICTS_SHOWN = 50;
const LEFT_OUT_SHOWN = 200;

const iso = (at: Date | null): string | null => at?.toISOString() ?? null;

function statusOf(link: SyncLink): GitSyncStatus {
  if (link.status === 'new') return 'starting';
  if (link.status === 'blocked') return 'needs_attention';
  if (link.status === 'retrying') return 'retrying';
  return link.pending ? 'syncing' : 'in_sync';
}

/** The sync of `project`. Paths go only to a caller who may manage it: one may name a file the caller cannot open. */
export async function readGitSyncState(project: ProjectRow, canManage: boolean): Promise<GitSyncState> {
  const link = await findSyncLink(project.projectId);
  const on = link?.enabled ? link : null;
  const named = on && canManage ? on : null;
  const [conflicts, held] = await Promise.all([named ? listConflicts(named.linkId, CONFLICTS_SHOWN) : [], on ? listHeldFiles(on.linkId, LEFT_OUT_SHOWN) : { files: [], total: 0 }]);
  return {
    enabled: on !== null,
    status: on ? statusOf(on) : 'off',
    repository: repositoryUrl(project),
    branch: project.repoUrl ? project.defaultBranch : null,
    commit_sha: link?.commitSha ?? null,
    config_version_id: link?.configVersionId ?? null,
    enabled_at: iso(on?.enabledAt ?? null),
    last_checked_at: iso(on?.lastCheckedAt ?? null),
    last_synced_at: iso(link?.lastSyncedAt ?? null),
    problem: on?.lastErrorCode
      ? { code: on.lastErrorCode, message: named ? (on.lastErrorMessage ?? '') : '', paths: named?.lastErrorPaths ?? [] }
      : null,
    deletes: on?.deletes ? { ...on.deletes, paths: named ? on.deletes.paths : [] } : null,
    conflicts: conflicts.map(({ path, winner, reason, commitSha, versionId, createdAt }) => ({
      path,
      winner: winner as GitSyncState['conflicts'][number]['winner'],
      reason: reason as GitSyncState['conflicts'][number]['reason'],
      commit_sha: commitSha,
      version_id: versionId,
      created_at: createdAt.toISOString(),
    })),
    left_out: { total: held.total, files: named ? held.files : [] },
    can_manage: canManage,
  };
}

/** Turn the sync on, as `userId`, or off. Answers whether that changed anything; `no_repository`: there is nothing to sync with. */
export async function setGitSync(project: ProjectRow, enabled: boolean, userId: string): Promise<boolean | 'no_repository'> {
  if (!enabled) return disableSyncLink(project.projectId);
  if (!project.repoUrl) return 'no_repository';
  const link = await findSyncLink(project.projectId);
  // On for another repository: turning it on again follows the one the workspace has now.
  if (link?.enabled && link.remoteKey === remoteKeyOf(project)) return false;
  await enableSyncLink(project.projectId, userId, remoteKeyOf(project));
  return true;
}

/** Run at the next tick; false while the sync is off. */
export async function requestGitSyncRun(projectId: string): Promise<boolean> {
  if (!(await repoSyncEnabled(projectId))) return false;
  await makeRepoSyncDue(projectId);
  return true;
}

export { confirmSyncDeletes };
