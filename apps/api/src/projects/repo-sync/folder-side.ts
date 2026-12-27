/**
 * The `/Project` half of GitHub sync (with one tree, `/Memory`): its listing,
 * and writes that never replace a file somebody changed after the sync read
 * it. The switch to one tree copies memory with the same reads and writes.
 *
 * `/Project` lives on the workspace's Drive. On a shared volume there are no
 * commits: a listing is live, and each file has a version. On a block volume
 * the listing is read at one commit.
 */
import { FOLDER_MARKER, pathWithinFolder } from '../../drives/folders';
import { bareVersion } from '../../drives/same-bytes-write';
import { PROJECT_FOLDER_DIR, workspaceFolderOf } from '../../drives/project-folder';
import { DrivePathBusyError, withDrivePathLease } from '../../drives/path-leases';
import { type DriveRow, driveVolume, enforceProjectMounts, listFolderGrants, listFolderListRows, openVolumeFor, removeFolderGrant } from '../../drives/service';
import {
  DriveStorageError,
  driveVolumeHead,
  knownVolumeType,
  listVolumeFilesPage,
  readVolumeFile,
  removeVolumeFile,
  statVolumeFile,
  writeVolumeFile,
  type VolumeEntry,
} from '../../drives/volumes';
import { mapWithConcurrency } from '../../shared/map-with-concurrency';
import { logger } from '../../lib/logger';
import { whileIndexPending } from '../config-volume';
import { RepoSyncError } from './errors';

/** Files one `/Project` may hold to be synced. */
export const FOLDER_MAX_FILES = 50_000;

export interface FolderFile {
  drivePath: string;
  size: number;
  mtime: number;
  /** Changes whenever the file does, its executable bit included: what the next pass compares. */
  stamp: string;
  /** Null when storage does not say. */
  executable: boolean | null;
  /** The version a conditional write names; null until the file is read or stat'ed. */
  version: string | null;
}

export interface FolderListing {
  /** Moves whenever anything in the Drive does; null when it holds nothing yet. */
  token: string | null;
  files: Map<string, FolderFile>;
  folders: Set<string>;
  /** Symlinks, which git and Kortix do not share. */
  links: string[];
}

const EMPTY: FolderListing = { token: null, files: new Map(), folders: new Set(), links: [] };

/** The stamp of a file: what storage says changed, and the executable bit it shows. */
export const fileStamp = (changed: string, executable: boolean | null): string => `${changed}${executable === null ? '' : executable ? '+x' : '-x'}`;

/** The executable bit a stamp recorded; null when storage showed none. */
export const stampExecutable = (stamp: string | null): boolean | null => (stamp?.endsWith('+x') ? true : stamp?.endsWith('-x') ? false : null);

function folderFile(entry: VolumeEntry): FolderFile {
  const executable = entry.mode === undefined ? null : (entry.mode & 0o111) !== 0;
  return {
    drivePath: entry.path,
    size: Number(entry.size),
    mtime: Number(entry.mtime),
    stamp: fileStamp(entry.version ?? `${Number(entry.size)}:${Number(entry.mtime)}`, executable),
    executable,
    version: entry.version ?? null,
  };
}

/** What moves when the Drive does: one storage call. */
export async function folderToken(drive: DriveRow | null): Promise<string | null> {
  return drive?.platinumVolumeId ? (await driveVolumeHead(driveVolume(drive))).token : null;
}

