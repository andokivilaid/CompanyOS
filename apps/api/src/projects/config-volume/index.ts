/**
 * The config volume of a workspace (Config Volume Plan P3.1): one Platinum
 * block volume per project, named `kc-<project id>`, that holds the
 * workspace's config. A save is ONE Platinum commit: one version, with who it
 * was for and why.
 *
 * The model:
 * - Reads take the head from Postgres (`config_volumes.head_version_id`) and
 *   call Platinum only for content. While the row has a head, a read never
 *   asks Platinum for it. A row with no head (abnormal: a new volume always
 *   has its creation commit) makes a read name no version, and Platinum
 *   serves its own head.
 * - Writes (save, restore) first reconcile: read the row, then Platinum's
 *   head, and move Postgres to Platinum's head when they differ. A save's
 *   `base` is checked against that head. A save that landed while its head
 *   record failed is healed by the next write: one that carries the old
 *   `base` answers `head_moved`; one without a base applies on top.
 * - A save that landed answers `applied` only after Postgres serves it.
 *
 * Platinum's contract of plan task P2.3, which a save needs:
 * - A save with a `base` sends it as `base_id` on the upload plan and the
 *   commit, so the check is atomic at Platinum. A Platinum that does not echo
 *   `base_id` fails the save closed ({@link ConfigBaseUnsupportedError}).
 * - A save with `removes` sends them in the same plan: one commit. A
 *   Platinum without removals fails it ({@link ConfigRemovesUnsupportedError}).
 *
 * Retention (plan task P2.2): a config volume keeps every version. Storage's
 * default history keeps only the newest 50 commits and every commit of the
 * last 7 days, so every open sets a volume that does not keep every version
 * to never-expire ({@link keepEveryVersion}): a new volume right after its
 * creation, and a volume made before the setting existed when it is opened.
 *
 * Nothing calls this module in production yet: the volume `ConfigSource`
 * (P3.4), the import (P3.2) and the cache (P3.3) build on it, behind the
 * `config_volume` flag. It checks no flag itself. Every Platinum call goes
 * through drives/volumes.ts, in the volume's own region. The first open
 * addresses the volume by name; every later call addresses it by its id.
 * The volume is `unfenced` (no drive row holds it, so the drive write fence
 * does not apply).
 */
import type { ConfigAuthor, ConfigVersion } from '@kortix/api-contract';
import { MAX_IMPORT_FILES } from '@kortix/manifest-schema';
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import {
  DriveHeadMovedError,
  DriveStorageError,
  cancelVolumeUpload,
  commitVolumeUpload,
  deleteDriveVolume,
  getDriveVolume,
  getVolumeCommit,
  listVolumeCommits,
  listVolumeFilesPage,
  openDriveVolume,
  parseVolumeWriteCommit,
  planVolumeUpload,
  putVolumeUploadBlock,
  readVolumeFile,
  restoreVolume,
  statVolumeFile,
  type DriveVolume,
  type VolumeAttribution,
  type VolumeDiffSide,
  type VolumeEntry,
  type VolumeCommit,
  type VolumeRetention,
  type VolumeType,
  type VolumeWriteCommit,
  VOLUME_CHANGED_PATHS_PAGE,
  setDriveVolumeRetention,
  volumeChangesBetween,
  volumeCommitChangedPaths,
} from '../../drives/volumes';
import { logger } from '../../lib/logger';
import { resolveProjectSandboxRegion } from '../../platform/services/sandbox-region';
import { db } from '../../shared/db';
import { errorSqlstate, failureText, failureNames } from '../../shared/error-cause';
import { canonicalTreePath } from '../../shared/config-folders';
import { compareUtf8, sortUtf8By } from '../../shared/utf8-order';
import { projectsView } from '../../workspaces/rows';
import { ConfigPathInvalidError, ConfigVersionInvalidError, type ConfigTreeEntry, type ConfigWrite, type ConfigWriteResult } from '../config-source/types';
import { RepoFileNotFoundError } from '../git/files';
import { normalizeTreePath } from '../git/mirror';
import { authorKindOf, configAttribution, plainAttribution } from './attribution';
import { hasVersionPaths, recordVersionPaths, versionRecords } from './paths';
import { CONFIG_COMPILE_MAX_READ_BYTES, CONFIG_LISTING_TOO_LARGE_CODE } from './record';
import { dropQueuedVolumeDeletion, findConfigVolumeRow, insertConfigVolumeRow, moveConfigVolumeHead, queuedVolumeDeletion, type ConfigVolumeRow } from './rows';

export { authorKindOf, configAttribution } from './attribution';

/**
 * What a new config volume is created with. A block volume: every save is a
 * commit, so each one is a version. Its retention is set right after the
 * open ({@link keepEveryVersion}), not here: an open that names a retention
 * other than an existing volume's is refused (409 `retention_mismatch`).
 */
const CONFIG_VOLUME_CREATE: { type: VolumeType } = { type: 'block' };

/** Every version, for the life of the volume (plan task P2.2). */
const NEVER_EXPIRE: VolumeRetention = { mode: 'never_expire' };

/** Block PUTs in flight per save, as `writeVolumeFiles`. */
const BLOCK_CONCURRENCY = 8;
const BLOCK_BYTES = 1024 * 1024;

/** Waits before each retry of a read Platinum answered `409 index_pending` (the commit's file index is still being built). */
const INDEX_PENDING_WAITS_MS = [250, 500, 1_000, 2_000, 4_000];

/** Tries of the Postgres head update after a save landed. */
const HEAD_RECORD_TRIES = 2;

/**
 * The codes of a save that threw but landed, or will land, at Platinum. The
 * next write reconciles; a caller must not send the save again without a
 * `base`.
 */
export const CONFIG_SAVE_MAY_HAVE_LANDED = {
  queued: 'config_save_queued',
  headNotRecorded: 'config_head_not_recorded',
  unreadable: 'config_save_unreadable',
  /** Platinum answered `merged` to a commit that named `base_id`: its contract says it never does. */
  merged: 'config_save_merged',
  /** A commit with `base_id` whose outcome stayed unknown: every repeated call on the same upload answered 503, or one answered what does not say. */
  unknown: 'config_save_unknown',
} as const;

/** Commit calls of one upload, the first included, before its outcome counts as unknown. */
const COMMIT_CALLS = 3;
/** The wait before each repeated commit call: 0.5 s before the second, 1 s before the third. */
const COMMIT_REPEAT_WAITS_MS = [500, 1_000];

/**
 * A save with `removes` on a Platinum whose upload plan predates removals (its
 * plan answer has no `removes` count). The plan was cancelled; nothing was
 * saved. A remove is never dropped.
 */
export class ConfigRemovesUnsupportedError extends Error {
  readonly code = 'removes_unsupported';
  constructor(readonly removes: string[]) {
    super('The storage service cannot remove files in a config save yet. Nothing changed');
    this.name = 'ConfigRemovesUnsupportedError';
  }
}

/**
 * A save with a `base` on a Platinum whose upload plan does not echo
 * `base_id`: it would not check the base. The plan was cancelled; nothing was
 * saved. A save never lands without its base check.
 */
export class ConfigBaseUnsupportedError extends Error {
  readonly code = 'base_unsupported';
  constructor(readonly base: string) {
    super('The storage service cannot check the base version of a config save yet. Nothing changed');
    this.name = 'ConfigBaseUnsupportedError';
  }
}

/** Platinum's `409 head_moved`: the volume's head is not the save's base, and nothing changed. */
function isHeadMoved(err: unknown): boolean {
  return err instanceof DriveStorageError && err.status === 409 && err.code === 'head_moved';
}

/** One workspace's config volume, as every call here takes it. */
export interface ConfigVolume {
  /** Null: a volume outside any workspace (an operator's, a test's); nothing is recorded in Postgres. */
  projectId: string | null;
  /** Addressed by Platinum's volume id, in its region. */
  volume: DriveVolume;
  /** The version this object serves; null before the volume has one. Writes through this object move it. */
  head: string | null;
}

