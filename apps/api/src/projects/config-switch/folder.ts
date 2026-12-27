/**
 * The project folder half of the switch to the config volume: every file of
 * the repository that is not config goes to `/Project`, at one commit, before
 * the flag is written.
 *
 * Git is the truth until then, so `/Project` becomes git's tree. A workspace
 * can have been on before, or have an unfinished copy, so each file that is
 * there already is one of:
 * - git's bytes: left;
 * - an older copy of the repository's file (its bytes at a commit an earlier
 *   copy read, or the last state GitHub sync recorded): replaced, or removed
 *   when git no longer has the file;
 * - anything else at a path git needs: a person's or an agent's work, and
 *   the switch refuses with the paths. A file at a path git has no file at
 *   stays.
 *
 * `heal`: the flag is on already and the copy was never made or stopped half
 * way. `/Project` is the truth then: only files that are missing are written,
 * and nothing is replaced or removed.
 */
import { PROJECT_FOLDER_DIR } from '@kortix/shared';
import { noteDriveWrite } from '../../drives/conflicts';
import { pathWithinFolder } from '../../drives/folders';
import { assertDriveWriteFits, driveLimitsFor, forgetDriveUsage } from '../../drives/limits';
import { finishProjectFolderCopy, PROJECT_FOLDER_STRUCTURE, projectFolderCopyOf, startProjectFolderCopy } from '../../drives/project-folder';
import { type DriveRow, ensureProjectDrive, findProjectDrive, listFolderGrants, writeDriveVolume } from '../../drives/service';
import { DriveStorageError, writeVolumeFiles } from '../../drives/volumes';
import { mapWithConcurrency } from '../../shared/map-with-concurrency';
import {
  batches,
  collidingPaths,
  commitPaths,
  gitBlob,
  loadPlanned,
  type Placed,
  placeOnDrive,
  ProjectFolderImportRefusedError,
  type ProjectFolderImportLimits,
  ProjectFolderVerifyError,
  type UncopyableReason,
} from '../config-volume/project-folder-import';
import type { ProjectRow } from '../lib/serializers';
import { type FolderFile, type FolderListing, listProjectFolder, readFolderFile, removeFolderFiles, writeFolderFiles } from '../repo-sync/folder-side';
import { blobOid, repositoryPath } from '../repo-sync/plan';
import { findSyncLink, readSyncFiles } from '../repo-sync/store';
import { ConfigSwitchRefusedError } from './errors';
import { repeatingLinks } from './links';

const READ_CONCURRENCY = 8;

export interface FolderCopyPlan {
  sha: string;
  repoPath: string;
  /** Git's files `/Project` lacks. */
  absent: Placed[];
  /** Older copies of the repository's files, each with git's file now. */
  replace: Array<{ file: Placed; old: FolderFile }>;
  /** Older copies of files git no longer has. */
  remove: FolderFile[];
  same: number;
  /** Every file of git's that `/Project` holds once the copy ran. */
  copied: Placed[];
  /** Heal only: files that differ from git's and stay. */
  kept: string[];
  leftOut: Array<{ path: string; reason: UncopyableReason }>;
  /** `/Project` as the plan found it. */
  listing: FolderListing;
  sizeOf(file: Placed): number;
}

export interface FolderCopyInput {
  project: ProjectRow;
  repoPath: string;
  sha: string;
  /** The paths the config volume takes. */
  config: ReadonlySet<string>;
  limits: ProjectFolderImportLimits;
  acceptLeftOut: boolean;
  heal: boolean;
}

const isExecutable = (file: Placed) => file.mode === '100755';
const modeOf = (file: Placed) => (isExecutable(file) ? 0o755 : 0o644) as 0o644 | 0o755;

