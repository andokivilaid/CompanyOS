/**
 * The last step of a switch to one tree: what somebody wrote or deleted in
 * `/Project` after the switch read it goes to the new place. A box lets go of
 * `/Project` only after the flag is on, so this runs once right behind the
 * flag and once more when the boxes let go; after a stop, the job runs it.
 *
 * Where both places changed, the new place wins and the backup keeps the
 * other copy. A file deleted in `/Project` is deleted at the new place only
 * while that is still the copy the switch made.
 *
 * Each write is planned in the row of the switch by its content
 * (`files.writing`), so a run that stopped half way does not take its own
 * write for somebody else's. A file that is new to it is on record before
 * its copy is, so its deletion is seen too.
 */
import { memoryFolder, MOVE_AUTHOR, MOVE_MESSAGE } from './names';
import { type DriveRow, findProjectDrive } from '../../drives/service';
import { PROJECT_FOLDER_DIR } from '../../drives/project-folder';
import { withConfigGrantLock } from '../../iam/path-access';
import { logger } from '../../lib/logger';
import { isExportablePath } from '../config-git-export/writer';
import { CONFIG_FILE_MAX_BYTES, type ConfigFileBytes, type ConfigVolume, configTreePages, findConfigVolume, readConfigFileBytes, reconcileConfigHead, saveConfigVersionBytes } from '../config-volume';
import { recordVersionPaths } from '../config-volume/paths';
import { loadProjectRow } from '../lib/project-access';
import type { ProjectRow } from '../lib/serializers';
import { type FolderFile, type FolderListing, type FolderWrite, listProjectFolder, readFolderFile, removeFolderFiles, stillThere, writeFolderFiles } from '../repo-sync/folder-side';
import { blobOid } from '../repo-sync/plan';
import { accessChanges, planAccess } from './access';
import { loadedByAgents, servedConfigTest } from './config-rule';
import { accessInput, readAccessAt, rowChanges, writeAccess } from './audiences';
import { renewSwitch, type Switch } from './intent';
import { destinationOf, planMoves } from './paths';

const TRIES = 3;

/** Whether `oid` at `place` is what the switch put there: the last content it knows it wrote, or the one it was writing when it stopped. */
const isOurs = (s: Switch, known: Readonly<Record<string, string>>, place: string, oid: string | null) => oid !== null && (oid === known[place] || oid === s.files.writing[place]);

/** Plan `next` (place to blob id) in the row, before any of it is written. `now`: what each place holds, which this run saw to be the switch's. */
async function planWrites(s: Switch, known: Record<string, string>, next: ReadonlyArray<{ place: string; oid: string; now: string | null }>): Promise<void> {
  if (!next.length) return;
  for (const { place, oid, now } of next) {
    if (now) known[place] = now;
    s.files.writing[place] = oid;
  }
  await renewSwitch(s, s.files);
}

export const modeOf = (executable: boolean | null): 0o644 | 0o755 => (executable ? 0o755 : 0o644);

/** Every path version `at` of the config volume holds. */
async function pathsAt(cv: ConfigVolume, at: string): Promise<Set<string>> {
  const paths = new Set<string>();
  for await (const page of configTreePages(cv, at)) for (const entry of page) paths.add(entry.path);
  return paths;
}

/** Bring over what changed in `/Project` since `s.files` was recorded, and record it. Throws after {@link TRIES} failures. */
export async function settleLateEdits(s: Switch): Promise<void> {
  const [project, drive, cv] = await Promise.all([loadProjectRow(s.projectId), findProjectDrive(s.projectId), findConfigVolume(s.projectId)]);
  // Archived or gone since: nobody reads the new place.
  if (!project || !drive || !cv) return;
  for (let attempt = 1; ; attempt++) {
    try {
      return await settleOnce(s, project, drive, cv);
    } catch (err) {
      if (attempt === TRIES) throw err;
    }
  }
}

