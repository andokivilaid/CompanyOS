/**
 * The switch of a workspace to one tree (flag `config_one_tree`, One Tree
 * Plan P5; feature-flags/write.ts runs it around its own write).
 *
 *   /Project/Memory/<path>           → /Memory/<path>, in Files
 *   every other file of /Project     → the config volume, at its repository path
 *
 * Nothing in `/Project` is changed: it stays in storage as a backup nobody
 * sees. The steps, in order:
 * 1. Refuse. Every reason not to switch is found before the first write
 *    ({@link OneTreeRefusedError}); a dry run answers them all.
 * 2. Record every file it will write, by its content. Copy memory to
 *    `/Memory`, and send the other files to the config volume as one save
 *    that nobody sees yet.
 * 3. List `/Project` again. A file that changed meanwhile starts a new round.
 * 4. In one database transaction: the access rows, the volume version, the
 *    flag. When it fails, the files of the version and the copies go
 *    (undo.ts). When it was stored and only the reply was lost, the switch
 *    goes on: the row of the switch says which.
 * 5. Settle: a file changed or deleted in `/Project` between step 3 and the
 *    moment the boxes let go of it is brought over (settle.ts).
 *
 * The switch is on record from step 2 to the end of step 5 (intent.ts), which
 * says what each moment between them leaves behind. When its process stops, a
 * job undoes it, or finishes it once the flag is stored (recover.ts). GitHub
 * sync and the git export do not run before the flag.
 *
 * Access (`access.ts`): each audience keeps the level it had on each file.
 */
import { eq } from 'drizzle-orm';
import type { FeatureFlagKey } from '@kortix/api-contract';
import { PROJECT_FOLDER_DIR, projectFolderMade } from '../../drives/project-folder';
import { FOLDER_MARKER } from '../../drives/folders';
import { FilesReservedNameError, memoryFolderName } from '../../drives/reserved-names';
import { type DriveRow, ensureProjectDrive, findProjectDrive, listFolderGrants, listFolderListRows, readDriveVolume, setFolderGrant, setFolderListRow } from '../../drives/service';
import { DriveHeadMovedError, DriveStorageError, listVolumeFiles } from '../../drives/volumes';
import { noteDriveWrite } from '../../drives/conflicts';
import { assertDriveWriteFits, forgetDriveUsage } from '../../drives/limits';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { generalAccessOn, withConfigGrantLock } from '../../iam/path-access';
import { logger } from '../../lib/logger';
import { db, withDbTransaction } from '../../shared/db';
import { mapWithConcurrency } from '../../shared/map-with-concurrency';
import { projectsView } from '../../workspaces/rows';
import { CONFIG_EXPORT_MAX_BYTES, CONFIG_EXPORT_TREE_MAX_FILES } from '../config-git-export/export';
import { isExportablePath } from '../config-git-export/writer';
import { CONFIG_FILE_MAX_BYTES, CONFIG_SAVE_MAY_HAVE_LANDED, type ConfigFileBytes, type ConfigVolume, configTreePages, findConfigVolume, readConfigFileBytes, reconcileConfigHead, stageConfigVersionBytes } from '../config-volume';
import { CONFIG_IMPORT_SCRIPT } from '../config-volume/import';
import { recordVersionPaths } from '../config-volume/paths';
import { loadProjectRow } from '../lib/project-access';
import type { ProjectRow } from '../lib/serializers';
import { type FolderFile, type FolderListing, listProjectFolder, readFolderFile, writeFolderFiles } from '../repo-sync/folder-side';
import { blobOid, repositoryPath } from '../repo-sync/plan';
import { claimSyncLink, findSyncLink, moveFolderRecordsToConfig, renewSyncLease, type SyncLink, writeSyncLink } from '../repo-sync/store';
import { accessChanges, planAccess } from './access';
import { loadedByAgents, servedConfigTest } from './config-rule';
import { accessInput, type AccessWorld, readAccessAt, readRows, type RowChange, rowChanges, type StoredAccess, writeAccess } from './audiences';
import { OneTreeRefusedError } from './errors';
import { beginSwitch, endSwitch, keepSwitch, renewSwitch, settlingSwitch, type Switch, SwitchLostError, takeOverSwitch } from './intent';
import { memoryFolder, MOVE_AUTHOR, MOVE_MESSAGE } from './names';
import { type LeftOutReason, type MovePlan, planMoves } from './paths';
import { gaveUp, recoverSwitch } from './recover';
import { modeOf, settleLateEdits } from './settle';
import { undoSwitch } from './undo';