/** Every file of `/Project`, or of the Files folder `dir`. A Drive whose volume is gone throws: it is never read as an empty folder. */
export async function listProjectFolder(drive: DriveRow | null, dir: string = PROJECT_FOLDER_DIR): Promise<FolderListing> {
  if (!drive?.platinumVolumeId) return EMPTY;
  const volume = driveVolume(drive);
  const head = await driveVolumeHead(volume);
  if (!head.token) return EMPTY;
  const out: FolderListing = { token: head.token, files: new Map(), folders: new Set(), links: [] };
  let cursor: string | undefined;
  do {
    let page: Awaited<ReturnType<typeof listVolumeFilesPage>>;
    try {
      page = await whileIndexPending(() =>
        listVolumeFilesPage(volume, dir, { recursive: true, cursor, signal: AbortSignal.timeout(60_000), ...(head.commit ? { at: head.commit } : {}) }),
      );
    } catch (err) {
      // No such folder yet. A missing volume is an error.
      if (err instanceof DriveStorageError && err.status === 404 && err.code !== 'volume_not_found') return out;
      throw err;
    }
    for (const entry of page.entries) {
      if (entry.path === dir || !pathWithinFolder(entry.path, dir)) continue;
      if (entry.type === 'dir') out.folders.add(entry.path);
      else if (entry.type === 'symlink') out.links.push(entry.path);
      // The marker that keeps an empty folder is Kortix's, not a person's file.
      else if (!entry.path.endsWith(`/${FOLDER_MARKER}`)) out.files.set(entry.path, folderFile(entry));
    }
    if (out.files.size > FOLDER_MAX_FILES) throw new RepoSyncError('too_many_files', `${dir} holds more than ${FOLDER_MAX_FILES} files, more than GitHub sync keeps in step.`);
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
  return out;
}

const isGone = (err: unknown) => err instanceof DriveStorageError && err.status === 404 && err.code !== 'volume_not_found';

/** The file's bytes as they are now, with its version kept for a conditional write; null when it is gone. */
export async function readFolderFile(drive: DriveRow, file: FolderFile): Promise<Uint8Array<ArrayBuffer> | null> {
  try {
    const answer = await whileIndexPending(() => readVolumeFile(driveVolume(drive), file.drivePath));
    const tag = answer.headers.get('etag');
    if (tag) file.version = bareVersion(tag);
    return new Uint8Array(await answer.arrayBuffer());
  } catch (err) {
    if (isGone(err)) return null;
    throw err;
  }
}

/** The file is still the one the listing named: its version for a conditional write, or null when it changed or is gone. */
async function unchangedVersion(drive: DriveRow, file: FolderFile): Promise<string | null> {
  try {
    const now = await statVolumeFile(driveVolume(drive), file.drivePath);
    if (now.type !== 'file') return null;
    const same = file.version ? now.version === file.version : now.size === file.size && now.mtime === file.mtime;
    return same ? now.version : null;
  } catch (err) {
    if (isGone(err)) return null;
    throw err;
  }
}

/**
 * `changed`: somebody wrote the path since the sync read it, so nothing happened.
 * `blocked`: a folder is at the path, or a file above it; it lands once that is gone.
 * `refused`: storage does not take this file at all, so the same write never lands.
 * `busy`: storage turned the write away for now; the next pass sends it again.
 */
export type FolderWrite = 'done' | 'changed' | 'full' | 'blocked' | 'refused' | 'busy';

const PATH_BLOCKED: ReadonlySet<string> = new Set(['is_a_directory', 'not_a_directory']);

const outcome = (err: unknown): FolderWrite => {
  if (!(err instanceof DriveStorageError)) throw err;
  if (err.code === 'file_changed' || err.code === 'path_exists') return 'changed';
  if (err.code === 'storage_limit_exceeded') return 'full';
  if (err.status === 400) return 'refused';
  if (err.status === 409 && PATH_BLOCKED.has(err.code ?? '')) return 'blocked';
  // Any other 409 (a moving head, every writer slot taken, a code this API
  // does not know yet) can land later: the file waits for the next pass.
  if (err.status === 409) return 'busy';
  throw err;
};

/**
 * A create on a block volume lands only on the exact head storage read for
 * it, so any commit in between answers `head_moved`, whoever made it. The
 * same write goes again on the new head, after these waits (halved to full,
 * at random, so two writers do not meet again).
 */
const MOVED_HEAD_WAITS_MS = [100, 200, 400, 800, 1_600];

async function onMovedHead<T>(send: () => Promise<T>): Promise<T> {
  for (const wait of MOVED_HEAD_WAITS_MS) {
    try {
      return await send();
    } catch (err) {
      if (!(err instanceof DriveStorageError && err.code === 'head_moved')) throw err;
      await Bun.sleep(wait * (0.5 + Math.random() / 2));
    }
  }
  return send();
}

type FolderWriteResult = { result: FolderWrite; version: string | null; code?: string };

/** Write one file over `replaces` (null: no file was there), only while that is still so. */
async function writeFolderFile(drive: DriveRow, drivePath: string, bytes: Uint8Array<ArrayBuffer>, mode: number, replaces: FolderFile | null): Promise<FolderWriteResult> {
  try {
    const ifMatch = replaces ? (replaces.version ?? (await unchangedVersion(drive, replaces))) : undefined;
    if (ifMatch === null) return { result: 'changed', version: null };
    const written = await onMovedHead(() => writeVolumeFile(driveVolume(drive), drivePath, bytes, { overwrite: replaces !== null, mode, ...(ifMatch ? { ifMatch } : {}) }));
    return { result: 'done', version: written.version ?? null };
  } catch (err) {
    return { result: outcome(err), version: null, ...(err instanceof DriveStorageError && err.code ? { code: err.code } : {}) };
  }
}

/** Remove one file while it is still the one the sync read. */
async function removeFolderFile(drive: DriveRow, file: FolderFile): Promise<FolderWrite> {
  if ((await unchangedVersion(drive, file)) === null) {
    // Gone already is what the removal wanted.
    return (await stillThere(drive, file.drivePath)) ? 'changed' : 'done';
  }
  try {
    await removeVolumeFile(driveVolume(drive), file.drivePath, false);
    return 'done';
  } catch (err) {
    return isGone(err) ? 'done' : outcome(err);
  }
}

/** Whether storage still holds the path, asked now. */
export async function stillThere(drive: DriveRow, drivePath: string): Promise<boolean> {
  try {
    await statVolumeFile(driveVolume(drive), drivePath);
    return true;
  } catch (err) {
    if (isGone(err)) return false;
    throw err;
  }
}

/**
 * Remove files, then the folders that leaves empty (git keeps none), under
 * one path lease: a share, a move or a delete of the same paths waits, as it
 * does for a delete a person makes (decision AD98). The sharing of a removed
 * file goes with it. Answers what happened to each path.
 */
export async function removeFolderFiles(drive: DriveRow, files: readonly FolderFile[], alive: () => Promise<void>): Promise<Map<string, FolderWrite>> {
  const results = new Map<string, FolderWrite>();
  if (!files.length) return results;
  const paths = files.map((file) => file.drivePath);
  try {
    await withDrivePathLease(drive.driveId, paths, async () => {
      for (const chunk of chunksOf(files)) {
        await alive();
        await mapWithConcurrency(chunk, WRITE_CONCURRENCY, async (file) => void results.set(file.drivePath, await removeFolderFile(drive, file)));
      }
      const removed = paths.filter((path) => results.get(path) === 'done');
      const shares = [...(await listFolderGrants(drive)), ...(await listFolderListRows(drive))];
      const gone = new Set(removed);
      const stale = shares.filter((share) => share.grantId && gone.has(share.path));
      for (const share of stale) await removeFolderGrant(drive, share.grantId!);
      await removeEmptyFolders(drive, removed, shares.filter((share) => !gone.has(share.path)).map((share) => share.path));
      if (stale.length) await enforceProjectMounts(drive);
    });
  } catch (err) {
    if (!(err instanceof DrivePathBusyError)) throw err;
    // Somebody moves or deletes the same paths now, or a process that did stopped a moment ago: tried again later.
    for (const path of paths) if (!results.has(path)) results.set(path, 'busy');
  }
  return results;
}

/** Files one lease renewal covers. */
const WRITE_CHUNK = 100;
const WRITE_CONCURRENCY = 8;
/** On a block volume every write is a commit, and writes at once refuse each other's creates: one at a time, and the lease is renewed more often. */
const BLOCK_WRITE_CHUNK = 10;

// replica-local: since when storage turns writes to a drive away, and when it last did. Only the log level depends on it.
const turnedAway = new Map<string, { since: number; last: number }>();
/** Files that wait this long are no longer a busy moment. */
const STARVED_MS = 15 * 60_000;
/** With no write turned away for this long, the wait is over. */
const TURNED_AWAY_GAP_MS = 5 * 60_000;

/** Log the writes storage turned away: they go again with the next pass, so it is a warning only once that did not help for {@link STARVED_MS}. */
export function noteTurnedAway(driveId: string, codes: Readonly<Record<string, number>>, now = Date.now()): 'none' | 'waiting' | 'starved' {
  for (const [id, seen] of turnedAway) if (now - seen.last > TURNED_AWAY_GAP_MS) turnedAway.delete(id);
  if (!Object.keys(codes).length) {
    turnedAway.delete(driveId);
    return 'none';
  }
  const since = turnedAway.get(driveId)?.since ?? now;
  turnedAway.set(driveId, { since, last: now });
  const starved = now - since >= STARVED_MS;
  const meta = { codes, waiting_s: Math.round((now - since) / 1000) };
  if (starved) logger.warn(`[repo-sync] drive ${driveId}: storage keeps turning folder writes away; the files are not synced`, meta);
  else logger.info(`[repo-sync] drive ${driveId}: storage turned folder writes away; they wait for the next pass`, meta);
  return starved ? 'starved' : 'waiting';
}

export function chunksOf<T>(items: readonly T[], size = WRITE_CHUNK): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));
}

