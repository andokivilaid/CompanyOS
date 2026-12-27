/**
 * Take back a switch to one tree that did not store its flag: the files it
 * put on the config volume, and its copies in `/Memory`. Never what anybody
 * else wrote: a file that is not as the switch planned it stays, on the
 * volume and in `/Memory`. Every step is planned in the row of the switch
 * first, so a run goes on from wherever another one stopped.
 */
import { memoryFolder, MOVE_AUTHOR, MOVE_NOT_KEPT_MESSAGE, MOVE_UNDONE_MESSAGE } from './names';
import { FOLDER_MARKER } from '../../drives/folders';
import { findProjectDrive, driveVolume, type DriveRow } from '../../drives/service';
import { listVolumeCommits, removeVolumeFile } from '../../drives/volumes';
import { mapWithConcurrency } from '../../shared/map-with-concurrency';
import { type ConfigVolume, configFileChanges, findConfigVolume, reconcileConfigHead, saveConfigVersionBytes } from '../config-volume';
import { recordVersionPaths } from '../config-volume/paths';
import { type FolderFile, listProjectFolder, readFolderFile, removeFolderFiles } from '../repo-sync/folder-side';
import { blobOid } from '../repo-sync/plan';
import { endSwitch, releaseSwitch, renewSwitch, type Switch, undoingSwitch } from './intent';

/** Saves of other people that may land in between before the undo waits for its next run. */
const TRIES = 5;
const WALK_PAGE = 100;
const READ_CONCURRENCY = 16;

/**
 * Undo `s` and take it off the record. False when its flag is stored: nothing
 * is undone, and `s` is `settling`, to be finished. Throws when it could not
 * finish; the record stays. `unsure`: storage never said whether the version
 * landed. When it is not there now, the record stays too, and the job looks
 * once more.
 */
export async function undoSwitch(s: Switch, opts: { unsure?: boolean } = {}): Promise<boolean> {
  if (!(await undoingSwitch(s))) return false;
  const cv = await findConfigVolume(s.projectId);
  const landed = cv ? await takeBackVersion(s, cv) : false;
  const drive = await findProjectDrive(s.projectId);
  if (drive) await takeBackMemory(s, drive);
  await (opts.unsure && !landed ? releaseSwitch(s) : endSwitch(s));
  return true;
}

/**
 * Remove the files the switch added, in a new version on the head: only the
 * ones that are still as the switch wrote them. The save names its base, so
 * another writer's save in between is read first, never lost. Both versions
 * are recorded as the switch's, which is what keeps them out of the git
 * export: the record of the first comes before the second is made, and the
 * second is planned in the row until it is recorded. Answers whether the
 * version had landed.
 */
async function takeBackVersion(s: Switch, cv: ConfigVolume): Promise<boolean> {
  const added = Object.keys(s.files.added);
  const record = (version: Version, paths: string[], message: string) => recordVersionPaths(s.projectId, version.id, paths, MOVE_AUTHOR, message, new Date(version.created_at), { replaceAttribution: true });
  for (let attempt = 1; attempt <= TRIES; attempt++) {
    await renewSwitch(s);
    const head = await reconcileConfigHead(cv);
    if (!head || head === s.base) return false;
    const version = await versionAfter(cv, s.base, added, 'added');
    if (!version) return false;
    await record(version, added, MOVE_NOT_KEPT_MESSAGE);
    const planned = s.files.undo;
    const done = planned ? await versionAfter(cv, planned.base, planned.removes, 'removed') : null;
    if (planned && done) {
      await record(done, planned.removes, MOVE_UNDONE_MESSAGE);
      return true;
    }
    const since = new Set<string>();
    if (version.id !== head) for await (const { path } of configFileChanges(cv, version.id, head)) since.add(path);
    const removes = added.filter((path) => !since.has(path));
    if (!removes.length) return true;
    s.files.undo = { base: head, removes };
    await renewSwitch(s, s.files);
    const saved = await saveConfigVersionBytes(cv, { files: [], removes, base: head, author: MOVE_AUTHOR, message: MOVE_UNDONE_MESSAGE });
    if (saved.status !== 'applied') continue;
    await record(saved.version, removes, MOVE_UNDONE_MESSAGE);
    return true;
  }
  throw new Error('the config volume kept moving');
}

type Version = { id: string; created_at: string };

/**
 * The version the switch planned on `base`: the one right after it, when it
 * adds, or removes, exactly `paths`. Null: it never landed. Storage may not
 * keep a version's author and message, so they do not decide.
 */
async function versionAfter(cv: ConfigVolume, base: string, paths: readonly string[], what: 'added' | 'removed'): Promise<Version | null> {
  if (!paths.length) return null;
  const planned = new Set(paths);
  let before: string | undefined;
  for (;;) {
    const page = await listVolumeCommits(cv.volume, WALK_PAGE, before ? { before } : {});
    const next = page.find((commit) => commit.parent_id === base);
    if (next) {
      let same = 0;
      for await (const { path, from, to } of configFileChanges(cv, base, next.id)) {
        if ((what === 'added' ? from : to) || !planned.has(path)) return null;
        same++;
      }
      return same === planned.size ? next : null;
    }
    if (page.length < WALK_PAGE) return null;
    before = page.at(-1)!.id;
  }
}

/** Remove the copies in `/Memory` that are as the switch planned them, and the folders that leaves empty. */
async function takeBackMemory(s: Switch, drive: DriveRow): Promise<void> {
  const planned = s.files.memory;
  if (!Object.keys(planned).length) return;
  const there = await listProjectFolder(drive, memoryFolder.to);
  if (!there.token) return;
  const copies: FolderFile[] = [];
  await mapWithConcurrency([...there.files.values()].filter((file) => planned[file.drivePath]), READ_CONCURRENCY, async (file) => {
    const bytes = await readFolderFile(drive, file);
    if (bytes && blobOid(bytes) === planned[file.drivePath]) copies.push(file);
  });
  const removed = await removeFolderFiles(drive, copies, () => renewSwitch(s));
  const stuck = [...removed.values()].filter((result) => result === 'busy' || result === 'blocked' || result === 'refused').length;
  if (stuck) throw new Error(`${stuck} file(s) of ${memoryFolder.to} could not be removed`);

  // A folder goes only while it is empty: storage says so, not a listing.
  const folders = new Set(Object.keys(planned).flatMap((path) => foldersOf(path)));
  const held = [...(await listProjectFolder(drive, memoryFolder.to)).files.keys()];
  for (const folder of [...folders].sort((a, b) => b.length - a.length)) {
    if (held.some((path) => path.startsWith(`${folder}/`))) continue;
    for (const path of [`${folder}/${FOLDER_MARKER}`, folder]) await removeVolumeFile(driveVolume(drive), path, false).catch(unlessKept);
  }
}

/** The folders above `path`, up to `/Memory`. */
function foldersOf(path: string): string[] {
  const out: string[] = [];
  for (let at = path.lastIndexOf('/'); at >= memoryFolder.to.length; at = path.lastIndexOf('/', at - 1)) out.push(path.slice(0, at));
  return out;
}

/** Gone already, or somebody put a file in it. */
function unlessKept(err: unknown): void {
  const status = (err as { status?: unknown }).status;
  if (status !== 404 && status !== 409) throw err;
}