const ONE_TREE: FeatureFlagKey = 'config_one_tree';
/** Rounds before the switch gives up on files that keep changing. */
const ROUNDS = 3;
/** Access rows one switch writes at most. */
const MAX_ROW_CHANGES = 5_000;
const READ_CONCURRENCY = 16;
const MAY_HAVE_LANDED = new Set<string>(Object.values(CONFIG_SAVE_MAY_HAVE_LANDED));
const SYNC_WAIT_S = 60;

export interface OneTreeOptions {
  /** Files and bytes of `/Project` one run may move. The operator script passes none. */
  limits?: { files: number; bytes: number };
  /** Switch although files cannot move: they stay in the backup only. */
  acceptLeftOut?: boolean;
}

interface Count {
  files: number;
  bytes: number;
}

/** What a switch did or would do. Paths, never content. */
export interface OneTreeReport {
  project_id: string;
  status: 'would_move' | 'moved' | 'refused';
  /** Every reason the switch refuses; only a dry run answers more than one. */
  refusals: Array<{ code: string; message: string; paths: string[]; count: number }>;
  config: Count;
  memory: Count;
  /** Files of `/Project` that are at their place already, or twice in `/Project` with one content. */
  same: number;
  left_out: Array<{ path: string; reason: LeftOutReason }>;
  collisions: string[];
  access: {
    rows: number;
    /** Shares on a folder with no file in it: the config volume has no empty folder, so they end. */
    empty_shares: string[];
    /** Rows copied to `/Memory`. */
    memory_rows: number;
  };
}

// ─── The plan ───────────────────────────────────────────────────────────────

export interface Loaded {
  path: string;
  sources: FolderFile[];
  bytes: Uint8Array<ArrayBuffer>;
  mode: 0o644 | 0o755;
}

interface Plan {
  project: ProjectRow;
  drive: DriveRow | null;
  cv: ConfigVolume;
  head: string;
  folder: FolderListing;
  moves: MovePlan<FolderFile>;
  /** The files the save adds. */
  add: Loaded[];
  /** Files already on the volume with the same bytes. */
  same: number;
  collisions: string[];
  world: AccessWorld;
  rows: RowChange[];
  emptyShares: string[];
  refusals: Array<OneTreeRefusedError | FilesReservedNameError>;
}

const sum = (files: ReadonlyArray<{ size: number }>): Count => ({ files: files.length, bytes: files.reduce((n, f) => n + f.size, 0) });
const refused = (...args: ConstructorParameters<typeof OneTreeRefusedError>) => new OneTreeRefusedError(...args);

/** The project, ready to switch: its config is on the volume, its access rows are stored, its `/Project` was made. Throws what no dry run gets past. */
async function readyProject(projectId: string): Promise<{ project: ProjectRow; cv: ConfigVolume; head: string }> {
  const project = await loadProjectRow(projectId);
  const cv = project ? await findConfigVolume(projectId) : null;
  const head = cv ? await reconcileConfigHead(cv) : null;
  if (!project || !cv || !head) throw refused('one_tree_not_ready', 'The config volume of this workspace holds no version yet. Import the config first. Nothing was changed.');
  if (!resolveFeatureFlag(project.metadata, 'path_access') || !generalAccessOn(project.metadata)) {
    throw refused('one_tree_not_ready', 'Drive-style access (path_access) has to be on, with its general access stored, before one tree. Nothing was changed.');
  }
  if (project.repoUrl && !projectFolderMade(project.metadata)) {
    throw refused(
      'one_tree_project_folder_missing',
      `The files of the repository that are not config were never copied to ${PROJECT_FOLDER_DIR}, so the switch would leave them behind. Run the project folder import first. Nothing was changed.`,
    );
  }
  return { project, cv, head };
}