/** One version of the config, newest first in a listing. */
export interface ConfigVolumeVersion {
  id: string;
  /** ISO 8601. */
  created_at: string;
  /** Who it was for, as the save named it; null when it named none (or Platinum does not store it yet). */
  author: { kind: string; id: string; label: string } | null;
  message: string | null;
}

/** One file of a save, as exact bytes. */
export interface ConfigFileBytes {
  path: string;
  bytes: Uint8Array;
  /** Its permission bits: 0o644 (the default) or 0o755 (executable). */
  mode?: ConfigFileMode;
}

/** The permission bits a config file may have: git's two file modes, `100644` and `100755`. */
export type ConfigFileMode = 0o644 | 0o755;

/** One config file's bytes at most, for every writer (plan decision D4). The tree bound of a save is plan task P4.1. */
export const CONFIG_FILE_MAX_BYTES = 5 * 1024 * 1024;

/** A save named a file over {@link CONFIG_FILE_MAX_BYTES}; nothing was sent. */
export class ConfigFileTooLargeError extends Error {
  constructor(
    readonly paths: string[],
    readonly limitBytes: number,
  ) {
    super(`${paths.length} config file(s) are over the ${limitBytes}-byte limit of one config file: ${paths.slice(0, 5).join(', ')}`);
    this.name = 'ConfigFileTooLargeError';
  }
}

/** `kc-` plus the project id's 32 hex digits. */
export function configVolumeName(projectId: string): string {
  return `kc-${projectId.replace(/-/g, '').toLowerCase()}`;
}

const volumeOf = (row: Pick<ConfigVolumeRow, 'volumeId' | 'region'>): DriveVolume => ({ name: row.volumeId, region: row.region, unfenced: true });

/** Platinum's head of the volume; null when it has none. Stops with `signal` or after 15 s. */
async function platinumHead(volume: DriveVolume, signal?: AbortSignal): Promise<string | null> {
  const timeout = AbortSignal.timeout(15_000);
  return (await getDriveVolume(volume, signal ? AbortSignal.any([signal, timeout]) : timeout)).head_commit_id ?? null;
}

/** Platinum's head of the config volume, read now; null when it has none. One Platinum call, no Postgres write; it stops with `signal`. */
export async function readLiveConfigHead(cv: ConfigVolume, signal?: AbortSignal): Promise<string | null> {
  return platinumHead(cv.volume, signal);
}

/** What one stat says of a config path: its entry type, its size in bytes, and its permission bits (null when the stat names none). */
export interface ConfigPathStat {
  type: VolumeEntry['type'];
  size: number;
  mode: number | null;
}

/**
 * One Platinum stat of `path` at version `at`: its entry type, size and
 * permission bits (a listing names the mode only from hosts whose gateway
 * sends it; `0` reads as null). Null when the version holds no entry there
 * (`path_not_found`). Waits while Platinum builds an index, and stops with
 * `signal` or its own 30 s timeout. Throws `ConfigVersionInvalidError` for an
 * unknown version.
 */
export async function statConfigPath(cv: ConfigVolume, path: string, at: string, signal?: AbortSignal): Promise<ConfigPathStat | null> {
  try {
    const stat = await whileIndexPending(() => statVolumeFile(cv.volume, volumePath(path), at, signal ? { signal } : {}), signal);
    const bits = (stat.mode ?? 0) & 0o7777;
    return { type: stat.type, size: stat.size, mode: bits === 0 ? null : bits };
  } catch (err) {
    if (isUnknownVersion(err)) throw unknownVersionError(at, err);
    if (isMissingPath(err)) return null;
    throw err;
  }
}

/** Whether version `at` holds a file at `path`, by one stat ({@link statConfigPath}): false for no entry, a folder, or any other entry. */
export async function configFileExistsAt(cv: ConfigVolume, path: string, at: string, signal?: AbortSignal): Promise<boolean> {
  return (await statConfigPath(cv, path, at, signal))?.type === 'file';
}

/**
 * The permission bits of `path` at version `at`, from Platinum's stat (a
 * listing names the mode only from hosts whose gateway sends it); null when
 * the stat names none (`0`). One Platinum call, which stops with `signal` or
 * its own 30 s timeout.
 */
export async function statConfigFileMode(cv: ConfigVolume, path: string, at: string, signal?: AbortSignal): Promise<number | null> {
  const stat = await statVolumeFile(cv.volume, volumePath(path), at, signal ? { signal } : {});
  const bits = (stat.mode ?? 0) & 0o7777;
  return bits === 0 ? null : bits;
}

/** Open (create when missing) a block volume by name in `region`, set to keep every version. */
async function openBlockVolume(name: string, region: string | null): Promise<{ volume: DriveVolume; head: string | null }> {
  const info = await openDriveVolume({ name, region, unfenced: true }, AbortSignal.timeout(30_000), { create: CONFIG_VOLUME_CREATE });
  if (info.type === 'sharedfs') {
    // A shared volume has no commits: no version could be read back.
    throw new DriveStorageError(409, `Volume ${name} is a shared volume, not a block volume`, 'config_volume_not_block');
  }
  const volume: DriveVolume = { name: info.id, region, unfenced: true };
  if (info.retention?.mode !== 'never_expire') await keepEveryVersion(volume);
  return { volume, head: info.head_commit_id ?? null };
}

/**
 * Set `volume` to keep every version. Until then it keeps storage's default
 * history: the newest 50 commits and every commit of the last 7 days. A
 * storage version that takes no retention setting answers 400: the volume
 * keeps that default, and the warning says so. Any other failure throws: no
 * row is made, and the next open sets it.
 */
async function keepEveryVersion(volume: DriveVolume): Promise<void> {
  try {
    await setDriveVolumeRetention(volume, NEVER_EXPIRE, AbortSignal.timeout(30_000));
  } catch (err) {
    if (!(err instanceof DriveStorageError && err.status === 400)) throw err;
    logger.warn(
      `[config-volume] ${volume.name}: the storage takes no retention setting, so the volume keeps only the newest 50 versions and every version of the last 7 days`,
      { code: err.code ?? null },
    );
  }
}

/** A config volume by name, with no workspace row. For an operator or a live check: nothing is recorded in Postgres. */
export async function openConfigVolume(name: string, region: string | null = null): Promise<ConfigVolume> {
  const { volume, head } = await openBlockVolume(name, region);
  return { projectId: null, volume, head };
}

/** The workspace's config volume, or null when it has none yet. Reads Postgres only. */
export async function findConfigVolume(projectId: string): Promise<ConfigVolume | null> {
  const row = await findConfigVolumeRow(projectId);
  return row ? { projectId, volume: volumeOf(row), head: row.headVersionId } : null;
}

/** True when the volume holds no version beyond its creation. False when that cannot be read: keep the volume. */
export async function holdsNoVersion(volume: DriveVolume): Promise<boolean> {
  return listVolumeCommits(volume, 2).then(
    (commits) => commits.length <= 1,
    () => false,
  );
}

/**
 * Open `kc-<id>` for a new row, never a volume whose deletion is queued.
 * Platinum opens by name, so an id used again gets back the volume its
 * earlier row queued, with that row's config and history: Set up retried
 * after its create rolled back, or a hard-deleted workspace set up again.
 * That volume is deleted now (`missing_ok`: the drain deleting it too is
 * harmless) and the name opened again: Platinum then makes a new, empty
 * volume, and the queue row is dropped. A delete that fails (the volume is
 * busy, Platinum is down), or an open that answers the same volume again,
 * throws 503 `config_volume_deletion_pending` and keeps the queue row: the
 * caller tries again later, and the drain deletes the volume meanwhile.
 *
 * With no queue row, the name is opened once more. The queue is read after
 * the open, so the drain (or another first use) can delete the volume and
 * drop its queue row between the two. Each drops the row only after
 * Platinum deleted the volume, so the second open answers a new volume, or
 * the same one when nothing deleted it, and no queue row is left that would
 * delete it later. A first use costs one more open.
 */
