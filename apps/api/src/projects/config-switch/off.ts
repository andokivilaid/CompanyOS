/**
 * What turning `config_volume` off does around the flag's own write
 * (feature-flags/write.ts). Git serves the workspace again from then on, so
 * its default branch first gets every change made while the flag was on: the
 * config, and the files of `/Project`, whether GitHub sync is on or not.
 *
 * 1. {@link leaveConfigVolume}: send it all, and refuse when git cannot take
 *    a part of it (409 `config_off_not_in_git`, with the paths and why).
 * 2. {@link refuseMovedHead}, in the transaction of the flag: a version saved
 *    after step 1 is not in git.
 * 3. {@link settleConfigOff}: what a running box wrote to `/Project` until
 *    its mount went follows.
 *
 * `/Project` and the config volume stay in storage. The next switch to on
 * starts from git and brings both up to date.
 */
import { failureText } from '../../shared/error-cause';
import { configGitExports } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { logger } from '../../lib/logger';
import { recordAuditEvent } from '../../shared/audit';
import { db } from '../../shared/db';
import { findConfigVolume } from '../config-volume';
import { findConfigVolumeRow } from '../config-volume/rows';
import type { ProjectRow } from '../lib/serializers';
import { RepoSyncError } from '../repo-sync/errors';
import type { PassReport } from '../repo-sync/pass';
import { syncOnce } from '../repo-sync/once';
import { clearChangeRequestNotes } from './change-requests';
import { ConfigSwitchRefusedError } from './errors';
import { CONFIG_SWITCH_AUDIT_ACTION } from './switch';

export interface ConfigOffReport {
  project_id: string;
  git_sha: string | null;
  /** Changes git did not take: they stay in the volume's history and in `/Project`. */
  not_in_git: Array<{ path: string; reason: string }>;
  /** Files the repository's `.gitignore` keeps out of git. */
  ignored: string[];
  /** The version sent; the flag is written only while it is the head. */
  version: string | null;
}

const OFF_ROUNDS = 3;

const refusedOff = (message: string, paths: readonly string[] = [], reasons?: Record<string, number>) =>
  new ConfigSwitchRefusedError('config_off_not_in_git', `${message} config_volume is still on. Fix this and turn it off again, or leave the changes behind with the script's --off --leave-behind.`, {
    ...(paths.length ? { paths } : {}),
    ...(reasons ? { reasons } : {}),
  });

/** Step 1. Null when there is nothing git could lack: no repository, or no version. `leaveBehind`: go off whatever git does not take. */
export async function leaveConfigVolume(project: ProjectRow, opts: { leaveBehind: boolean }): Promise<ConfigOffReport | null> {
  if (!project.repoUrl || !(await findConfigVolume(project.projectId))?.head) return null;
  const done = (report: Partial<ConfigOffReport>): ConfigOffReport => ({ project_id: project.projectId, git_sha: null, not_in_git: [], ignored: [], version: null, ...report });
  let sent: PassReport;
  try {
    await refusePausedExport(project.projectId);
    // A version saved while a pass ran goes with the next one.
    for (let round = 1; ; round++) {
      sent = await syncOnce(project, 'outbound');
      if (round === OFF_ROUNDS || (await findConfigVolume(project.projectId))?.head === sent.version) break;
    }
  } catch (err) {
    if (!opts.leaveBehind) throw err instanceof RepoSyncError ? refusedOff(`The repository did not get the changes made while the flag was on: ${err.message}`, err.paths) : err;
    logger.error(`[config-switch] project ${project.projectId}: config_volume goes off, and git did not get the changes made while it was on`, { error: failureText(err) });
    await auditOff(project, done({}), err instanceof RepoSyncError ? err.code : 'failed');
    return done({});
  }
  const codeOf = (path: string) => sent.problems.find((problem) => problem.paths.includes(path))?.code;
  const report = done({ git_sha: sent.commit, not_in_git: sent.unsent.map(({ path, reason }) => ({ path, reason: codeOf(path) ?? reason })), ignored: sent.ignored, version: sent.version });
  if (report.not_in_git.length) {
    const reasons: Record<string, number> = {};
    for (const { reason } of report.not_in_git) reasons[reason] = (reasons[reason] ?? 0) + 1;
    if (!opts.leaveBehind) {
      const why = sent.problems[0]?.message;
      throw refusedOff(`${report.not_in_git.length} file(s) changed while the flag was on cannot go to the repository (${Object.entries(reasons).map(([reason, n]) => `${reason}: ${n}`).join(', ')}).${why ? ` ${why}` : ''}`, report.not_in_git.map(({ path }) => path), reasons);
    }
    logger.error(`[config-switch] project ${project.projectId}: config_volume goes off, and git lacks ${report.not_in_git.length} file(s)`, { reasons });
  }
  await auditOff(project, report, null);
  return report;
}

/** An operator stopped every Kortix commit to this repository: the switch makes none either. */
async function refusePausedExport(projectId: string): Promise<void> {
  const [row] = await db.select({ pausedAt: configGitExports.pausedAt }).from(configGitExports).where(eq(configGitExports.projectId, projectId)).limit(1);
  if (row?.pausedAt) throw new RepoSyncError('push_rejected', 'the config git export of this workspace is paused.');
}

/** Step 2: throws when a config version was saved since step 1. `executor`: the flag write's transaction. */
export async function refuseMovedHead(projectId: string, version: string, executor: Parameters<typeof findConfigVolumeRow>[1]): Promise<void> {
  if ((await findConfigVolumeRow(projectId, executor))?.headVersionId === version) return;
  throw refusedOff('Somebody saved the config while the flag went off, and the repository does not have that change.');
}

/** Step 3, once no box mounts `/Project` any more. `project`: the row while the flag was on. Never throws. */
export async function settleConfigOff(project: ProjectRow): Promise<void> {
  await clearChangeRequestNotes(project.projectId);
  try {
    const { unsent } = await syncOnce(project, 'outbound');
    if (unsent.length) logger.error(`[config-switch] project ${project.projectId}: ${unsent.length} file(s) of /Project written while config_volume went off are not in git`);
  } catch (err) {
    logger.error(`[config-switch] project ${project.projectId}: what the last sessions wrote to /Project may not be in git`, { error: failureText(err) });
  }
}

async function auditOff(project: ProjectRow, report: ConfigOffReport, code: string | null): Promise<void> {
  if (!code && !report.not_in_git.length) return;
  await recordAuditEvent({
    accountId: project.accountId,
    projectId: project.projectId,
    actorUserId: null,
    actorType: 'system',
    action: CONFIG_SWITCH_AUDIT_ACTION,
    outcome: 'failure',
    resourceType: 'project',
    resourceId: project.projectId,
    after: { git_sha: report.git_sha, not_in_git: report.not_in_git.slice(0, 50), total: report.not_in_git.length, code },
    metadata: { step: 'off' },
  });
}