/** Everything the switch would do, and every reason not to. Writes nothing; `apply` makes the agents' service accounts. */
async function plan(projectId: string, opts: OneTreeOptions, apply: boolean): Promise<Plan> {
  const { project, cv, head } = await readyProject(projectId);
  const refusals: Plan['refusals'] = [];
  const drive = await findProjectDrive(projectId);
  const taken = await memoryNames(drive);
  if (taken.length) refusals.push(memoryNameRefusal(taken));

  const folder = await listProjectFolder(drive);
  const size = sum([...folder.files.values()]);
  if (opts.limits && (size.files > opts.limits.files || size.bytes > opts.limits.bytes)) {
    const error = refused(
      'one_tree_use_script',
      `${PROJECT_FOLDER_DIR} holds ${size.files} files (${size.bytes} bytes), more than one request moves. Run apps/api/${CONFIG_IMPORT_SCRIPT} with --one-tree.`,
      { limits: opts.limits, script: `apps/api/${CONFIG_IMPORT_SCRIPT} --one-tree` },
    );
    // The rest of the plan reads every file: not in a request.
    throw error;
  }

  const held = new Map<string, { executable: boolean | null; size: number }>();
  for await (const page of configTreePages(cv, head)) for (const entry of page) held.set(entry.path, { executable: entry.mode === undefined ? null : (entry.mode & 0o111) !== 0, size: Number(entry.size ?? 0) });
  const unreadable = () => {
    throw refused('one_tree_not_ready', 'The config of this workspace cannot be read whole, so the switch cannot tell config from other files. Fix the config, then switch again. Nothing was changed.');
  };
  const isConfig = await servedConfigTest(project).catch(unreadable);
  const decided = await decideMoves({
    files: folder.files.values(),
    links: folder.links,
    held,
    read: (source) => readFolderFile(drive!, source),
    readHeld: async (path) => new Uint8Array(await readConfigFileBytes(cv, path, { at: head })),
    isConfig,
    loaded: (files) => loadedByAgents(project, head, files).catch(unreadable),
    acceptLeftOut: opts.acceptLeftOut === true,
  });
  const { moves, add, same, clashes } = decided;
  refusals.push(...decided.refusals);
  const full = await refuseNoRoom(project.accountId, drive, moves.memory.map(({ source }) => source.size));
  if (full) refusals.push(full);

  const world = await readAccessAt(project, drive, head, held.keys(), apply);
  const input = accessInput(world, add.map((f) => ({ path: f.path, from: f.sources.map((s) => s.drivePath) })), [...held.keys()]);
  const access = planAccess(input);
  const changes = accessChanges(input, access);
  const rows = rowChanges(world, access);
  if (changes.length || world.narrowed || rows.length > MAX_ROW_CHANGES) {
    const why = world.narrowed
      ? `${world.narrowed} member(s) may do less in ${PROJECT_FOLDER_DIR} than their role says, which shares cannot express.`
      : changes.length
        ? 'Files whose level is another file’s cannot keep who reaches them.'
        : `It would take ${rows.length} access rows, more than ${MAX_ROW_CHANGES}.`;
    refusals.push(refused('one_tree_access_changes', `The switch cannot keep everybody’s access as it is. ${why} Nothing was changed.`, { paths: [...new Set(changes.map((c) => c.path))].sort() }));
  }
  return { project, drive, cv, head, folder, moves, add, same, collisions: clashes, world, rows, emptyShares: [...new Set(access.empty.map((s) => s.path))].sort(), refusals };
}