async function openUnqueuedConfigVolume(projectId: string, region: string | null): Promise<{ volume: DriveVolume; head: string | null }> {
  const name = configVolumeName(projectId);
  const opened = await openBlockVolume(name, region);
  const queued = await queuedVolumeDeletion(opened.volume.name);
  if (!queued) return openBlockVolume(name, region);
  const deleting = (why: string) =>
    new DriveStorageError(503, `The config volume ${opened.volume.name} of project ${projectId} waits for its deletion, ${why}. Try again later`, 'config_volume_deletion_pending');
  try {
    await deleteDriveVolume({ name: opened.volume.name, region: queued.region, unfenced: true });
  } catch (cause) {
    logger.warn(`[config-volume] deleting the queued volume ${opened.volume.name} before a new first use failed`, { projectId, error: failureText(cause) });
    throw deleting('and deleting it failed now');
  }
  const fresh = await openBlockVolume(name, region);
  if (fresh.volume.name === opened.volume.name) throw deleting('and Platinum opened it again');
  // The volume is gone: a queue row left by a failed drop only makes the drain send one more delete (`missing_ok`).
  await dropQueuedVolumeDeletion(opened.volume.name).catch((cause: unknown) => {
    logger.warn(`[config-volume] dropping the queued deletion of ${opened.volume.name} failed; the drain deletes it again`, { error: failureText(cause) });
  });
  logger.info(`[config-volume] deleted the queued volume ${opened.volume.name} of project ${projectId}; opened ${fresh.volume.name} in its place`);
  return fresh;
}

/**
 * The workspace's config volume, created with its row on first use. Two
 * requests that race both open the same volume (Platinum opens by name, so
 * a retry never makes a second one); the row insert lets one win and the
 * other reads it. The volume lives in the region of the workspace's sessions.
 * A volume whose deletion is queued is never taken back
 * ({@link openUnqueuedConfigVolume}).
 *
 * When the insert fails, the volume is deleted only when the workspace is
 * gone (Postgres `23503`), no row names the volume, and it holds no version
 * beyond its creation. Any other failure leaves it: the next first use opens
 * it by name.
 */
export async function ensureConfigVolume(projectId: string): Promise<ConfigVolume> {
  const existing = await findConfigVolume(projectId);
  if (existing) return existing;
  const [project] = await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, projectId)).limit(1);
  if (!project) throw new Error(`project ${projectId} not found`);
  // A data-boundary project's config stays in the home (EU) region whatever us_region says.
  const region = (await resolveProjectSandboxRegion(projectId, project.metadata ?? null)) ?? null;
  const { volume, head } = await openUnqueuedConfigVolume(projectId, region);
  let created: ConfigVolumeRow | null;
  try {
    created = await insertConfigVolumeRow({ projectId, volumeId: volume.name, headVersionId: head, region });
  } catch (err) {
    if (errorSqlstate(err) === '23503' && !(await findConfigVolumeRow(projectId)) && (await holdsNoVersion(volume))) {
      await deleteDriveVolume(volume).catch((cause: unknown) => {
        logger.warn(`[config-volume] removing the volume of a vanished workspace failed: ${volume.name}`, { error: failureText(cause) });
      });
    }
    throw err;
  }
  if (created) return { projectId, volume, head };
  const raced = await findConfigVolume(projectId);
  if (!raced) throw new Error(`config volume row of project ${projectId} vanished after a conflicting insert`);
  return raced;
}

/** The version the API serves for the workspace: the Postgres head. Null when it has no config volume or no version. No Platinum call. */
export async function readConfigHead(projectId: string): Promise<string | null> {
  return (await findConfigVolumeRow(projectId))?.headVersionId ?? null;
}

/**
 * Bring Postgres to Platinum's head: read the row, then Platinum's head (in
 * that order: a head read before the row could be older than the row and
 * move it back), and move the row from its value to Platinum's when they
 * differ. Sets and returns `cv.head`. The write path calls it first. `signal`
 * stops its Platinum calls (the head read and the path index fill).
 */
export async function reconcileConfigHead(cv: ConfigVolume, signal?: AbortSignal): Promise<string | null> {
  const row = cv.projectId ? await findConfigVolumeRow(cv.projectId) : null;
  const live = await platinumHead(cv.volume, signal);
  if (cv.projectId && row && live && row.headVersionId !== live) {
    logger.info(`[config-volume] ${cv.volume.name}: Postgres head ${row.headVersionId} → Platinum head ${live}`);
    await moveConfigVolumeHead(cv.projectId, row.headVersionId, live);
  }
  cv.head = live;
  if (cv.projectId && live) await fillPathIndex(cv, cv.projectId, live, signal);
  return live;
}

/** Versions per page of the walk back to the newest indexed version, newest first. */
const PATH_FILL_PAGE = 20;
/** Pages one fill walks at most: the newest indexed version is looked for in the newest 200 versions. */
const PATH_FILL_PAGES = 10;
/** Versions one fill records at most (one Platinum diff each), oldest first. */
const PATH_FILL_MAX = 10;

/**
 * Fill the path index for the versions saved after the newest version that
 * has rows, when a write did not record them (a path-index write that failed
 * after its save, another writer's save, a restore). One query when the head
 * has rows (the common case: the write path records its own version), one
 * more when the project has none (its import has not recorded a version yet:
 * nothing is filled). Otherwise it walks the versions back from the head,
 * {@link PATH_FILL_PAGE} per page and at most {@link PATH_FILL_PAGES} pages
 * (one listing and one query each), to the newest version that has rows, and
 * records the oldest {@link PATH_FILL_MAX} after it: per version one Platinum
 * diff of at most 10 pages of {@link VOLUME_CHANGED_PATHS_PAGE} changes, its
 * changed paths by the author and message the version names (`system` when
 * it names none, as production Platinum), at its time. The next reconcile
 * goes on from there. When no version within the walk has rows, nothing is
 * recorded and a warning names the volume: a hole of more than 200 versions
 * is an operator's. Every Platinum call stops with `signal`. Never throws: a
 * failure is logged, and the next reconcile tries again.
 */
async function fillPathIndex(cv: ConfigVolume, projectId: string, head: string, signal?: AbortSignal): Promise<void> {
  try {
    if ((await versionRecords(projectId, [head])).has(head)) return;
    if (!(await hasVersionPaths(projectId))) return;
    const unindexed: VolumeCommit[] = [];
    let anchored = false;
    let before: string | undefined;
    for (let page = 0; page < PATH_FILL_PAGES && !anchored; page++) {
      const listed = await listVolumeCommits(cv.volume, PATH_FILL_PAGE, { ...(before ? { before } : {}), ...(signal ? { signal } : {}) });
      if (listed.length === 0) break;
      const recorded = await versionRecords(projectId, listed.map((c) => c.id));
      for (const c of listed) {
        if (recorded.has(c.id)) {
          anchored = true;
          break;
        }
        unindexed.push(c);
      }
      before = listed.at(-1)!.id;
    }
    if (!anchored) {
      logger.warn(`[config-volume] ${cv.volume.name}: no version with path rows in the newest ${PATH_FILL_PAGE * PATH_FILL_PAGES}; the path index is not filled`);
      return;
    }
    // The volume's first commit has no parent to diff against (and holds no file).
    const missing = unindexed.filter((c) => c.parent_id !== null).reverse().slice(0, PATH_FILL_MAX);
    for (const c of missing) {
      const paths = await volumeCommitChangedPaths(cv.volume, c.id, { pageLimit: VOLUME_CHANGED_PATHS_PAGE, ...(signal ? { signal } : {}) });
      const said = c.on_behalf_of;
      const author: ConfigAuthor = said ? { kind: authorKindOf(said.kind), id: said.id, label: said.label } : { kind: 'system', id: null, label: 'Kortix' };
      await recordVersionPaths(projectId, c.id, paths, author, c.message ?? '', new Date(c.created_at));
      logger.info(`[config-volume] ${cv.volume.name}: filled the path index of version ${c.id} (${paths.length} paths)`);
    }
  } catch (err) {
    logger.warn(`[config-volume] filling the path index of ${cv.volume.name} failed; the next reconcile tries again`, {
      error: failureNames(err),
      code: (err as { code?: unknown } | null)?.code ?? null,
    });
  }
}

