/**
 * What turning `config_volume` on does around the flag's own write
 * (feature-flags/write.ts), so a workspace has every file it had:
 *
 * 1. {@link prepareConfigSwitch}: plan, and stop at the first refusal before
 *    anything is written (./plan.ts). Then the config goes to the config
 *    volume and every other file to `/Project`, both at one commit.
 *    A manifest in an old format is converted between the two, in a version
 *    of its own (./convert.ts).
 * 2. write.ts splits the agents and seeds access on the volume.
 * 3. {@link gitMovedSince}: a commit that landed meanwhile starts a new round
 *    from it. The flag is written only when the default branch stands still.
 * 4. {@link settleConfigSwitch}: a commit that landed in the last moment, or
 *    a merge that was on its way, comes in as GitHub sync brings one in.
 *
 * A failure before the flag leaves the workspace on git as it was: what is
 * on the volume and in `/Project` serves nobody yet, and the next try makes
 * both equal to git again (`keptVolumeHead`, ./folder.ts).
 */
import { failureText } from '../../shared/error-cause';
import { sessionSandboxes } from '@kortix/db';
import { and, eq, inArray } from 'drizzle-orm';
import { logger } from '../../lib/logger';
import { recordAuditEvent } from '../../shared/audit';
import { startProjectFolderCopy } from '../../drives/project-folder';
import { db } from '../../shared/db';
import { findConfigVolume, reconcileConfigHead } from '../config-volume';
import { importTipForSwitch } from '../config-volume/import';
import { withProjectGitAuth } from '../lib/git';
import { loadProjectRow } from '../lib/project-access';
import type { ProjectRow } from '../lib/serializers';
import { remoteTip } from '../repo-sync/git';
import { syncOnce } from '../repo-sync/once';
import { remoteKeyOf } from '../repo-sync/pass';
import { type FileRecord, recordSwitchedState, repoSyncEnabled } from '../repo-sync/store';
import { noteOpenChangeRequests } from './change-requests';
import { ConfigSwitchRefusedError, switchRefusalOf, type SwitchRefusal } from './errors';
import { saveConversion } from './convert';
import { applyFolderCopy } from './folder';
import { type ConfigSwitchOptions, type ConfigSwitchPlan, planConfigSwitch } from './plan';

/** Rounds before the switch gives up on a branch that keeps moving. */
export const CONFIG_SWITCH_ROUNDS = 3;

export const CONFIG_SWITCH_AUDIT_ACTION = 'admin.project.config_volume.switch';

/** What a switch did or would do: paths where the other records name paths, never content. */
export interface ConfigSwitchReport {
  project_id: string;
  /** `healed`: the volume served already, and files were missing. */
  status: 'would_switch' | 'would_heal' | 'switched' | 'healed' | 'already_switched' | 'refused';
  git_sha: string | null;
  refusals: SwitchRefusal[];
  config: { files: number; bytes: number };
  project_folder: { files: number; bytes: number; unchanged: number; replaced: number; removed: number; kept: string[] } | null;
  left_out: Array<{ path: string; reason: string }>;
  agents: number;
  /** The old format the manifest was in; null: the current one. */
  converted_from: 1 | 2 | null;
  /** The version that converts it: the files it writes and deletes, and what the current format has no place for. */
  converted: { rewrites: string[]; deletes: string[]; dropped: string[] } | null;
}

export interface PreparedSwitch {
  /** The commit the copy was made at; null: nothing was missing. */
  sha: string | null;
  /** `keep`: the volume holds changes git does not, and git's own since come in after the flag. `served`: a heal. */
  config: ConfigSwitchPlan['config'];
  /** See {@link ConfigSwitchPlan.adopts}. */
  adopts: boolean;
  report: ConfigSwitchReport;
}

export { planConfigSwitch } from './plan';
export { openChangeRequests } from './change-requests';

/**
 * The sessions that run now. Each keeps its clone in `/workspace` with
 * everything in it, but can push no branch from the switch on (403
 * `git_needs_manage`): it saves with `kortix config push` or in Files.
 */
