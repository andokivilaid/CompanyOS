/**
 * The export settings of a workspace (Config Volume Plan P7.2): what the git
 * export of its config volume did (`readConfigExportState`), export now
 * (`requestConfigExportRun`), and pause or resume (`setConfigExportPaused`).
 *
 * The repository is the workspace's own (Settings, Git): linking one is the
 * repository connection, and a pause keeps it. The status and the schedule
 * are the export's row (`kortix.config_git_exports`, export.ts): a pause sets
 * its `paused_at`, which the job's candidate query skips; export now makes
 * the row due at the job's next tick (every 20 s).
 *
 * While GitHub sync is on (`repo-sync/`), it writes the versions instead of
 * the export job, to the default branch, and records them in the same row.
 */
import type { ConfigExportState } from '@kortix/api-contract';
import { configGitExports, configVolumes } from '@kortix/db';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../../shared/db';
import { errorSqlstate } from '../../shared/error-cause';
import { servableVolumeHead } from '../config-source/volume';
import { getProjectGitConnection, getProjectGitRemote } from '../lib/git';
import type { ProjectRow } from '../lib/serializers';
import { makeRepoSyncDue, repoSyncEnabled } from '../repo-sync/store';
import { OWN_REPO_BRANCH, type ConfigExportStatus } from './export';

const iso = (at: Date | null | undefined): string | null => (at ? at.toISOString() : null);

/** The export's row and the volume head of `projectId`; each null when there is none. */
async function rowAndHead(projectId: string) {
  const [[row], [cv]] = await Promise.all([
    db.select().from(configGitExports).where(eq(configGitExports.projectId, projectId)).limit(1),
    db.select({ head: configVolumes.headVersionId }).from(configVolumes).where(eq(configVolumes.projectId, projectId)).limit(1),
  ]);
  return { row: row ?? null, head: servableVolumeHead(cv?.head ?? null) };
}

/**
 * The branch the export writes: the default branch of a managed repository
 * or with GitHub sync on, else {@link OWN_REPO_BRANCH} on the account's own;
 * null with no repository.
 */
async function exportBranch(project: ProjectRow): Promise<string | null> {
  if (!project.repoUrl) return null;
  const [connection, synced] = await Promise.all([getProjectGitConnection(project.projectId), repoSyncEnabled(project.projectId)]);
  return synced || getProjectGitRemote(project, connection).managed ? project.defaultBranch : OWN_REPO_BRANCH;
}

/** What the export did with `project` last, whether it is paused, and the branch it writes. */
export async function readConfigExportState(project: ProjectRow): Promise<ConfigExportState> {
  const [{ row, head }, branch] = await Promise.all([rowAndHead(project.projectId), exportBranch(project)]);
  return {
    status: (row?.status as ConfigExportStatus | undefined) ?? null,
    code: row?.lastErrorCode ?? null,
    paused: Boolean(row?.pausedAt),
    paused_at: iso(row?.pausedAt),
    head_version_id: head,
    last_version_id: row?.lastVersionId ?? null,
    last_commit_sha: row?.lastCommitSha ?? null,
    up_to_date: head !== null && row?.lastVersionId === head,
    next_attempt_at: iso(row?.nextAttemptAt),
    updated_at: iso(row?.updatedAt),
    branch,
  };
}

/**
 * Export now: `paused` when a person paused the export (nothing changes);
 * `up_to_date` when the newest exported version is the head (nothing runs);
 * else `due`: the row runs at the job's next tick, and a head that failed
 * is tried again. A workspace the job never looked at is due already: the
 * job looks at never-seen workspaces first.
 */
export async function requestConfigExportRun(projectId: string, now: Date): Promise<'due' | 'up_to_date' | 'paused'> {
  if (await repoSyncEnabled(projectId)) {
    await makeRepoSyncDue(projectId);
    return 'due';
  }
  const { row, head } = await rowAndHead(projectId);
  if (row?.pausedAt) return 'paused';
  if (head !== null && row?.lastVersionId === head) return 'up_to_date';
  if (row) {
    await db
      .update(configGitExports)
      .set({ nextAttemptAt: now, failedHeadVersionId: null, updatedAt: now })
      .where(and(eq(configGitExports.projectId, projectId), isNull(configGitExports.pausedAt)));
  }
  return 'due';
}

/**
 * Pause (`paused`) or resume the export of `projectId`, as `userId`. A pause
 * writes the row when the job never looked at the workspace (`skipped`, no
 * code). A resume clears the pause and makes the row due now; a head that
 * failed is tried again. A workspace deleted meanwhile (`23503`) writes
 * nothing.
 */
export async function setConfigExportPaused(projectId: string, paused: boolean, userId: string, now: Date): Promise<void> {
  try {
    if (paused) {
      await db
        .insert(configGitExports)
        .values({ projectId, status: 'skipped', pausedAt: now, pausedBy: userId, updatedAt: now })
        .onConflictDoUpdate({ target: configGitExports.projectId, set: { pausedAt: now, pausedBy: userId, updatedAt: now } });
      return;
    }
    await db
      .update(configGitExports)
      .set({ pausedAt: null, pausedBy: null, nextAttemptAt: now, failedHeadVersionId: null, updatedAt: now })
      .where(eq(configGitExports.projectId, projectId));
  } catch (err) {
    if (errorSqlstate(err) === '23503') return;
    throw err;
  }
}