/** The volume path of a config path (`agents/a.md` → `/agents/a.md`); throws {@link ConfigPathInvalidError}. */
function volumePath(path: string): string {
  let normalized: string | null;
  try {
    normalized = normalizeTreePath(path);
  } catch {
    normalized = null;
  }
  if (normalized === null) throw new ConfigPathInvalidError(path);
  return `/${normalized}`;
}

/**
 * The volume path of a config path a READ names. It refuses only what can
 * leave the config root: a leading `/` and a `..` segment. A `..` inside a
 * name (`team/v1..2.yaml`) is a name like any other, as git reads it, so a
 * version that holds such a file compiles as it does on git. Empty and `.`
 * segments are dropped as the git store drops them ({@link canonicalTreePath}).
 * Throws {@link ConfigPathInvalidError}.
 */
function volumeReadPath(path: string): string {
  const canonical = canonicalTreePath(path);
  if (path.startsWith('/') || !canonical || canonical.split('/').includes('..')) throw new ConfigPathInvalidError(path);
  return `/${canonical}`;
}

/** Run a read, again while Platinum answers `409 index_pending` (right after a commit). An aborted `signal` sends no read again. */
export async function whileIndexPending<T>(read: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (const wait of INDEX_PENDING_WAITS_MS) {
    try {
      return await read();
    } catch (err) {
      if (!(err instanceof DriveStorageError && err.code === 'index_pending') || signal?.aborted) throw err;
      await Bun.sleep(wait);
      signal?.throwIfAborted();
    }
  }
  return read();
}

/** Platinum knows no such version of this volume: `404 commit_not_found` (also another volume's id), or a read point it no longer keeps. */
function isUnknownVersion(err: unknown): boolean {
  return err instanceof DriveStorageError && (err.code === 'commit_not_found' || err.code === 'read_point_gone');
}

/** The `ConfigVersionInvalidError` for Platinum's answer `err`, which it keeps as its `cause`. */
function unknownVersionError(at: string, err: unknown): ConfigVersionInvalidError {
  const error = new ConfigVersionInvalidError(at, 'the config volume has no such version');
  error.cause = err;
  return error;
}

/**
 * Platinum said definitively that `version` is not in this volume:
 * `404 commit_not_found`, the cause of a `ConfigVersionInvalidError` thrown
 * here. A version id never changes, so a caller may remember the answer.
 * Every other failure is not: `409 index_pending` right after a commit (also
 * after the retries), 429, 5xx, a timeout, `read_point_gone`, or a workspace
 * with no config volume row yet.
 */
export function isVersionNotInVolume(err: unknown): boolean {
  return err instanceof ConfigVersionInvalidError && err.cause instanceof DriveStorageError && err.cause.code === 'commit_not_found';
}

/**
 * Platinum's answer for a path that is not in the version: `404 path_not_found`.
 * Every other 404 (`volume_not_found`, `not_found` for a route or an org that
 * is switched off, a code a gateway passes through) is a failure, never "absent".
 */
function isMissingPath(err: unknown): boolean {
  return err instanceof DriveStorageError && err.status === 404 && err.code === 'path_not_found';
}

/**
 * One file's exact bytes at `at` (default: the head). Throws `RepoFileNotFoundError` only for Platinum's `path_not_found`,
 * `ConfigVersionInvalidError` for an unknown version. `signal` stops the read (the volume client then throws its `503`).
 */
export async function readConfigFileBytes(cv: ConfigVolume, path: string, opts: { at?: string; signal?: AbortSignal } = {}): Promise<Uint8Array> {
  const at = opts.at ?? cv.head ?? undefined;
  const target = volumeReadPath(path);
  try {
    return new Uint8Array(await whileIndexPending(async () => (await readVolumeFile(cv.volume, target, undefined, at, opts.signal)).arrayBuffer(), opts.signal));
  } catch (err) {
    if (isUnknownVersion(err)) throw unknownVersionError(at ?? 'head', err);
    if (isMissingPath(err)) throw new RepoFileNotFoundError(path, at ?? 'head', err);
    throw err;
  }
}

/**
 * One file's text at `at` (default: the head), decoded as UTF-8. A leading
 * byte order mark stays in the text (as `readRepoFile` keeps it), so the text
 * saves back byte for byte. Bytes that are not valid UTF-8 are replaced
 * (U+FFFD): a caller that needs exact bytes uses
 * {@link readConfigFileBytes} and {@link saveConfigVersionBytes}. Errors as
 * {@link readConfigFileBytes}.
 */
export async function readConfigFile(cv: ConfigVolume, path: string, opts: { at?: string; signal?: AbortSignal } = {}): Promise<string> {
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(await readConfigFileBytes(cv, path, opts));
}

/**
 * Every file at `at` (default: the head), as config-relative paths in byte
 * order. `prefix` names a folder: `agents` and `agents/` list everything
 * under it; a partial name matches nothing; a file throws Platinum's
 * `409 not_a_directory`. `recursive: false` lists only the folder's own files.
 * Empty when the folder is not there (Platinum's `path_not_found`; any other
 * 404 throws). Throws `ConfigVersionInvalidError` for an unknown version.
 * `signal` stops the listing, as each page's own 60 s timeout does. With
 * `maxPages`, a listing that holds more pages of
 * {@link CONFIG_LIST_PAGE_ENTRIES} entries (folders count) throws
 * {@link CONFIG_LISTING_TOO_LARGE_CODE} after reading that many.
 * `beforePage` runs before each page is read: a throw stops the listing
 * there. The files are sorted once, with `sortUtf8By`: 50,000 files (10
 * pages) in at most 232 ms (measured in `shared/utf8-order.ts`).
 */
export async function readConfigTree(
  cv: ConfigVolume,
  opts: { at?: string; prefix?: string; recursive?: boolean; signal?: AbortSignal; maxPages?: number; beforePage?: () => void } = {},
): Promise<ConfigTreeEntry[]> {
  const at = opts.at ?? cv.head ?? undefined;
  const prefix = opts.prefix?.replace(/\/+$/, '');
  const root = prefix ? volumeReadPath(prefix) : '/';
  const files: ConfigTreeEntry[] = [];
  let cursor: string | undefined;
  try {
    for (let pages = 0; pages === 0 || cursor; pages++) {
      if (opts.maxPages !== undefined && pages === opts.maxPages) {
        throw new DriveStorageError(400, `The listing of ${root} at ${at ?? 'the head'} holds more than ${opts.maxPages} pages of ${CONFIG_LIST_PAGE_ENTRIES} entries`, CONFIG_LISTING_TOO_LARGE_CODE);
      }
      opts.beforePage?.();
      const pageTimeout = AbortSignal.timeout(60_000);
      const signal = opts.signal ? AbortSignal.any([opts.signal, pageTimeout]) : pageTimeout;
      const page = await whileIndexPending(
        () => listVolumeFilesPage(cv.volume, root, { recursive: opts.recursive ?? true, cursor, at, signal, limit: CONFIG_LIST_PAGE_ENTRIES }),
        opts.signal,
      );
      for (const e of page.entries as ListedEntry[]) if (e.type === 'file') files.push(treeEntry(e));
      cursor = page.next_cursor ?? undefined;
    }
  } catch (err) {
    if (isUnknownVersion(err)) throw unknownVersionError(at ?? 'head', err);
    if (isMissingPath(err)) return [];
    throw err;
  }
  return sortedByPath(files);
}

type ListedEntry = VolumeEntry & { mode?: unknown };