/** What the plan decides from: `/Project` and the config version, wherever they are (a dry run of the whole switch reads both before any store holds them). */
export interface MoveInput {
  files: Iterable<FolderFile>;
  links: readonly string[];
  held: ReadonlyMap<string, { executable: boolean | null; size: number }>;
  read(source: FolderFile): Promise<Uint8Array<ArrayBuffer> | null>;
  readHeld(path: string): Promise<Uint8Array<ArrayBuffer>>;
  isConfig(path: string): boolean;
  /** The paths of `files` an agent's release would load ({@link loadedByAgents}). */
  loaded(files: Loaded[]): Promise<ReadonlySet<string>>;
  acceptLeftOut: boolean;
}

/** Where each file goes, and why the switch cannot take them. */
export async function decideMoves(input: MoveInput): Promise<{ moves: MovePlan<FolderFile>; add: Loaded[]; same: number; clashes: string[]; refusals: OneTreeRefusedError[] }> {
  const refusals: OneTreeRefusedError[] = [];
  const { held } = input;
  const moves = planMoves(input.files, input.links, new Set(held.keys()), { maxBytes: CONFIG_FILE_MAX_BYTES, isConfig: input.isConfig, exportable: isExportablePath });
  const { add: all, same, collisions } = await compare(moves, input);
  // A file an agent's release would load is config: a person saves it there, the switch does not.
  const loaded = await input.loaded(all);
  const add = all.filter((file) => !loaded.has(file.path));
  for (const file of all) if (loaded.has(file.path)) moves.leftOut.push(...file.sources.map((source) => ({ drivePath: source.drivePath, reason: 'config_path' as const })));
  const clashes = [...new Set([...collisions, ...moves.clashes])].sort();
  if (clashes.length) refusals.push(refused('one_tree_path_collision', 'Two different files claim one path of the repository. Rename or remove one of each, then switch again. Nothing was changed.', { paths: clashes }));
  if (moves.leftOut.length && !input.acceptLeftOut) {
    const reasons: Record<string, number> = {};
    for (const { reason } of moves.leftOut) reasons[reason] = (reasons[reason] ?? 0) + 1;
    refusals.push(refused('one_tree_files_left_out', `The config volume cannot hold ${moves.leftOut.length} file(s) of ${PROJECT_FOLDER_DIR}. Move or remove them, or accept that only the backup keeps them. Nothing was changed.`, { paths: moves.leftOut.map((f) => f.drivePath), reasons }));
  }
  const after = { files: held.size + add.length, bytes: [...held.values()].reduce((n, f) => n + f.size, 0) + add.reduce((n, f) => n + f.bytes.byteLength, 0) };
  if (after.files > CONFIG_EXPORT_TREE_MAX_FILES || after.bytes > CONFIG_EXPORT_MAX_BYTES) {
    refusals.push(refused('one_tree_too_large', `The whole tree would hold ${after.files} files (${after.bytes} bytes), more than one version may. Nothing was changed.`, { limits: { files: CONFIG_EXPORT_TREE_MAX_FILES, bytes: CONFIG_EXPORT_MAX_BYTES } }));
  }
  return { moves, add, same, clashes, refusals };
}

const storageFull = () => refused('one_tree_storage_full', `Files has no room for a copy of ${memoryFolder.from}. Free up space, then switch again. Nothing was changed.`);

/** Whether Files has no room for new files of `sizes`: `/Memory` is a copy beside `/Project/Memory`. */
export async function refuseNoRoom(accountId: string, drive: DriveRow | null, sizes: number[]): Promise<OneTreeRefusedError | null> {
  if (!sizes.length) return null;
  try {
    await assertDriveWriteFits(
      { accountId, platinumVolumeName: drive?.platinumVolumeName ?? '', platinumVolumeRegion: drive?.platinumVolumeRegion ?? null, platinumVolumeId: drive?.platinumVolumeId ?? null },
      { sizes, replaces: async () => 0 },
    );
    return null;
  } catch (err) {
    if (err instanceof DriveStorageError && err.code === 'storage_limit_exceeded') return storageFull();
    throw err;
  }
}