/** What the copy would do, and every reason not to. Writes nothing. Throws a refusal it cannot plan past. */
export async function planFolderCopy(input: FolderCopyInput): Promise<{ plan: FolderCopyPlan; refusals: Error[] }> {
  const { project, repoPath, sha, limits, heal } = input;
  const refusals: Error[] = [];
  const drive = await findProjectDrive(project.projectId);
  const folder = await listProjectFolder(drive);
  const copy = projectFolderCopyOf(project.metadata);
  if (!copy && !heal) {
    const taken = await peoplesPaths(drive, folder);
    if (taken.length) refusals.push(folderTaken(sha, taken));
  }

  const tree = await commitPaths(repoPath, sha);
  const { candidates, uncopyable } = placeOnDrive(tree, input.config);
  const colliding = collidingPaths(candidates);
  if (colliding.size) refusals.push(collision(sha, [...colliding]));
  const placed = candidates.filter((file) => !colliding.has(file.path));
  const sizes = await loadPlanned(repoPath, project.projectId, sha, placed, limits);
  const sizeOf = (file: Placed) => sizes.get(file.oid)!;
  const { fileBytes } = await driveLimitsFor(project.accountId);
  for (const file of placed) if (sizeOf(file) > fileBytes) uncopyable.set(file.path, { reason: 'file_too_large', bytes: sizeOf(file) });

  const older = await olderCopies(project, repoPath, copy ? [copy.copied, ...copy.copying] : []);
  const plan: FolderCopyPlan = { sha, repoPath, absent: [], replace: [], remove: [], same: 0, copied: [], kept: [], leftOut: [...uncopyable].map(([path, { reason }]) => ({ path, reason })), listing: folder, sizeOf };
  const there: Array<{ file: Placed; old: FolderFile }> = [];
  const conflicts: string[] = [];
  for (const file of placed) {
    if (uncopyable.has(file.path)) continue;
    const old = folder.files.get(file.drivePath);
    if (old) there.push({ file, old });
    else if (blocked(file.drivePath, folder)) conflicts.push(file.drivePath);
    else plan.absent.push(file);
  }
  await mapWithConcurrency(there, READ_CONCURRENCY, async ({ file, old }) => {
    const bytes = await readFolderFile(drive!, old);
    if (!bytes) return void plan.absent.push(file);
    const oid = blobOid(bytes);
    const equal = oid === file.oid;
    if (equal && (old.executable === null || old.executable === isExecutable(file))) plan.same++;
    else if (!heal && (equal || older(file.path, oid))) plan.replace.push({ file, old });
    else conflicts.push(old.drivePath);
  });
  const inGit = new Set(candidates.map((file) => file.drivePath));
  await mapWithConcurrency(heal ? [] : [...folder.files.values()].filter((file) => !inGit.has(file.drivePath)), READ_CONCURRENCY, async (file) => {
    const path = repositoryPath(file.drivePath);
    if (!path || !older(path)) return;
    const bytes = await readFolderFile(drive!, file);
    if (bytes && older(path, blobOid(bytes))) plan.remove.push(file);
  });
  const differs = new Set(conflicts);
  plan.copied = placed.filter((file) => !uncopyable.has(file.path) && !differs.has(file.drivePath));
  for (const list of [plan.absent, conflicts, plan.remove]) list.sort((a, b) => (key(a) < key(b) ? -1 : 1));

  if (heal) plan.kept = conflicts;
  else if (conflicts.length && !refusals.some((err) => err instanceof ProjectFolderImportRefusedError && err.code === 'project_folder_taken')) {
    refusals.push(
      new ConfigSwitchRefusedError(
        'config_switch_folder_conflict',
        `${PROJECT_FOLDER_DIR} holds ${conflicts.length} file(s) that differ from the repository at ${sha} and are not an older copy of it. Put each change into the repository, or move the file out of ${PROJECT_FOLDER_DIR}, then turn config_volume on again. Nothing was changed.`,
        { paths: conflicts },
      ),
    );
  }
  if (plan.leftOut.length && !input.acceptLeftOut) {
    const moves = new Set([...input.config, ...placed.filter((file) => !uncopyable.has(file.path)).map((file) => file.path)]);
    const repeats = await repeatingLinks(repoPath, tree, moves);
    const lost = plan.leftOut.filter((file) => !repeats.has(file.path));
    if (lost.length) refusals.push(leftOut(sha, lost));
  }
  try {
    await assertRoom(project, drive, plan);
  } catch (err) {
    if (!(err instanceof DriveStorageError)) throw err;
    refusals.push(err);
  }
  return { plan, refusals };
}