/** A listed file as a tree entry: its permission bits when the listing names them (P3.6: a release keeps the executable bit). */
const treeEntry = (e: ListedEntry): ConfigTreeEntry => ({
  path: e.path.replace(/^\/+/, ''),
  type: 'file',
  size: Number(e.size),
  ...(Number.isInteger(e.mode) ? { mode: (e.mode as number) & 0o777 } : {}),
});

/**
 * The names of the entries at the top of the config at version `at`: its
 * files and its folders, one level, no symlink (decision AD81: the seed
 * gives the rest of the config its level entry by entry). Pages until the
 * listing ends; each page stops with its own 60 s timeout. Throws
 * `ConfigVersionInvalidError` for an unknown version.
 */
export async function listConfigTopEntries(cv: ConfigVolume, at: string): Promise<string[]> {
  const names = new Set<string>();
  let cursor: string | undefined;
  try {
    do {
      const signal = AbortSignal.timeout(60_000);
      const page = await whileIndexPending(() => listVolumeFilesPage(cv.volume, '/', { recursive: false, cursor, at, signal, limit: CONFIG_LIST_PAGE_ENTRIES }));
      for (const e of page.entries as ListedEntry[]) {
        const name = e.path.replace(/^\/+/, '').split('/')[0];
        if (name && (e.type === 'file' || e.type === 'dir')) names.add(name);
      }
      cursor = page.next_cursor ?? undefined;
    } while (cursor);
  } catch (err) {
    if (isUnknownVersion(err)) throw unknownVersionError(at, err);
    if (isMissingPath(err)) return [];
    throw err;
  }
  return sortUtf8By([...names], (name) => name);
}

/**
 * The first `limit` files of version `at` that `keep` keeps, in byte order,
 * after the path `after` (null: from the first), and whether the version
 * holds more. It reads the whole listing, in pages of
 * {@link CONFIG_LIST_PAGE_ENTRIES} entries (folders count), and past
 * {@link CONFIG_LIST_MAX_PAGES} pages throws {@link CONFIG_LISTING_TOO_LARGE_CODE}.
 * It holds at most one page and `limit` + 1 files, and never depends on the
 * order or the form of Platinum's cursor: that cursor never leaves the API,
 * so a caller never learns a path `keep` drops. A macrotask runs between two
 * pages. Each page waits while Platinum builds an index, and stops with
 * `signal` or its own 60 s timeout. Throws `ConfigVersionInvalidError` for
 * an unknown version.
 */
export async function configFilesAfter(
  cv: ConfigVolume,
  opts: { at: string; after: string | null; limit: number; keep: (path: string) => boolean; signal?: AbortSignal },
): Promise<{ files: ConfigTreeEntry[]; more: boolean }> {
  let kept: ConfigTreeEntry[] = [];
  let cursor: string | undefined;
  try {
    for (let pages = 0; pages === 0 || cursor; pages++) {
      if (pages === CONFIG_LIST_MAX_PAGES) {
        throw new DriveStorageError(400, `The config at ${opts.at} holds more than ${CONFIG_LIST_MAX_PAGES} pages of ${CONFIG_LIST_PAGE_ENTRIES} entries`, CONFIG_LISTING_TOO_LARGE_CODE);
      }
      if (pages > 0) await new Promise<void>((resolve) => setImmediate(resolve));
      const pageTimeout = AbortSignal.timeout(60_000);
      const signal = opts.signal ? AbortSignal.any([opts.signal, pageTimeout]) : pageTimeout;
      const page = await whileIndexPending(
        () => listVolumeFilesPage(cv.volume, '/', { recursive: true, cursor, at: opts.at, signal, limit: CONFIG_LIST_PAGE_ENTRIES }),
        opts.signal,
      );
      for (const e of page.entries as ListedEntry[]) {
        if (e.type !== 'file') continue;
        const entry = treeEntry(e);
        if ((opts.after === null || compareUtf8(entry.path, opts.after) > 0) && opts.keep(entry.path)) kept.push(entry);
      }
      if (kept.length > opts.limit + 1) kept = sortedByPath(kept).slice(0, opts.limit + 1);
      cursor = page.next_cursor ?? undefined;
    }
  } catch (err) {
    if (isUnknownVersion(err)) throw unknownVersionError(opts.at, err);
    if (isMissingPath(err)) return { files: [], more: false };
    throw err;
  }
  const sorted = sortedByPath(kept);
  return { files: sorted.slice(0, opts.limit), more: sorted.length > opts.limit };
}

/** Sorts `files` in byte order of the UTF-8 paths, as git lists a tree (`localeCompare` would put `B.md` after `a.md`), with no allocation per comparison. */
const sortedByPath = (files: ConfigTreeEntry[]) => sortUtf8By(files, (file) => file.path);

/** The entries one page of {@link readConfigTree} asks for: the volume client's default page. */
export const CONFIG_LIST_PAGE_ENTRIES = 5_000;
/** The most pages one listing of a compile on a request path reads (the write path's checks, the scope of the version routes): 50,000 entries, folders included. */
export const CONFIG_LIST_MAX_PAGES = 10;
/**
 * The most listing pages all the listings of one compile on a request path
 * read together: two listings of one page for each file one import resolve
 * may merge (`MAX_IMPORT_FILES`), and a full listing each for the manifest's
 * folder and the legacy conversion's root. 2,100,000 entries.
 */
export const CONFIG_COMPILE_MAX_LIST_PAGES = 2 * MAX_IMPORT_FILES + 2 * CONFIG_LIST_MAX_PAGES;
export { CONFIG_COMPILE_MAX_READ_BYTES, CONFIG_LISTING_TOO_LARGE_CODE };

/** The most listing pages {@link firstConfigFiles} reads. */
export const FIRST_FILES_MAX_PAGES = 10;

/**
 * The first `maxFiles` files of version `at`, in byte order: Platinum lists a
 * version's index in path order, here in pages of `maxFiles` entries (a
 * folder is an entry of a page, never a file). It stops once it holds
 * `maxFiles` files, at the end of the listing, or after
 * {@link FIRST_FILES_MAX_PAGES} pages: it reads at most that many pages of
 * `maxFiles` entries and holds at most `maxFiles` files. `complete`: the
 * listing ended before `maxFiles` files, so `files` holds every file of the
 * version. A macrotask runs between two pages. Each page waits while
 * Platinum builds an index, and stops with `signal` or its own 60 s timeout.
 * Throws `ConfigVersionInvalidError` for an unknown version.
 */
export async function firstConfigFiles(cv: ConfigVolume, opts: { at: string; maxFiles: number; signal?: AbortSignal }): Promise<{ files: ConfigTreeEntry[]; complete: boolean }> {
  const files: ConfigTreeEntry[] = [];
  let cursor: string | undefined;
  try {
    for (let page = 0; page < FIRST_FILES_MAX_PAGES; page++) {
      if (page > 0) await new Promise<void>((resolve) => setImmediate(resolve));
      const pageTimeout = AbortSignal.timeout(60_000);
      const signal = opts.signal ? AbortSignal.any([opts.signal, pageTimeout]) : pageTimeout;
      const listed = await whileIndexPending(
        () => listVolumeFilesPage(cv.volume, '/', { recursive: true, cursor, at: opts.at, signal, limit: opts.maxFiles }),
        opts.signal,
      );
      for (const e of listed.entries as ListedEntry[]) {
        if (e.type !== 'file') continue;
        files.push(treeEntry(e));
        if (files.length === opts.maxFiles) return { files: sortedByPath(files), complete: false };
      }
      cursor = listed.next_cursor ?? undefined;
      if (!cursor) return { files: sortedByPath(files), complete: true };
    }
    return { files: sortedByPath(files), complete: false };
  } catch (err) {
    if (isUnknownVersion(err)) throw unknownVersionError(opts.at, err);
    if (isMissingPath(err)) return { files: [], complete: true };
    throw err;
  }
}

/** A config file's side of a change: its size in bytes and its permission bits, as Platinum's diff names them. */
export interface ConfigFileSide {
  size: number;
  mode: number;
}