export const runningSessions = (projectId: string): Promise<number> =>
  db.$count(sessionSandboxes, and(eq(sessionSandboxes.projectId, projectId), inArray(sessionSandboxes.status, ['provisioning', 'active'])));

/** What happens to a push of a person from now on: GitHub sync brings it in (`on`), or nothing does (`off`). */
export async function githubSyncOf(project: ProjectRow): Promise<'on' | 'off' | 'no_repository'> {
  if (!project.repoUrl) return 'no_repository';
  return (await repoSyncEnabled(project.projectId)) ? 'on' : 'off';
}

/** What the switch did once `plan` ran; a dry run says the same with `would_`. */
export const doneStatus = (plan: ConfigSwitchPlan): 'switched' | 'healed' | 'already_switched' =>
  plan.heal && (plan.folder || (plan.conversion && !plan.split)) ? 'healed' : plan.heal && !plan.split ? 'already_switched' : 'switched';

export function reportOf(plan: ConfigSwitchPlan | null, projectId: string, status: ConfigSwitchReport['status']): ConfigSwitchReport {
  const folder = plan?.folder ?? null;
  const written = folder ? [...folder.absent, ...folder.replace.map(({ file }) => file)] : [];
  return {
    project_id: projectId,
    status,
    git_sha: plan?.tip?.sha ?? folder?.sha ?? null,
    refusals: (plan?.refusals ?? []).map((err) => switchRefusalOf(err)!),
    config: { files: plan?.tip?.files.length ?? 0, bytes: plan?.tip?.bytes ?? 0 },
    project_folder: folder && {
      files: written.length,
      bytes: written.reduce((n, file) => n + folder.sizeOf(file), 0),
      unchanged: folder.same,
      replaced: folder.replace.length,
      removed: folder.remove.length,
      kept: folder.kept,
    },
    left_out: folder?.leftOut ?? [],
    agents: plan?.split?.agents ?? 0,
    converted_from: plan?.conversion?.from ?? null,
    converted: plan?.conversion ? { rewrites: plan.conversion.files.map((file) => file.path), deletes: plan.conversion.removes, dropped: plan.conversion.dropped } : null,
  };
}

/** Step 1; null when there is no project. `after`: the project's metadata once the flag is written. */
export async function prepareConfigSwitch(projectId: string, after: Record<string, unknown>, opts: ConfigSwitchOptions & { actorUserId: string | null }): Promise<PreparedSwitch | null> {
  const project = await loadProjectRow(projectId);
  if (!project) return null;
  const plan = await planConfigSwitch(project, after, opts);
  if (plan.refusals.length) throw plan.refusals[0]!;
  if (plan.config === 'keep') {
    logger.warn(`[config-switch] project ${projectId}: the config volume holds a version git does not have; the switch keeps it, and brings git's changes since into it`);
  }
  // The kept version is on record from here: a switch that stops now is not to take it for its own.
  if (plan.config === 'keep') await reconcileConfigHead((await findConfigVolume(projectId))!);
  // Before the first write to any store: a version nobody is named for, in a switch that never ended, is the switch's.
  if (plan.folder && plan.config === 'import') await startProjectFolderCopy(projectId, plan.folder.sha);
  const imported = plan.config === 'import' ? await importTipForSwitch(plan.project, plan.reader, plan.tip!, opts.actorUserId) : null;
  if (plan.conversion) await saveConversion({ ...plan.project, metadata: plan.after } as ProjectRow, plan.conversion, imported?.version_id ?? plan.version!);
  if (plan.folder) {
    await applyFolderCopy(plan.project, plan.folder, { heal: plan.heal });
    await recordSwitchedState(projectId, remoteKeyOf(plan.project), switchedFiles(plan, imported !== null), imported && { commit: plan.tip!.sha, version: imported.version_id! });
  }
  return { sha: plan.tip?.sha ?? null, config: plan.config, adopts: plan.adopts && plan.folder !== null, report: reportOf(plan, projectId, doneStatus(plan)) };
}