/** The names a person could take for `/Memory`, on the volume or in a share. */
export async function memoryNames(drive: DriveRow | null): Promise<string[]> {
  if (!drive) return [];
  // With a signal the listing is read now: a kept one could miss a folder made a moment ago.
  const now = AbortSignal.timeout(60_000);
  const [entries, grants, lists] = await Promise.all([readDriveVolume(drive, (volume) => listVolumeFiles(volume, '/', false, now), () => []), listFolderGrants(drive, { people: true }), listFolderListRows(drive)]);
  return [...new Set([...entries, ...grants, ...lists].flatMap(({ path }) => memoryFolderName(path) ?? []))].sort();
}

export const memoryNameRefusal = (folders: string[]) =>
  new FilesReservedNameError(
    folders,
    `Files holds ${folders.join(', ')} at its top level. With one tree, ${memoryFolder.to} is the workspace's memory, and names that look like it are taken. Rename or move those folders first, then switch again. Nothing was changed.`,
  );

/** Read every file that goes to the volume, and compare the ones that claim one path. */
async function compare(moves: MovePlan<FolderFile>, { read, readHeld, held: onVolume }: MoveInput): Promise<{ add: Loaded[]; same: number; collisions: string[] }> {
  const add: Loaded[] = [];
  const collisions: string[] = [];
  let same = 0;
  await mapWithConcurrency(moves.config, READ_CONCURRENCY, async ({ path, sources, held }) => {
    const copies = await Promise.all(sources.map(async (source) => ({ bytes: await read(source), executable: source.executable })));
    // Gone since the listing: the next listing says so, and the round starts again.
    if (copies.some((copy) => !copy.bytes)) return;
    if (held) copies.push({ bytes: await readHeld(path), executable: onVolume.get(path)?.executable ?? null });
    const [one] = copies as Array<{ bytes: Uint8Array<ArrayBuffer>; executable: boolean | null }>;
    const equal = copies.every((copy) => Buffer.compare(copy.bytes!, one!.bytes) === 0 && (copy.executable === null || one!.executable === null || copy.executable === one!.executable));
    if (!equal) collisions.push(path);
    else if (held) same += sources.length;
    else {
      same += sources.length - 1;
      add.push({ path, sources, bytes: one!.bytes, mode: modeOf(one!.executable) });
    }
  });
  const byPath = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : 1);
  return { add: add.sort(byPath), same, collisions };
}

function reportOf(p: Plan, status: OneTreeReport['status']): OneTreeReport {
  return {
    project_id: p.project.projectId,
    status,
    refusals: p.refusals.map((r) => {
      const paths = r instanceof FilesReservedNameError ? r.folders : (r.detail.paths ?? []);
      return { code: r.code, message: r.message, paths, count: r instanceof FilesReservedNameError ? paths.length : (r.detail.count ?? 0) };
    }),
    config: { files: p.add.length, bytes: p.add.reduce((n, f) => n + f.bytes.byteLength, 0) },
    memory: sum(p.moves.memory.map((f) => f.source)),
    same: p.same,
    left_out: p.moves.leftOut.map((f) => ({ path: f.drivePath, reason: f.reason })),
    collisions: p.collisions,
    access: { rows: p.rows.length, empty_shares: p.emptyShares, memory_rows: p.world.memory.length },
  };
}

/** What the switch would do: every file, collision and refusal, and nothing written. */
export async function dryRunOneTree(projectId: string, opts: OneTreeOptions = {}): Promise<OneTreeReport> {
  const p = await plan(projectId, opts, false);
  return reportOf(p, p.refusals.length ? 'refused' : 'would_move');
}

// ─── The switch ─────────────────────────────────────────────────────────────

export interface OneTreeSwitch<T> {
  written: T;
  report: OneTreeReport;
  /** Bring over what changed in `/Project` since it was read. Never throws. */
  settle(): Promise<void>;
  /** The same once no box mounts `/Project` any more, and the switch is done. Call it always: until then it counts as running. Never throws. */
  finish(): Promise<void>;
}

/** Another writer came first: read everything again. */
class MovedError extends Error {}