/** One config file that differs between two versions: its side at `from` and at `to`, null where that version holds no file at the path. */
export interface ConfigFileChange {
  path: string;
  from: ConfigFileSide | null;
  to: ConfigFileSide | null;
}

/** A diff side as a file side: null for no entry, a folder, a symlink or any other entry; 503 for a file with no size. */
function fileSide(side: VolumeDiffSide | null): ConfigFileSide | null {
  if (side?.type !== 'file') return null;
  if (!Number.isFinite(side.size) || side.size < 0) throw new DriveStorageError(503, 'Drive storage named a changed file with no size', 'diff_invalid');
  return { size: side.size, mode: side.mode };
}

/**
 * Every config file that differs between versions `from` and `to`, from
 * Platinum's diff ({@link volumeChangesBetween}: compared from the two
 * versions' indexes, no file is read). A path it does not name holds the same
 * entry at both versions. Files only: a side that is a folder, a symlink or
 * any other entry counts as no file, and a change with no file side (a folder
 * Platinum names) is skipped. A rename is two changes: its old path, which
 * `to` lacks, and its new path, which `from` lacks. Each page waits while
 * Platinum builds an index (`index_pending`), and stops with `signal`. Throws
 * `ConfigVersionInvalidError` naming `from` for an unknown version (every
 * caller reads both versions first), `diff_too_large` past `maxPages` pages
 * (default 10) of 10,000 changes, after the files of those pages, and 503
 * `diff_invalid` for a change it cannot read (a file side with no size, a
 * rename with no old path). A caller that stops iterating stops the paging.
 */
export async function* configFileChanges(cv: ConfigVolume, from: string, to: string, opts: { signal?: AbortSignal; maxPages?: number } = {}): AsyncGenerator<ConfigFileChange> {
  const changes = volumeChangesBetween(cv.volume, from, to, {
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.maxPages !== undefined ? { maxPages: opts.maxPages } : {}),
    eachPage: (call) => whileIndexPending(call, opts.signal),
  });
  try {
    for await (const change of changes) {
      if (change.status === 'renamed' && !change.old_path) throw new DriveStorageError(503, 'Drive storage named a rename with no old path', 'diff_invalid');
      const sides =
        change.status === 'renamed'
          ? [
              { path: change.old_path!, from: fileSide(change.before), to: null },
              { path: change.path, from: null, to: fileSide(change.after) },
            ]
          : [{ path: change.path, from: fileSide(change.before), to: fileSide(change.after) }];
      for (const file of sides) if (file.from || file.to) yield file;
    }
  } catch (err) {
    if (isUnknownVersion(err)) throw unknownVersionError(from, err);
    throw err;
  }
}

/** Versions, newest first: `limit` of them, older than `before` when given. */
export async function listConfigVersions(cv: ConfigVolume, opts: { limit?: number; before?: string } = {}): Promise<ConfigVolumeVersion[]> {
  const commits = await listVolumeCommits(cv.volume, opts.limit ?? 50, opts.before ? { before: opts.before } : {});
  return commits.map((c) => ({ id: c.id, created_at: c.created_at, author: c.on_behalf_of ?? null, message: c.message ?? null }));
}

/** Version `at` as a save answers it: its own author, message and time. One Platinum read. */
export async function configVersionAt(cv: ConfigVolume, at: string): Promise<ConfigVersion> {
  return listedVersion(await getVolumeCommit(cv.volume, at));
}

/** A version as Platinum lists it: its own author, message and time. */
function listedVersion(c: VolumeCommit): ConfigVersion {
  const said = c.on_behalf_of;
  return {
    id: c.id,
    author: said
      ? { kind: authorKindOf(said.kind), id: said.id, label: said.label }
      : { kind: 'system', id: null, label: 'Kortix' },
    message: c.message ?? '',
    created_at: c.created_at,
  };
}

/**
 * The files of version `at`, one listing page at a time (Platinum's pages of
 * up to 5,000 entries; a folder is an entry, never a file), for a reader that
 * stops early: the config git export stops past its caps. Each page waits
 * while Platinum builds an index, and stops with `signal` or its own 60 s
 * timeout. Ends at once when the version holds no file (`path_not_found`).
 * Throws `ConfigVersionInvalidError` for an unknown version. A caller that
 * stops iterating reads no further page.
 */