async function settleOnce(s: Switch, project: ProjectRow, drive: DriveRow, cv: ConfigVolume): Promise<void> {
  await renewSwitch(s);
  const { seen } = s.files;
  const now = await listProjectFolder(drive);
  const late = [...now.files.values()].filter((file) => seen[file.drivePath] !== file.stamp);
  // Asked again one by one: a listing that misses a file deletes nothing.
  const gone: string[] = [];
  for (const path of Object.keys(seen)) if (!now.files.has(path) && !(await stillThere(drive, path))) gone.push(path);
  if (!late.length && !gone.length) return;

  const kept: string[] = [];
  // On record with the first write below; no file has this stamp, so each one is read again after a stop.
  for (const file of late) seen[file.drivePath] ??= '';
  const memory = await settleMemory(s, drive, now, late, gone, kept);
  const config = await settleConfig(s, project, drive, cv, now, late, gone, kept);
  for (const path of gone) delete seen[path];
  for (const file of late) seen[file.drivePath] = file.stamp;
  await renewSwitch(s, s.files);
  logger.info(`[one-tree] project ${s.projectId}: ${memory.written + config.written} late edit(s) and ${memory.removed + config.removed} late delete(s) of ${PROJECT_FOLDER_DIR} brought over; ${kept.length} stay in the backup only`);
}

/** The new places of `gone` that no file of `/Project` claims any more. */
function emptied(store: 'files' | 'config', now: FolderListing, gone: readonly string[]): string[] {
  const placeOf = (path: string) => {
    const to = destinationOf(path);
    return to?.store === store ? to.path : null;
  };
  const claimed = new Set([...now.files.keys()].map(placeOf));
  return [...new Set(gone.flatMap((path) => placeOf(path) ?? []))].filter((path) => !claimed.has(path));
}

async function settleMemory(s: Switch, drive: DriveRow, now: FolderListing, late: readonly FolderFile[], gone: readonly string[], kept: string[]): Promise<{ written: number; removed: number }> {
  const known = s.files.memory;
  const moves = late.flatMap((source) => {
    const to = destinationOf(source.drivePath);
    return to?.store === 'files' ? [{ path: to.path, source }] : [];
  });
  const deletes = emptied('files', now, gone);
  if (!moves.length && !deletes.length) return { written: 0, removed: 0 };
  const there = (await listProjectFolder(drive, memoryFolder.to)).files;
  const oidOf = async (file: FolderFile | undefined) => {
    const bytes = file ? await readFolderFile(drive, file) : null;
    return bytes ? blobOid(bytes) : null;
  };
  const writes: Array<{ path: string; source: FolderFile; bytes: Uint8Array<ArrayBuffer>; oid: string; now: string | null }> = [];
  for (const { path, source } of moves) {
    const [now, bytes] = [await oidOf(there.get(path)), await readFolderFile(drive, source)];
    if (!bytes) continue;
    const oid = blobOid(bytes);
    if (now && !isOurs(s, known, path, now)) {
      if (now !== oid) kept.push(source.drivePath);
    } else if (now === oid) known[path] = oid;
    else writes.push({ path, source, bytes, oid, now });
  }
  await planWrites(s, known, writes.map(({ path, oid, now }) => ({ place: path, oid, now })));
  const alive = () => renewSwitch(s);
  const copied = await writeFolderFiles(
    drive,
    writes.map(({ path, source, bytes }) => ({ drivePath: path, mode: modeOf(source.executable), replaces: there.get(path) ?? null, bytes: async () => bytes })),
    alive,
    Infinity,
  );
  refuseBusy([...copied.values()].map((r) => r.result));
  for (const { path, source, oid } of writes) {
    if (copied.get(path)?.result === 'done') known[path] = oid;
    else kept.push(source.drivePath);
    delete s.files.writing[path];
  }
  const ours: FolderFile[] = [];
  for (const path of deletes) if (there.has(path) && isOurs(s, known, path, await oidOf(there.get(path)))) ours.push(there.get(path)!);
  const removed = await removeFolderFiles(drive, ours, alive);
  refuseBusy([...removed.values()]);
  for (const path of removed.keys()) delete known[path];
  const done = (results: Iterable<string>) => [...results].filter((result) => result === 'done').length;
  return { written: done([...copied.values()].map((r) => r.result)), removed: done(removed.values()) };
}

/** Storage, or a move of the same files, turned a write away for now: the whole step runs again. */
function refuseBusy(results: readonly FolderWrite[]): void {
  if (results.includes('busy')) throw new Error(`${memoryFolder.to} is busy`);
}