/** Switch `projectId`; `write` stores the flag and runs inside the last transaction. */
export async function switchToOneTree<T>(projectId: string, write: () => Promise<T>, opts: OneTreeOptions = {}): Promise<OneTreeSwitch<T>> {
  let lease = await holdRepoSync(projectId);
  try {
    // A switch that stopped: before its flag its files go, after it this one has nothing to do.
    const stopped = await takeOverSwitch(projectId);
    if (stopped && (await recoverSwitch(stopped)) === 'finished') throw alreadyOn();
    for (let round = 1; ; round++) {
      try {
        // Turned on since the last round.
        lease ??= await holdRepoSync(projectId);
        return await switchOnce(projectId, write, opts, lease);
      } catch (err) {
        if (!(err instanceof MovedError)) throw err;
        if (round === ROUNDS) throw refused('one_tree_files_moving', `The files of this workspace kept changing during ${ROUNDS} tries. Try again when it is quieter. Nothing was changed.`);
      }
    }
  } finally {
    // The next sync pass runs at once and compares both sides again.
    if (lease) await writeSyncLink(lease, { pending: true, retryInMs: null }, { done: true });
  }
}

const alreadyOn = () => refused('one_tree_already_on', 'This workspace has one tree already.');

/** Undo `s`; false when its flag is stored. When that fails the job goes on from it, and this throws. */
async function undoOrLeave(s: Switch, cause: unknown): Promise<boolean> {
  try {
    return await undoSwitch(s, { unsure: MAY_HAVE_LANDED.has(String((cause as { code?: unknown } | null | undefined)?.code)) });
  } catch (err) {
    await gaveUp(s, err);
    throw err;
  }
}

async function switchOnce<T>(projectId: string, write: () => Promise<T>, opts: OneTreeOptions, lease: SyncLink | null): Promise<OneTreeSwitch<T>> {
  const p = await plan(projectId, opts, true);
  if (p.refusals.length) throw p.refusals[0]!;
  const drive = p.drive ?? (await ensureProjectDrive(p.project.accountId, projectId));
  // On record before the first write to storage: whatever happens from here, somebody finishes or undoes it.
  const s = await beginSwitch(projectId, p.head);
  const stop = keepSwitch(s);
  const alive = async () => {
    await renewSwitch(s);
    if (lease) await renewSyncLease(lease);
  };
  // What the transaction wrote: it counts once the row says the transaction was stored, whatever became of its reply.
  let stored: { value: T } | null = null;
  const switched = (value: T): OneTreeSwitch<T> => {
    logger.info(`[one-tree] project ${projectId}: ${p.add.length} file(s) moved to the config volume, ${p.moves.memory.length} to ${memoryFolder.to}, ${p.same} there already, ${p.moves.leftOut.length} left out; ${p.rows.length} access row(s) changed`);
    return { written: value, report: reportOf(p, 'moved'), ...settlers(s, stop) };
  };
  try {
    await refuseSwitchedMeanwhile(projectId, drive);
    const memory = await hashMemory(drive, p);
    s.files = { ...s.files, seen: stampsOf(p.folder), added: Object.fromEntries(p.add.map((f) => [f.path, blobOid(f.bytes)])), memory };
    await renewSwitch(s, s.files);
    await copyMemory(drive, p, memory, alive);
    const written = await land(s, p, drive, async () => (stored = { value: await write() }).value, lease, alive);
    s.phase = 'settling';
    return switched(written);
  } catch (err) {
    let undone = true;
    try {
      // Another process has it: that one goes on from it.
      if (!(err instanceof SwitchLostError)) undone = await undoOrLeave(s, err);
    } catch (undoErr) {
      stop();
      throw err instanceof MovedError ? undoErr : err;
    }
    if (!undone && stored) {
      logger.warn(`[one-tree] project ${projectId}: the switch is stored, and its reply was lost; it goes on`, { error: err instanceof Error ? err.name : typeof err });
      return switched((stored as { value: T }).value);
    }
    stop();
    throw err;
  }
}

/** Another switch, or a person who made `/Memory`, can have come between the plan and the record of this switch. From the record on, no other switch can. */
async function refuseSwitchedMeanwhile(projectId: string, drive: DriveRow): Promise<void> {
  const project = await loadProjectRow(projectId);
  if (!project || resolveFeatureFlag(project.metadata, ONE_TREE)) throw alreadyOn();
  if ((await memoryNames(drive)).length) throw new MovedError();
}