export async function* configTreePages(cv: ConfigVolume, at: string, signal?: AbortSignal): AsyncGenerator<ConfigTreeEntry[]> {
  let cursor: string | undefined;
  do {
    let page: { entries: VolumeEntry[]; next_cursor: string | null };
    try {
      page = await whileIndexPending(() => {
        const pageTimeout = AbortSignal.timeout(60_000);
        return listVolumeFilesPage(cv.volume, '/', { recursive: true, cursor, at, signal: signal ? AbortSignal.any([signal, pageTimeout]) : pageTimeout });
      }, signal);
    } catch (err) {
      if (isUnknownVersion(err)) throw unknownVersionError(at, err);
      if (isMissingPath(err)) return;
      throw err;
    }
    yield (page.entries as Array<VolumeEntry & { mode?: unknown }>)
      .filter((e) => e.type === 'file')
      .map((e) => ({ path: e.path.replace(/^\/+/, ''), type: 'file' as const, size: Number(e.size), ...(Number.isInteger(e.mode) ? { mode: (e.mode as number) & 0o777 } : {}) }));
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
}

/**
 * Move Postgres from `from` to the head a write landed. Another writer that
 * recorded first is not an error: reconcile. An update that throws on every
 * try throws: the write landed, but the API would still serve the old head.
 */
async function recordHead(cv: ConfigVolume, from: string | null, to: string): Promise<void> {
  cv.head = to;
  if (!cv.projectId) return;
  for (let attempt = 1; ; attempt++) {
    try {
      if (!(await moveConfigVolumeHead(cv.projectId, from, to))) await reconcileConfigHead(cv);
      return;
    } catch (err) {
      if (attempt >= HEAD_RECORD_TRIES) {
        cv.head = from;
        throw new DriveStorageError(
          503,
          `The config save landed on ${cv.volume.name} as ${to}, but recording its head failed; the next save reconciles it`,
          CONFIG_SAVE_MAY_HAVE_LANDED.headNotRecorded,
        );
      }
      logger.warn(`[config-volume] recording head ${to} of ${cv.volume.name} failed; trying again`, { error: failureText(err) });
    }
  }
}

interface PlannedFile {
  path: string;
  bytes: Uint8Array<ArrayBuffer>;
  size: number;
  blocks: string[];
  mode?: ConfigFileMode;
}

function planFiles(files: ConfigFileBytes[], blocks: Map<string, Uint8Array<ArrayBuffer>>): PlannedFile[] {
  const over = files.filter((f) => f.bytes.byteLength > CONFIG_FILE_MAX_BYTES).map((f) => f.path);
  if (over.length) throw new ConfigFileTooLargeError(over, CONFIG_FILE_MAX_BYTES);
  const badMode = files.find((f) => f.mode !== undefined && f.mode !== 0o644 && f.mode !== 0o755);
  if (badMode) throw new Error(`A config file's mode is 0o644 or 0o755, not 0o${badMode.mode!.toString(8)} (${badMode.path})`);
  return files.map((f) => {
    const bytes = new Uint8Array(f.bytes);
    const shas: string[] = [];
    for (let off = 0; off < bytes.byteLength; off += BLOCK_BYTES) {
      const block = bytes.subarray(off, Math.min(bytes.byteLength, off + BLOCK_BYTES));
      const sha = createHash('sha256').update(block).digest('hex');
      blocks.set(sha, block);
      shas.push(sha);
    }
    return { path: volumePath(f.path), bytes, size: bytes.byteLength, blocks: shas, ...(f.mode !== undefined ? { mode: f.mode } : {}) };
  });
}

/** A commit call whose outcome the client cannot know: a `503`, or the `404 upload not found` its retry answers after a 503. */
function isUnknownOutcome(err: unknown): boolean {
  return err instanceof DriveStorageError && (err.status === 503 || (err.status === 404 && err.code !== 'volume_not_found'));
}

/** What one upload saves: the files, the volume paths to remove, and the commit it must land on (`base_id`). */
interface StagedSave {
  files: PlannedFile[];
  removes: string[];
  base?: string;
}

/**
 * Plan the upload and send the blocks storage lacks; answers the upload id.
 * `on_behalf_of` and `message` ride in the plan, as Platinum PR #3899
 * defines (production ignores both until it ships). `removes` and `base_id`
 * ride in the plan when the save has them (plan task P2.3):
 * - a plan answer with no `removes` count (a Platinum that predates removals)
 *   is cancelled and throws {@link ConfigRemovesUnsupportedError};
 * - a plan answer that does not echo `base_id` (a Platinum that would not
 *   check it) is cancelled and throws {@link ConfigBaseUnsupportedError};
 * - `409 head_moved` (the head is not `base_id`; nothing staged) throws;
 * - `404 commit_not_found` (no commit of the volume is `base_id`) throws
 *   `ConfigVersionInvalidError` naming the base.
 * A plan Platinum answers 400 is sent once more with the plainest
 * attribution (a rule attribution.ts does not know yet must not fail the
 * save). A failed block cancels the upload: an open upload holds one of the
 * org's few upload slots until it lapses.
 */
async function stageUpload(
  cv: ConfigVolume,
  save: StagedSave,
  blocks: Map<string, Uint8Array<ArrayBuffer>>,
  said: VolumeAttribution,
): Promise<string> {
  const body = (s: VolumeAttribution) => ({
    files: save.files.map((f) => ({ path: f.path, size: f.size, blocks: f.blocks, ...(f.mode !== undefined ? { mode: f.mode } : {}) })),
    ...(save.removes.length ? { removes: save.removes } : {}),
    ...(save.base !== undefined ? { base_id: save.base } : {}),
    overwrite: true,
    ...s,
  });
  let plan: { upload_id: string; missing?: string[]; removes?: unknown; base_id?: unknown };
  try {
    plan = (await planVolumeUpload(cv.volume, body(said))) as typeof plan;
  } catch (err) {
    // The base names no commit of the volume (Platinum's `404 commit_not_found` on the plan).
    if (save.base !== undefined && isUnknownVersion(err)) throw unknownVersionError(save.base, err);
    const plain = plainAttribution(said);
    if (!(err instanceof DriveStorageError && err.status === 400) || JSON.stringify(plain) === JSON.stringify(said)) throw err;
    logger.warn(`[config-volume] Platinum refused the upload plan of ${cv.volume.name} (400 ${err.code ?? ''}); sending it with the plainest attribution`);
    plan = (await planVolumeUpload(cv.volume, body(plain))) as typeof plan;
  }
  const refusal =
    save.removes.length && typeof plan.removes !== 'number'
      ? new ConfigRemovesUnsupportedError(save.removes)
      : save.base !== undefined && plan.base_id !== save.base
        ? new ConfigBaseUnsupportedError(save.base)
        : null;
  if (refusal) {
    logger.error(`[config-volume] the upload plan of ${cv.volume.name} answered without ${refusal.code === 'removes_unsupported' ? 'a removes count' : 'the base_id echo'}; cancelled it, saved nothing`);
    await cancelVolumeUpload(cv.volume, plan.upload_id).catch(() => undefined);
    throw refusal;
  }
  try {
    const missing = [...new Set(plan.missing ?? [])];
    for (let i = 0; i < missing.length; i += BLOCK_CONCURRENCY) {
      await Promise.all(missing.slice(i, i + BLOCK_CONCURRENCY).map((sha) => putVolumeUploadBlock(cv.volume, plan.upload_id, sha, blocks.get(sha)!)));
    }
  } catch (err) {
    await cancelVolumeUpload(cv.volume, plan.upload_id).catch(() => undefined);
    throw err;
  }
  return plan.upload_id;
}

/**
 * The outcome of a commit whose first answer was unknown, from the same
 * commit call sent again on the same upload (with the same `base_id` when the
 * save has a base). Platinum answers a repeated call with the first call's
 * outcome: the commit it landed, or `409 head_moved` (thrown: nothing landed).
 * A call the first one never reached commits now. A `503` is sent again, up
 * to {@link COMMIT_CALLS} calls in all, 0.5 s and 1 s apart
 * ({@link COMMIT_REPEAT_WAITS_MS}). Any other answer does not say
 * (Platinum answers `404 not_found` for an upload that lapsed or was
 * cancelled, and for one whose record is gone, which may have landed): it
 * throws `config_save_unknown`, as does a third `503`. The upload is never
 * cancelled and planned again, and the head is never read to decide: the
 * first commit can land between that read and the cancel, and a later head
 * can hold another writer's change too.
 */
async function repeatCommit(cv: ConfigVolume, uploadId: string, base: string | undefined, first: DriveStorageError): Promise<unknown> {
  let last = first;
  for (let call = 2; call <= COMMIT_CALLS; call++) {
    await Bun.sleep(COMMIT_REPEAT_WAITS_MS[call - 2]!);
    try {
      return await commitVolumeUpload(cv.volume, uploadId, base !== undefined ? { base_id: base } : undefined);
    } catch (err) {
      if (isHeadMoved(err)) throw err;
      if (!(err instanceof DriveStorageError)) throw err;
      last = err;
      if (err.status !== 503) break;
    }
  }
  logger.error(`[config-volume] the outcome of a save on ${cv.volume.name} is unknown: its commit answered ${first.status}, its repeated call ${last.status} ${last.code ?? ''}`);
  throw new DriveStorageError(
    503,
    `The storage service did not say whether the config save on ${cv.volume.name} landed; the next write reconciles`,
    CONFIG_SAVE_MAY_HAVE_LANDED.unknown,
  );
}

/**
 * Upload the files as one commit; answers storage's commit answer (a 2xx
 * answer is final). The commit names `base_id` when the save has a base:
 * Platinum lands it only with that parent, on the head, and answers `409
 * head_moved` otherwise (thrown; nothing changed, the upload is released).
 * When the commit call's outcome is unknown (a `503`, or the `404 upload not
 * found` its retry answers), only the repeated commit call decides
 * ({@link repeatCommit}).
 */
async function commitFiles(cv: ConfigVolume, save: StagedSave, blocks: Map<string, Uint8Array<ArrayBuffer>>, said: VolumeAttribution): Promise<VolumeWriteCommit> {
  return commitStaged(cv, save, await stageUpload(cv, save, blocks, said));
}

/** The commit half of {@link commitFiles}, for an upload whose blocks are at the store. */
async function commitStaged(cv: ConfigVolume, save: Pick<StagedSave, 'base'>, uploadId: string): Promise<VolumeWriteCommit> {
  let raw: unknown;
  try {
    raw = await commitVolumeUpload(cv.volume, uploadId, save.base !== undefined ? { base_id: save.base } : undefined);
  } catch (err) {
    if (!isUnknownOutcome(err)) throw err;
    logger.warn(`[config-volume] a save on ${cv.volume.name} whose commit answered ${(err as DriveStorageError).status}: sending the same commit call again`);
    raw = await repeatCommit(cv, uploadId, save.base, err as DriveStorageError);
  }
  const commit = parseVolumeWriteCommit(raw);
  if (!commit) throw new DriveStorageError(503, `Platinum's answer to the config save on ${cv.volume.name} names no commit`, CONFIG_SAVE_MAY_HAVE_LANDED.unreadable);
  return commit;
}

/**
 * Save `files` (exact bytes) and `removes` as ONE version with `author` and
 * `message`.
 *
 * - Reconciles first (the write path's only head read), then checks `base`
 *   against Platinum's head: a different head answers `head_moved` and saves
 *   nothing. The base also rides to Platinum as `base_id` on the plan and the
 *   commit, so two API replicas that both pass this check cannot both land:
 *   Platinum's `409 head_moved` answers `head_moved` too, with
 *   `merge_pending: true` when Platinum says a merge job is about to move
 *   the head. A Platinum that does
 *   not echo `base_id` throws {@link ConfigBaseUnsupportedError}; one that
 *   answers `merged` to a commit with `base_id` throws `config_save_merged`.
 * - `removes` ride in the same commit. A Platinum without removals throws
 *   {@link ConfigRemovesUnsupportedError}; a remove of a path the head does
 *   not hold throws Platinum's `409 path_not_found`. Either saves nothing.
 * - `applied` names this save's own commit. Its `created_at` is the API's
 *   clock; the version list shows Platinum's time.
 * - A save that changes nothing makes a new version today: production
 *   Platinum answers `fast` with a new commit for bytes equal to the head.
 *   The `noop` branch (answer the head version as Platinum lists it) is for
 *   when Platinum sends `noop`, which plan task P2.3 asks for.
 * - A commit whose outcome is unknown is sent again on the same upload until
 *   Platinum says; one that stays unknown throws `config_save_unknown`. It is
 *   never decided by reading a later head, never cancelled and planned again.
 * - A plan whose `base_id` names no commit of the volume throws
 *   `ConfigVersionInvalidError`.
 * - A commit Platinum `queued` behind another write throws 409
 *   `config_save_queued`; the next save reconciles.
 * - A commit with no base that Platinum `merged` with another write is
 *   recorded at the merge head, with a warning.
 * - Throws `ConfigPathInvalidError` before any call for a path that names
 *   no file, {@link ConfigFileTooLargeError} for a file over
 *   {@link CONFIG_FILE_MAX_BYTES}, and `config_head_not_recorded` when the
 *   save landed but Postgres could not be moved to it.
 * - A file's `mode` (0o644 or 0o755) rides in the upload plan; without one
 *   Platinum writes 0o644.
 *
 * A save that throws a code of {@link CONFIG_SAVE_MAY_HAVE_LANDED} landed or
 * will land at Platinum; the next write reconciles, and a caller must not
 * send it again without a `base`.
 */
export async function saveConfigVersionBytes(
  cv: ConfigVolume,
  write: { files: ConfigFileBytes[]; removes?: string[]; base?: string; author: ConfigWrite['author']; message: string },
): Promise<ConfigWriteResult> {
  const removes = (write.removes ?? []).map(volumePath);
  if (!write.files.length && !removes.length) throw new Error('A config save names at least one file or one removal');
  const blocks = new Map<string, Uint8Array<ArrayBuffer>>();
  const files = planFiles(write.files, blocks);
  const head = await reconcileConfigHead(cv);
  if (write.base !== undefined && write.base !== head) return { status: 'head_moved' };
  return landSave(cv, write, head, () => commitFiles(cv, { files, removes, ...(write.base !== undefined ? { base: write.base } : {}) }, blocks, configAttribution(write.author, write.message)));
}

/** Run `commitSave` and record the head it leaves; `head` is the one read before it. */
async function landSave(
  cv: ConfigVolume,
  write: { base?: string; author: ConfigWrite['author']; message: string },
  head: string | null,
  commitSave: () => Promise<VolumeWriteCommit>,
): Promise<ConfigWriteResult> {
  let commit: VolumeWriteCommit;
  try {
    commit = await commitSave();
  } catch (err) {
    if (write.base !== undefined && isHeadMoved(err)) return { status: 'head_moved', ...(err instanceof DriveHeadMovedError && err.mergePending ? { merge_pending: true as const } : {}) };
    throw err;
  }
  switch (commit.outcome) {
    case 'queued':
      throw new DriveStorageError(409, `The config save ${commit.commit_id} on ${cv.volume.name} is queued behind another write`, CONFIG_SAVE_MAY_HAVE_LANDED.queued);
    case 'noop': {
      const at = commit.head_commit_id ?? commit.commit_id;
      if (head && at !== head) await recordHead(cv, head, at);
      return { status: 'applied', version: await configVersionAt(cv, at) };
    }
    case 'merged':
      if (write.base !== undefined) {
        // Platinum's contract: a commit that names base_id lands on it or answers head_moved, never merged.
        logger.error(`[config-volume] Platinum merged a save on ${cv.volume.name} that named base_id ${write.base}; the next write reconciles`);
        throw new DriveStorageError(503, `The storage service merged the config save ${commit.commit_id} on ${cv.volume.name} instead of checking its base`, CONFIG_SAVE_MAY_HAVE_LANDED.merged);
      }
      logger.warn(`[config-volume] a second writer wrote ${cv.volume.name} during a save with no base`);
      await recordHead(cv, head, commit.head_commit_id ?? (await platinumHead(cv.volume)) ?? commit.commit_id);
      break;
    case 'fast':
      await recordHead(cv, head, commit.commit_id);
      break;
  }
  return {
    status: 'applied',
    version: { id: commit.commit_id, author: write.author, message: write.message, created_at: new Date().toISOString() },
  };
}

/** A save whose bytes are at the store and that nobody sees yet. */
export interface StagedConfigSave {
  /** Land it on its base: `head_moved` when another write came first. Once. */
  commit(): Promise<ConfigWriteResult>;
  /** Give the upload back. Never throws. */
  cancel(): Promise<void>;
}

/**
 * The two halves of {@link saveConfigVersionBytes} apart, for a large save
 * that must land at one moment (the `config_one_tree` switch): this sends the
 * bytes, `commit()` makes the version. An upload the store holds lapses after
 * minutes: commit it at once.
 */
export async function stageConfigVersionBytes(
  cv: ConfigVolume,
  write: { files: ConfigFileBytes[]; base: string; author: ConfigWrite['author']; message: string },
): Promise<StagedConfigSave> {
  const blocks = new Map<string, Uint8Array<ArrayBuffer>>();
  const files = planFiles(write.files, blocks);
  const uploadId = await stageUpload(cv, { files, removes: [], base: write.base }, blocks, configAttribution(write.author, write.message));
  return {
    commit: async () => {
      const head = await reconcileConfigHead(cv);
      if (head !== write.base) return { status: 'head_moved' };
      return landSave(cv, write, head, () => commitStaged(cv, write, uploadId));
    },
    cancel: () => cancelVolumeUpload(cv.volume, uploadId).then(() => undefined, () => undefined),
  };
}

/**
 * Save text files as ONE version: {@link saveConfigVersionBytes} with each
 * file's UTF-8 bytes (a leading byte order mark in the text is written as
 * `EF BB BF`). Text cannot carry bytes that are not valid UTF-8: a caller
 * that needs exact bytes uses {@link saveConfigVersionBytes} and
 * {@link readConfigFileBytes}. `removes` ride in the same commit.
 */
export async function saveConfigVersion(cv: ConfigVolume, write: ConfigWrite): Promise<ConfigWriteResult> {
  const encoder = new TextEncoder();
  return saveConfigVersionBytes(cv, {
    files: write.files.map((f) => ({ path: f.path, bytes: encoder.encode(f.content) })),
    removes: write.removes,
    ...(write.base !== undefined ? { base: write.base } : {}),
    author: write.author,
    message: write.message,
  });
}

/**
 * Restore the whole config to version `to`: a new version whose files are
 * those of `to`, with `author` and `message`. Reconciles first. Answers the
 * new head. Throws `ConfigVersionInvalidError` for a version Platinum does not know.
 */
export async function restoreConfigVersion(cv: ConfigVolume, to: string, author: ConfigWrite['author'], message: string): Promise<string> {
  const head = await reconcileConfigHead(cv);
  let commit: VolumeCommit | undefined;
  try {
    commit = await restoreVolume(cv.volume, to, configAttribution(author, message));
  } catch (err) {
    if (isUnknownVersion(err)) throw unknownVersionError(to, err);
    throw err;
  }
  const landed = commit?.id ?? (await platinumHead(cv.volume));
  if (!landed) throw new DriveStorageError(503, `The restore of ${cv.volume.name} left it with no head`, 'config_restore_no_head');
  await recordHead(cv, head, landed);
  return landed;
}