/** What both sides hold now, as GitHub sync records it: the split and every change from here on is a change to these. */
function switchedFiles(plan: ConfigSwitchPlan, config: boolean): FileRecord[] {
  const record = (side: FileRecord['side']) => ({ path, oid, mode }: { path: string; oid: string; mode: string | number }): FileRecord => ({ path, side, copy: { oid, mode: mode === '100755' || mode === 0o755 ? '100755' : '100644' }, stamp: null, hold: null });
  return [...plan.folder!.copied.map(record('folder')), ...(config ? plan.tip!.files.map(record('config')) : [])];
}

/** Whether the branch must stand still for the flag to be written: a volume that keeps its head takes git's changes in afterwards. */
export const watchesGit = (prepared: PreparedSwitch | null): prepared is PreparedSwitch & { sha: string } => prepared !== null && prepared.sha !== null && prepared.config === 'import';

/** Whether the default branch left the commit the switch copied. A remote that does not answer throws: the flag is not written on a guess. */
export async function gitMovedSince(projectId: string, sha: string): Promise<boolean> {
  const project = (await loadProjectRow(projectId))!;
  const tip = await remoteTip(await withProjectGitAuth(project), project.defaultBranch);
  if (tip === undefined) throw new ConfigSwitchRefusedError('config_switch_git_moving', 'The repository did not answer, so the switch cannot tell whether a commit landed while it ran. config_volume is as it was. Try again.');
  return tip !== sha;
}

export const gitKeepsMoving = () =>
  new ConfigSwitchRefusedError('config_switch_git_moving', `Commits kept landing on the default branch during ${CONFIG_SWITCH_ROUNDS} tries. config_volume is as it was. Try again when it is quieter.`);

/**
 * After the flag: bring in what reached git between the last look and the
 * write. Never throws: the switch happened. What does not come in is logged
 * and audited with its paths, and stays in git's history.
 * Each open change request says what the switch means for it.
 */
export async function settleConfigSwitch(projectId: string, prepared: PreparedSwitch): Promise<void> {
  await noteOpenChangeRequests(projectId);
  if (!prepared.sha || prepared.config === 'served') return;
  try {
    if (prepared.config === 'import' && !(await gitMovedSince(projectId, prepared.sha))) return;
    const project = (await loadProjectRow(projectId))!;
    const { commit, unread, conflicts, problems } = await syncOnce(project, 'inbound');
    // Of a kept volume the losing copy can be Kortix's too: it stays in the config history.
    const lost = conflicts.map((conflict) => conflict.path);
    const paths = [...new Set([...unread, ...lost])].sort();
    logger.info(`[config-switch] project ${projectId}: git moved during the switch; its changes up to ${commit.slice(0, 10)} came in, ${paths.length} need a look`);
    if (paths.length) await reportLateChanges(project, commit, paths, problems.map((problem) => problem.code));
  } catch (err) {
    logger.error(`[config-switch] project ${projectId}: a commit may have landed during the switch and could not be read; compare the default branch with ${prepared.sha.slice(0, 10)}`, { error: failureText(err) });
  }
}

async function reportLateChanges(project: ProjectRow, commit: string, paths: string[], codes: string[]): Promise<void> {
  logger.error(`[config-switch] project ${project.projectId}: ${paths.length} file(s) that git changed during the switch did not come in, or changed on both sides; compare them with ${commit}`, { codes });
  await recordAuditEvent({
    accountId: project.accountId,
    projectId: project.projectId,
    actorUserId: null,
    actorType: 'system',
    action: CONFIG_SWITCH_AUDIT_ACTION,
    outcome: 'failure',
    resourceType: 'project',
    resourceId: project.projectId,
    after: { git_sha: commit, not_brought_in: paths.slice(0, 50), total: paths.length, codes },
    metadata: { step: 'settle' },
  });
}