/** Store the version, the access rows and the flag at one moment. */
async function land<T>(s: Switch, p: Plan, drive: DriveRow, write: () => Promise<T>, lease: SyncLink | null, alive: () => Promise<void>): Promise<T> {
  const { project, cv } = p;
  const { projectId } = project;
  const files: ConfigFileBytes[] = p.add.map(({ path, bytes, mode }) => ({ path, bytes, mode }));
  await alive();
  // A config save between the plan and this: storage refuses the base at the upload plan already, as at the commit.
  const staged = files.length
    ? await stageConfigVersionBytes(cv, { files, base: p.head, author: MOVE_AUTHOR, message: MOVE_MESSAGE }).catch((err: unknown) => {
        throw err instanceof DriveHeadMovedError ? new MovedError() : err;
      })
    : null;
  try {
    if (!sameListing(p.folder, await listProjectFolder(drive))) throw new MovedError();
    await alive();
    return await withDbTransaction(async () => {
      // Not `for update`: a config save that records its paths takes a key lock on the row, and must not wait for this.
      const [row] = await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, projectId)).for('no key update');
      // The flags the plan was made for, and no other switch in between.
      if (!row || resolveFeatureFlag(row.metadata, ONE_TREE) || !resolveFeatureFlag(row.metadata, 'path_access')) throw new MovedError();
      // GitHub sync turned on since: this switch does not hold it.
      if (!lease && (await findSyncLink(projectId))?.enabled) throw new MovedError();
      // Holds the record of the switch until the commit: nobody takes it over meanwhile.
      await settlingSwitch(s);
      await withConfigGrantLock(projectId, async () => {
        if (rowsKey(await readRows(projectId, p.drive)) !== rowsKey(p.world)) throw new MovedError();
        await writeAccess(project, p.world, p.rows);
      });
      await copyMemoryAccess(drive, p.world);
      if (staged) {
        const saved = await staged.commit();
        if (saved.status !== 'applied') throw new MovedError();
        await recordVersionPaths(projectId, saved.version.id, files.map((f) => f.path), MOVE_AUTHOR, MOVE_MESSAGE, new Date(saved.version.created_at));
      } else if ((await reconcileConfigHead(cv)) !== p.head) throw new MovedError();
      if (lease) await moveFolderRecordsToConfig(lease.linkId, p.moves.leftOut.flatMap((f) => repositoryPath(f.drivePath) ?? []));
      return write();
    });
  } catch (err) {
    // An upload that landed has nothing to give back; one whose answer was lost cannot land after this.
    await staged?.cancel();
    throw err;
  }
}

function settlers(s: Switch, stop: () => void): Pick<OneTreeSwitch<unknown>, 'settle' | 'finish'> {
  const project = `project ${s.projectId}`;
  return {
    settle: () => settleLateEdits(s).catch((err: unknown) => logger.warn(`[one-tree] ${project}: reading the late edits failed; they are read again once the boxes let go`, { error: err instanceof Error ? err.name : typeof err })),
    finish: async () => {
      try {
        await settleLateEdits(s);
        await endSwitch(s);
      } catch (err) {
        if (!(err instanceof SwitchLostError)) await gaveUp(s, err);
      } finally {
        stop();
      }
    },
  };
}

/** The stored rows, as one string. */
const rowsKey = (world: StoredAccess) =>
  [world.rows, world.shares, world.memory].map((rows) => rows.map((r) => `${r.audience} ${r.path} ${r.level}`).sort().join('\n')).join('\n\n');

const stampsOf = (listing: FolderListing): Record<string, string> => Object.fromEntries([...listing.files].map(([path, file]) => [path, file.stamp]));

const sameListing = (a: FolderListing, b: FolderListing) => a.files.size === b.files.size && a.links.length === b.links.length && [...a.files].every(([path, file]) => b.files.get(path)?.stamp === file.stamp);