/** The folders Kortix made: `/Project` and its parts, and `/Memory`. */
const KEPT_FOLDERS: ReadonlySet<string> = new Set([false, true].flatMap((oneTree) => workspaceFolderOf({ oneTree }).structure));

/**
 * A folder with anything in it stays, and so does one that is shared, or one
 * Kortix made. Best effort: an empty folder left behind holds nothing.
 */
async function removeEmptyFolders(drive: DriveRow, removed: readonly string[], shared: readonly string[]): Promise<void> {
  const done = new Set<string>();
  for (const path of removed) {
    for (let at = path.lastIndexOf('/'); at > 0; at = path.lastIndexOf('/', at - 1)) {
      const folder = path.slice(0, at);
      if (done.has(folder)) continue;
      if (KEPT_FOLDERS.has(folder) || shared.some((grant) => pathWithinFolder(grant, folder))) break;
      const gone = await removeVolumeFile(driveVolume(drive), folder, false).then(() => true, () => false);
      if (!gone) break;
      done.add(folder);
    }
  }
}

export interface FolderWriteRequest {
  drivePath: string;
  mode: number;
  /** The file the pass read there; null: none. */
  replaces: FolderFile | null;
  bytes(): Promise<Uint8Array<ArrayBuffer> | null>;
}

/** Write files until `until` passes: a path with no result waits for the next pass. */
export async function writeFolderFiles(
  drive: DriveRow,
  writes: readonly FolderWriteRequest[],
  alive: () => Promise<void>,
  until: number,
): Promise<Map<string, FolderWriteResult>> {
  const results = new Map<string, FolderWriteResult>();
  if (writes.length && !drive.platinumVolumeId) await openVolumeFor(drive);
  // Unknown counts as block: one at a time is slower, never wrong.
  const live = knownVolumeType(driveVolume(drive).name) === 'sharedfs';
  for (const chunk of chunksOf(writes, live ? WRITE_CHUNK : BLOCK_WRITE_CHUNK)) {
    if (Date.now() > until) break;
    await alive();
    await mapWithConcurrency(chunk, live ? WRITE_CONCURRENCY : 1, async (write) => {
      const bytes = await write.bytes();
      if (bytes) results.set(write.drivePath, await writeFolderFile(drive, write.drivePath, bytes, write.mode, write.replaces));
    });
  }
  const busy: Record<string, number> = {};
  for (const { result, code } of results.values()) if (result === 'busy') busy[code ?? 'none'] = (busy[code ?? 'none'] ?? 0) + 1;
  if (writes.length) noteTurnedAway(drive.driveId, busy);
  return results;
}