const key = (item: string | { drivePath: string }) => (typeof item === 'string' ? item : item.drivePath);

/** Read only: the refusal a person's upload of the same files gets. */
async function assertRoom(project: ProjectRow, drive: DriveRow | null, plan: FolderCopyPlan): Promise<void> {
  const sizes = [...plan.absent, ...plan.replace.map(({ file }) => file)].map(plan.sizeOf);
  if (!sizes.length) return;
  await assertDriveWriteFits(
    { accountId: project.accountId, platinumVolumeName: drive?.platinumVolumeName ?? '', platinumVolumeRegion: drive?.platinumVolumeRegion ?? null, platinumVolumeId: drive?.platinumVolumeId ?? null },
    { sizes, replaces: async () => plan.replace.reduce((n, { old }) => n + old.size, 0) },
  );
}

/** What `/Project` holds while Kortix never made it. */
async function peoplesPaths(drive: DriveRow | null, folder: FolderListing): Promise<string[]> {
  const grants = drive ? (await listFolderGrants(drive)).filter((grant) => pathWithinFolder(grant.path, PROJECT_FOLDER_DIR)).map((grant) => grant.path) : [];
  return [...new Set([...folder.files.keys(), ...folder.links, ...[...folder.folders].filter((path) => !PROJECT_FOLDER_STRUCTURE.includes(path)), ...grants])].sort();
}

/** Whether a git file cannot be written at `drivePath`: a folder or a link is there, or a file on its way. */
function blocked(drivePath: string, folder: FolderListing): boolean {
  if (folder.folders.has(drivePath) || folder.links.includes(drivePath)) return true;
  for (let at = drivePath.lastIndexOf('/'); at > 0; at = drivePath.lastIndexOf('/', at - 1)) {
    const above = drivePath.slice(0, at);
    if (folder.files.has(above) || folder.links.includes(above)) return true;
  }
  return false;
}

/** Whether a repository path had content `oid` (absent: any) in an earlier copy: at the commits `shas`, or when GitHub sync ran last. */
async function olderCopies(project: ProjectRow, repoPath: string, shas: readonly string[]): Promise<(path: string, oid?: string) => boolean> {
  const known = new Map<string, Set<string>>();
  const add = (path: string, oid: string) => known.set(path, (known.get(path) ?? new Set()).add(oid));
  for (const sha of new Set(shas)) {
    if (!/^[0-9a-f]{40}$/.test(sha)) continue;
    // A commit the repository lost (a rewritten branch): its files count as a person's, and the switch says so.
    const tree = await commitPaths(repoPath, sha).catch(() => []);
    for (const entry of tree) add(entry.path, entry.oid);
  }
  const link = await findSyncLink(project.projectId);
  if (link) for (const record of (await readSyncFiles(link.linkId)).values()) if (record.side === 'folder' && record.copy) add(record.path, record.copy.oid);
  return (path, oid) => (oid === undefined ? known.has(path) : (known.get(path)?.has(oid) ?? false));
}