/** Hold GitHub sync until the switch is done; null when it is off. */
async function holdRepoSync(projectId: string): Promise<SyncLink | null> {
  for (let second = 0; second < SYNC_WAIT_S; second++) {
    const link = await findSyncLink(projectId);
    if (!link?.enabled) return null;
    const claimed = await claimSyncLink(link.linkId);
    if (claimed) return claimed;
    await Bun.sleep(1_000);
  }
  throw refused('one_tree_sync_busy', 'GitHub sync is working on this workspace. Try again in a few minutes. Nothing was changed.');
}

// ─── Memory ─────────────────────────────────────────────────────────────────

/** The blob id of each file of `/Project/Memory`, by its path in `/Memory`: what the copy will write. */
async function hashMemory(drive: DriveRow, p: Plan): Promise<Record<string, string>> {
  const oids: Record<string, string> = { [`${memoryFolder.to}/${FOLDER_MARKER}`]: blobOid(NO_BYTES()) };
  await mapWithConcurrency(p.moves.memory, READ_CONCURRENCY, async ({ path, source }) => {
    const bytes = await readFolderFile(drive, source);
    if (!bytes) throw new MovedError();
    oids[path] = blobOid(bytes);
  });
  return oids;
}

const NO_BYTES = () => new Uint8Array(new ArrayBuffer(0));

/** Copy `/Project/Memory` to `/Memory`, which holds nothing yet: only the content `oids` names. */
async function copyMemory(drive: DriveRow, p: Plan, oids: Readonly<Record<string, string>>, alive: () => Promise<void>): Promise<void> {
  // Changed since it was recorded: not written, and the round starts again.
  const planned = async (path: string, source: FolderFile) => {
    const bytes = await readFolderFile(drive, source);
    return bytes && blobOid(bytes) === oids[path] ? bytes : null;
  };
  const empty = [...p.folder.folders].filter((folder) => folder.startsWith(`${memoryFolder.from}/`) && ![...p.folder.files.keys()].some((file) => file.startsWith(`${folder}/`)));
  // Storage keeps an empty folder by a marker file, and `/Memory` itself is there with no memory yet.
  const markers = [memoryFolder.to, ...empty.map((folder) => `${memoryFolder.to}${folder.slice(memoryFolder.from.length)}`)].map((folder) => `${folder}/${FOLDER_MARKER}`);
  const copied = await writeFolderFiles(
    drive,
    [
      ...markers.map((drivePath) => ({ drivePath, mode: 0o644, replaces: null, bytes: async () => NO_BYTES() })),
      ...p.moves.memory.map(({ path, source }) => ({ drivePath: path, mode: modeOf(source.executable), replaces: null, bytes: () => planned(path, source) })),
    ],
    alive,
    Infinity,
  );
  const failed = p.moves.memory.map(({ path }) => copied.get(path)?.result).filter((result) => result !== 'done');
  if (failed.includes('full')) throw storageFull();
  if (failed.length) throw new MovedError();
  noteDriveWrite(drive.driveId);
  forgetDriveUsage(drive.platinumVolumeName);
}

/** Whoever reached `/Project/Memory` through a share reaches `/Memory` the same way. */
async function copyMemoryAccess(drive: DriveRow, world: AccessWorld): Promise<void> {
  const rank = { list: 0, read: 1, write: 2, manage: 3 };
  const best = new Map<string, AccessWorld['memory'][number]>();
  for (const row of world.memory) {
    const key = `${row.audience} ${row.path} ${row.level === 'list'}`;
    const now = best.get(key);
    if (!now || rank[row.level] > rank[now.level]) best.set(key, row);
  }
  for (const { audience, path, level, source } of best.values()) {
    if (level === 'list') {
      await setFolderListRow(drive, path, { grantedBy: null, source: 'manual' });
      continue;
    }
    const [type, id] = audience.split(':') as ['user' | 'group' | 'agent', string];
    await setFolderGrant({ drive, path, principal: { type, id }, level, grantedBy: null, source: source === 'system' ? 'system' : 'manual' });
  }
}