async function settleConfig(s: Switch, project: ProjectRow, drive: DriveRow, cv: ConfigVolume, now: FolderListing, late: readonly FolderFile[], gone: readonly string[], kept: string[]): Promise<{ written: number; removed: number }> {
  const oids = s.files.added;
  const head = (await reconcileConfigHead(cv))!;
  const held = await pathsAt(cv, head);
  const oidAt = async (path: string) => blobOid(await readConfigFileBytes(cv, path, { at: head }));
  // The rules of the config that is served now, with every path its manifest names. A late file at one is no
  // workspace file: a config change is saved by somebody who may make it. Unreadable: the settle runs again.
  const isConfig = await servedConfigTest((await loadProjectRow(s.projectId)) ?? project);
  const moves = planMoves(late, [], held, { maxBytes: CONFIG_FILE_MAX_BYTES, isConfig, exportable: isExportablePath });
  kept.push(...moves.leftOut.map((f) => f.drivePath));

  const files: Array<ConfigFileBytes & { bytes: Uint8Array<ArrayBuffer> }> = [];
  const added: Array<{ path: string; from: string[] }> = [];
  const next: Array<{ place: string; oid: string; now: string | null }> = [];
  for (const { path, sources, held: there } of moves.config) {
    // A file the switch moved may be one the manifest names by now.
    if (isConfig(path)) {
      kept.push(...sources.map((f) => f.drivePath));
      continue;
    }
    const source = sources[0]!;
    const bytes = await readFolderFile(drive, source);
    if (!bytes) continue;
    const oid = blobOid(bytes);
    const current = there ? await oidAt(path) : null;
    // Changed at both places, or two files for one path: the backup keeps them.
    if (sources.length > 1 || (there && !isOurs(s, oids, path, current))) {
      if (current !== oid) kept.push(...sources.map((f) => f.drivePath));
      continue;
    }
    if (!there) added.push({ path, from: [source.drivePath] });
    files.push({ path, bytes, mode: modeOf(source.executable) });
    next.push({ place: path, oid, now: current });
  }
  // What the release builder would load of them stays in the backup, for a person to save.
  const loaded = await loadedByAgents(project, head, files);
  const drop = <T>(list: T[], pathOf: (item: T) => string) => list.splice(0, list.length, ...list.filter((item) => !loaded.has(pathOf(item))));
  if (loaded.size) {
    kept.push(...moves.config.filter((move) => loaded.has(move.path)).flatMap((move) => move.sources.map((f) => f.drivePath)));
    drop(files, (file) => file.path);
    drop(added, (file) => file.path);
    drop(next, (file) => file.place);
  }
  const removes: string[] = [];
  // Only what the switch put there: a file the volume held before was never `/Project`'s.
  for (const path of emptied('config', now, gone)) if (held.has(path) && !isConfig(path) && isOurs(s, oids, path, await oidAt(path))) removes.push(path);
  if (!files.length && !removes.length) return { written: 0, removed: 0 };

  await planWrites(s, oids, next);
  if (added.length) await keepAccess(s, project, drive, cv, head, added, held);
  const saved = await saveConfigVersionBytes(cv, { files, removes, base: head, author: MOVE_AUTHOR, message: MOVE_MESSAGE });
  if (saved.status !== 'applied') throw new Error('the config volume moved');
  await recordVersionPaths(s.projectId, saved.version.id, [...files.map((f) => f.path), ...removes], MOVE_AUTHOR, MOVE_MESSAGE, new Date(saved.version.created_at));
  for (const { place, oid } of next) {
    oids[place] = oid;
    delete s.files.writing[place];
  }
  for (const path of removes) delete oids[path];
  return { written: files.length, removed: removes.length };
}

/** A new file keeps who reached it, as the files of the switch did. */
async function keepAccess(s: Switch, project: ProjectRow, drive: DriveRow, cv: ConfigVolume, head: string, added: ReadonlyArray<{ path: string; from: string[] }>, held: ReadonlySet<string>): Promise<void> {
  const world = await readAccessAt(project, drive, head, await pathsAt(cv, s.base), true);
  const input = accessInput(world, added, [...held]);
  const access = planAccess(input);
  if (accessChanges(input, access).length) throw new Error('the access of a new file cannot be kept');
  await withConfigGrantLock(project.projectId, () => writeAccess(project, world, rowChanges(world, access)));
}