/** Copy. The marker says `copying` from before the first file until the last one was seen in a listing. */
export async function applyFolderCopy(project: ProjectRow, plan: FolderCopyPlan, opts: { heal: boolean }): Promise<void> {
  const { projectId, accountId } = project;
  const { repoPath, sizeOf } = plan;
  await startProjectFolderCopy(projectId, plan.sha);
  const writes = plan.absent.length + plan.replace.length + plan.remove.length;
  if (writes) {
    const drive = await ensureProjectDrive(accountId, projectId);
    for (const batch of batches(plan.absent, sizeOf)) {
      const files = await mapWithConcurrency(batch, READ_CONCURRENCY, async (file) => ({ path: file.drivePath, bytes: await gitBlob(repoPath, file.oid, sizeOf(file)), mode: modeOf(file) }));
      await writeDriveVolume(drive, (volume) => writeVolumeFiles(volume, files, { overwrite: false })).catch((err: unknown) => {
        if (err instanceof DriveStorageError && (err.code === 'path_exists' || err.code === 'file_changed')) throw changed(files.map((file) => file.path));
        throw err;
      });
    }
    const results = [
      ...(await removeFolderFiles(drive, plan.remove, async () => {})),
      ...[
        ...(await writeFolderFiles(
          drive,
          plan.replace.map(({ file, old }) => ({ drivePath: file.drivePath, mode: modeOf(file), replaces: old, bytes: () => gitBlob(repoPath, file.oid, sizeOf(file)) })),
          async () => {},
          Infinity,
        )),
      ].map(([path, { result }]) => [path, result] as const),
    ];
    const failed = results.filter(([, result]) => result !== 'done').map(([path]) => path);
    if (failed.length) throw changed(failed);
    noteDriveWrite(drive.driveId);
    forgetDriveUsage(drive.platinumVolumeName);
    const after = await listProjectFolder(drive);
    const wrong = [...plan.absent, ...plan.replace.map(({ file }) => file)].filter((file) => after.files.get(file.drivePath)?.size !== sizeOf(file)).map((file) => file.path);
    if (wrong.length) throw new ProjectFolderVerifyError(wrong.sort());
  }
  // A heal keeps files that differ, so the commit is no copy of the folder.
  await finishProjectFolderCopy(projectId, opts.heal && plan.kept.length ? null : plan.sha);
}

const changed = (paths: readonly string[]) =>
  new ConfigSwitchRefusedError('config_switch_folder_changed', `Somebody changed ${paths.length} file(s) of ${PROJECT_FOLDER_DIR} during the switch. config_volume is as it was. Turn it on again.`, { paths });

const folderTaken = (sha: string, paths: string[]) =>
  new ProjectFolderImportRefusedError(
    'project_folder_taken',
    409,
    `${PROJECT_FOLDER_DIR} in the workspace's Files holds ${paths.length} file(s), folder(s) or share(s) that people made (${paths.slice(0, 5).join(', ')}). Move them out of ${PROJECT_FOLDER_DIR}, then try again. Nothing was changed.`,
    { git_sha: sha, paths: paths.slice(0, 200), total: paths.length },
  );

const collision = (sha: string, paths: string[]) =>
  new ProjectFolderImportRefusedError(
    'project_folder_collision',
    409,
    `${paths.length} path(s) at ${sha} would merge in Files: two on one path, or a root Memory or Apps beside memory/ and apps/ (${paths.sort().slice(0, 5).join(', ')}). Rename them in git, then try again. Nothing was changed.`,
    { git_sha: sha, paths: paths.slice(0, 200), total: paths.length },
  );

function leftOut(sha: string, files: FolderCopyPlan['leftOut']): ConfigSwitchRefusedError {
  const reasons: Record<string, number> = {};
  for (const { reason } of files) reasons[reason] = (reasons[reason] ?? 0) + 1;
  return new ConfigSwitchRefusedError(
    'config_switch_files_left_out',
    `Files cannot hold ${files.length} file(s) of the repository at ${sha} (${Object.entries(reasons).map(([reason, n]) => `${reason}: ${n}`).join(', ')}): agents would lose them. Replace them in the repository, or accept that only git keeps them with the script's --accept-left-out. Nothing was changed.`,
    { paths: files.map((file) => file.path), reasons },
  );
}
