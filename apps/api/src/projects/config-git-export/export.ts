/**
 * The git export of config volumes (Config Volume Plan P7.1): every version
 * of a workspace's config volume becomes one commit in its git repository,
 * with the version's author and message. Git turns into an optional one-way
 * export: a workspace that turns `config_volume` off again finds its latest
 * config there.
 *
 * Which projects: flag `config_volume` on, a servable volume head, a git
 * remote, and a project that is not archived. Target: a managed
 * repository's default branch; the account's own repository's branch
 * `kortix`, created from the default branch, or as a root commit when the
 * default branch is missing (an empty repository included). One commit per version, oldest unexported
 * first, at most {@link VERSIONS_PER_PROJECT} per project per tick, pushed
 * together with one lease on the tip read.
 *
 * The rule: the export never removes or replaces a branch path that the
 * volume never held. "Held" is the path index (`config_version_paths`, which
 * the import and every save fill with each path they write or remove) for
 * this version or an earlier one; never the workspace's `manifest_path`.
 *
 * What a commit holds: the version's config files as exact bytes, and the
 * removal of paths the version no longer holds and the volume held. A
 * version whose parent is the last exported version, on a branch whose
 * config nobody changed since that export, writes only the paths the volume
 * says it changed. Platinum's diff names every changed entry, and a folder
 * as an entry of its own (a new or removed folder, one whose mode changed, a
 * file that became a folder). A changed path the version no longer holds
 * (`path_not_found`, or `not_a_directory`: a parent folder of the path is a
 * file now) removes the file there, or every file under it (a removed
 * folder). A changed path that is a folder at the version (`not_a_file`)
 * removes at most a file at exactly that path (a file that became a folder),
 * never a file under it. Any other version (the first export, a gap, a
 * branch whose config or held paths a push changed after the last export, a
 * diff of more than {@link CONFIG_EXPORT_MAX_FILES} paths or of more entries
 * than the diff reader follows: `diff_too_large`) writes every file it holds and removes a
 * path the parent commit holds and the version does not. Either way only a
 * path the volume held is removed: a person's own file on the branch stays,
 * also under a folder the volume removed. App source and memory
 * (`isContentPath`) are never written or removed. With one tree
 * (`config_one_tree`) app source is written, and a file the repository
 * ignores or one that adds a secret stays out (tree-files.ts).
 *
 * A file of the version at a path where the branch holds a folder (with a
 * file the commit does not remove) is left out: git would replace the folder
 * and drop every file under it. So is a file under a path where the branch
 * holds a file, a symlink or a gitlink the commit does not remove (a folder
 * of the version over an entry the volume never held): git would replace
 * that entry. The branch entry stays, and the run is `ok` with
 * `path_skipped` (the log names how many, never which). An entry the volume
 * held is removed, and the folder takes its place. After each build, a
 * check compares the built tree with its parent: every path that differs is
 * a write of the version or a removal of a path the volume held. Any other
 * difference (a file git dropped under a written folder, a removal the
 * volume never held) fails the run with `git_failed`, and nothing is pushed.
 *
 * Bounds: a version exports at most {@link CONFIG_EXPORT_MAX_FILES} files and
 * {@link CONFIG_EXPORT_MAX_BYTES} bytes. A whole tree is listed in pages and
 * checked against both caps before any file is read; every read adds its
 * bytes, and the reads stop once they pass the cap (a listing that names no
 * size, or a version exported from its changed paths). A version over a cap
 * is never exported: with a newer version pending, the run goes on with the
 * newest alone, as one whole tree; else it is `failed` at once with
 * `version_too_large`, and a new head retries. One project's run stops at
 * its deadline ({@link CONFIG_EXPORT_RUN_MS}; `deadline_exceeded`, retried
 * with backoff): no version starts after it, and every Platinum call that
 * reads a version stops then, one in flight too. The version walk at the
 * run's start keeps its own 20 s timeout per page, a git call its own 30 s
 * timeout; the commits built before the deadline are pushed. The run lets
 * other work run between listing pages.
 *
 * On the git side, no step lists the branch or a push whole, however large.
 * A path is looked up as one entry (`ls-tree` without `-r`): the paths a
 * version writes, the paths it removed or turned into a folder, and the held
 * paths it may remove. A branch folder at a written path is read only up to
 * its first file the commit keeps. The drift check reads a push's changed
 * paths up to the first config path or held path, and at most
 * {@link CONFIG_DRIFT_SCAN_PATHS}; past that, it looks up the config paths by
 * name and the held paths at both commits. Every listing and comparison is read as a
 * stream: no cap on git's output, one record at most 10 MiB, 30 s per git
 * call. What a commit lists grows only with what it writes and removes:
 * removals come from the path index, not from the branch.
 *
 * A path of the version that git cannot keep (`isExportablePath`: `..`,
 * `.git` and its NTFS and HFS+ aliases) is left out before it is read: never
 * written, and never removed while the version holds it. The rest of the
 * version is exported; a check of each built tree counts a write git did not
 * keep. The run is `ok` with `path_skipped` while the newest exported version
 * holds such a path: the code describes the head, not one run. From a write
 * git dropped or left out, the code describes only that run (the log names
 * how many, never which): a later run counts again. A whole tree counts its own
 * paths. A version exported from its changed paths keeps its parent's count
 * while its diff names no such path. A run starts from 0 when the row is
 * `ok` without the code and names the commit that is still the branch's
 * last export; a new branch or repository counts again. When none of these
 * gives the count, one listing of the newest exported version counts it,
 * before the push, and only of a version the volume lists. The count only
 * feeds the status: when it stays unknown (the listing fails, or the volume
 * does not list the version), the push goes on and the row keeps its code.
 * A row left without the code then names no commit, so the next run counts
 * again. A failed listing logs the error's name.
 *
 * What was exported is read from git itself: the newest commit on the
 * branch's first-parent line, by the export's author, with a
 * `Kortix-Config-Version` trailer. A trailer naming a version the volume does
 * not list (the newest 200) exports the head alone, as one whole tree, or
 * nothing when the volume holds only its creation commit.
 * `kortix.config_git_exports` is the status and the schedule, so a lost row
 * never exports a version twice.
 *
 * The default branch's workspace validator: a parent manifest that declares
 * `config_validator`, or a version whose manifest declares one, pushes
 * nothing (`failed`, `validator_present`) until a new head lands. Every file
 * a reader could take as the manifest counts: the `manifest_path` candidates
 * and the root `kortix.yaml` / `kortix.yml`. A file that does not parse and
 * names `config_validator` anywhere in its text pushes nothing too (`failed`,
 * `manifest_unreadable`): the export cannot tell whether it declares one. A
 * manifest read that fails for any other reason than a missing file fails
 * the run (`git_failed`). A person's reviewed git change owns that policy;
 * the export cannot run the validator.
 * The own repository's `kortix` branch is not checked.
 *
 * Pause (P7.2, `config-git-export/settings.ts`): a project whose row has
 * `paused_at` is never looked at; resuming clears it and makes the project due.
 *
 * Schedule: never-seen projects first, then the one whose next attempt (or,
 * with none, last look) is oldest; every look writes the row, so a project
 * the job just looked at goes to the back. A failed run waits 1, 2, 4, …
 * minutes, at most 60, and turns `failed` after 24 h of failures; a new
 * volume head retries a failed project. A tip that moved under the push is
 * tried again at the next tick. A skip (`flag_off`, `no_head`, `no_remote`,
 * `archived`) is looked at again after 10, 20, 40, then every 60 minutes;
 * a head change does not shorten that. A switch of `config_volume` does:
 * on, the workspace is due at once (`makeConfigExportDue`); off, the switch
 * itself sends git every change first (projects/config-switch/off.ts).
 *
 * The first export to a branch (no commit on it names a version) starts
 * after the volume's newest import: the import copied the branch's config,
 * so older versions never reach it. A run that throws writes a failure
 * row with its backoff. One project's failure never stops another's.
 */
import type { ConfigAuthor } from '@kortix/api-contract';
import { configGitExports, configVolumes, repoSyncLinks } from '@kortix/db';
import { and, asc, eq, isNotNull, isNull, lte, ne, not, notExists, or, sql } from 'drizzle-orm';
import { DriveStorageError, listVolumeCommits, volumeCommitChangedPaths, type VolumeCommit } from '../../drives/volumes';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
import { errorSqlstate, failureNames } from '../../shared/error-cause';
import { mapWithConcurrency } from '../../shared/map-with-concurrency';
import { projectsView } from '../../workspaces/rows';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { configPathsByName, isContentPath, isRuntimeConfigPath, type ConfigPathRules } from '../config-source/config-paths';
import { configVolumeFlag } from '../config-source';
import { gitAuthorName, gitManifestValidator, type ManifestValidator } from '../config-source/git';
import type { ConfigTreeEntry } from '../config-source/types';
import { servableVolumeHead } from '../config-source/volume';
import { authorKindOf, configTreePages, findConfigVolume, readConfigFileBytes, statConfigFileMode, type ConfigVolume } from '../config-volume';
import { CONFIG_IMPORT_AUTHOR } from '../config-volume/import';
import { indexedPaths, versionRecords, type ConfigPathChange } from '../config-volume/paths';
import { unfinishedSwitch } from '../one-tree/intent';
import { RepoFileNotFoundError } from '../git/files';
import type { GitBackedProject } from '../git/types';
import { getProjectGitConnection, getProjectGitRemote, withProjectGitAuth } from '../lib/git';
import type { ProjectRow } from '../lib/serializers';
import { isAncestor } from '../repo-sync/git';
import { findSyncLink } from '../repo-sync/store';
import { isUndoneMove, notConfigMessages, undecidedMove } from './undone-moves';
import { withoutPrivateFiles } from './tree-files';
import {
  CONFIG_VERSION_TRAILER,
  ConfigExportError,
  buildExportCommit,
  changedPathsBetween,
  entriesAt,
  isExportablePath,
  isFileEntry,
  openExportTarget,
  pathsDiffer,
  pathsUnder,
  pushExport,
  type ConfigExportErrorCode,
  type ExportFile,
  type ExportTarget,
} from './writer';

/** Projects one tick looks at, at most. */
export const PROJECTS_PER_TICK = 10;
/** Projects exported at once within a tick. */
const PROJECT_CONCURRENCY = 2;
/** Versions one project exports per tick, at most. */
export const VERSIONS_PER_PROJECT = 20;
/** Volume files read at once for one version. */
const FILE_CONCURRENCY = 4;
/** The version walk back to the last exported version: pages of 50, newest first, at most 4 pages (200 versions). */
const WALK_PAGE = 50;
const WALK_PAGES = 4;
/** The branch an account's own repository receives the export on. */
export const OWN_REPO_BRANCH = 'kortix';

const MINUTE_MS = 60_000;
/**
 * The most files one version may hold to be exported: 5,000. Ten times the
 * paths one save may change (500), and one listing page of Platinum's. At
 * 100 ms a read, {@link FILE_CONCURRENCY} at a time, 5,000 reads take about
 * 2 minutes: inside {@link CONFIG_EXPORT_RUN_MS}. The import counts no files
 * (its batch script takes a tree of any file count), so a tree it took can
 * be over this cap.
 */
export const CONFIG_EXPORT_MAX_FILES = 5_000;

/** The workspace's `config_one_tree` (One Tree Plan P1): app source is on the volume, and only `memory/` is content. */
type TreeRules = Pick<ConfigPathRules, 'oneTree'>;

/** The files one version exports at most with one tree: a whole repository, not its config alone. {@link CONFIG_EXPORT_MAX_BYTES} still bounds the memory. */
export const CONFIG_EXPORT_TREE_MAX_FILES = 20_000;
const maxFilesOf = (tree: TreeRules) => (tree.oneTree ? CONFIG_EXPORT_TREE_MAX_FILES : CONFIG_EXPORT_MAX_FILES);
/**
 * The most bytes of files one version may hold to be exported: 100 MiB, the
 * largest config tree the import takes from git (plan decision D4,
 * `CONFIG_IMPORT_TREE_MAX_BYTES`), so no tree the import took is over it in
 * bytes. That holds for bytes only: a tree the import took can be over
 * {@link CONFIG_EXPORT_MAX_FILES}, and saves can grow a tree past either
 * cap. A version over a cap is never exported (`version_too_large`). It
 * bounds what one run holds in memory; two projects export at once.
 */
export const CONFIG_EXPORT_MAX_BYTES = 100 * 1024 * 1024;
/** How long one project's run may read and build commits: 5 minutes. The worker runs one tick after another, so a slow run delays every project. */
export const CONFIG_EXPORT_RUN_MS = 5 * MINUTE_MS;
/**
 * The most changed paths the drift check reads of a push: 10,000, the entries
 * the diff reader follows (10 pages of 1,000). It stops at the first config
 * path or held path. Past this bound it reads no more of the push and
 * compares only the config paths and the held paths, at the last export
 * commit and at the parent ({@link configPathsChanged}): one `ls-tree` entry
 * per path per commit, at most 18 config paths (each fixed folder is one
 * entry, its tree) and the held paths outside them, whatever the push's size.
 * Only a change there sends the next version to one whole tree (at most
 * {@link CONFIG_EXPORT_MAX_FILES} files).
 */
export const CONFIG_DRIFT_SCAN_PATHS = 10_000;
/** The first wait after a skip; it doubles per skip in a row up to the cap. */
const SKIP_FIRST_MINUTES = 10;
/** The longest wait between two retries, or two looks at a skipped project. */
const BACKOFF_CAP_MINUTES = 60;
/** Failing this long turns the status `failed`. */
const FAILED_AFTER_MS = 24 * 60 * MINUTE_MS;

export type ConfigExportStatus = 'ok' | 'retrying' | 'failed' | 'skipped';
export type ConfigExportSkip = 'flag_off' | 'no_head' | 'no_remote' | 'archived';
/** The code of an `ok` run whose newest exported version holds a path git cannot keep, or whose write git dropped or the export left out (the log names how many, never which). */
export const PATH_SKIPPED = 'path_skipped';

/** The clock of a run's deadline, in milliseconds. */
let clock: () => number = () => performance.now();
/** For tests: the clock of a run's deadline (a fake clock); null restores the real one. */
export function setConfigExportClock(now: (() => number) | null): void {
  clock = now ?? (() => performance.now());
}

const deadlineExceeded = () => new ConfigExportError('deadline_exceeded', 'The export run passed its deadline');

/**
 * One run's deadline, {@link CONFIG_EXPORT_RUN_MS} after its start on
 * {@link clock}. `signal` aborts when a timer of that length fires, or at the
 * first `check()` past it: every Platinum call that reads a version takes
 * it, so a call in flight stops then too. `check()` throws
 * `deadline_exceeded` once it has aborted. `stop()` clears the timer.
 */
interface Deadline {
  signal: AbortSignal;
  check(): void;
  stop(): void;
}

function startDeadline(): Deadline {
  const at = clock() + CONFIG_EXPORT_RUN_MS;
  const controller = new AbortController();
  const expire = () => controller.abort(deadlineExceeded());
  const timer = setTimeout(expire, CONFIG_EXPORT_RUN_MS);
  return {
    signal: controller.signal,
    check() {
      if (clock() >= at) expire();
      if (controller.signal.aborted) throw deadlineExceeded();
    },
    stop: () => clearTimeout(timer),
  };
}

const tooLarge = () =>
  new ConfigExportError('version_too_large', `The version holds more than ${CONFIG_EXPORT_MAX_FILES} files or ${CONFIG_EXPORT_MAX_BYTES} bytes, more than one version may export`);

/** The wait after the `attempt`-th failure in a row: 1, 2, 4, … minutes, at most 60. */
export function backoffMs(attempt: number): number {
  return Math.min(2 ** Math.max(0, attempt - 1), BACKOFF_CAP_MINUTES) * MINUTE_MS;
}

/** The wait after the `skip`-th skip in a row: 10, 20, 40, then 60 minutes. */
export function skipWaitMs(skip: number): number {
  return Math.min(SKIP_FIRST_MINUTES * 2 ** Math.max(0, skip - 1), BACKOFF_CAP_MINUTES) * MINUTE_MS;
}

/** How long a project has been failing at its `attempts`-th failure in a row: the waits before it. */
export function failingForMs(attempts: number): number {
  let total = 0;
  for (let attempt = 1; attempt < attempts; attempt++) total += backoffMs(attempt);
  return total;
}

interface Candidate {
  projectId: string;
  head: string;
  /** The row's status before this look; null for a project never looked at. */
  status: ConfigExportStatus | null;
  attempts: number;
  /** The row's code before this look. */
  lastErrorCode: string | null;
  /** The commit the row names as git's last export; null when it names none. */
  lastCommitSha: string | null;
}

/**
 * The projects with a volume head the export has not covered, whose next
 * attempt has come; a `failed` one only when its head moved since it failed;
 * never an archived project. One query, at most `limit` rows: never-seen
 * projects first, then the oldest `COALESCE(next_attempt_at, updated_at)`.
 */
async function selectCandidates(now: Date, limit: number): Promise<Candidate[]> {
  const e = configGitExports;
  const v = configVolumes;
  const p = projectsView;
  const rows = await db
    .select({ projectId: v.projectId, head: v.headVersionId, status: e.status, attempts: e.attempts, lastErrorCode: e.lastErrorCode, lastCommitSha: e.lastCommitSha })
    .from(v)
    .innerJoin(p, eq(p.projectId, v.projectId))
    .leftJoin(e, eq(e.projectId, v.projectId))
    .where(
      and(
        ne(p.status, 'archived'),
        isNotNull(v.headVersionId),
        // With GitHub sync on, the sync writes the config to git (projects/repo-sync); one writer per branch.
        notExists(db.select({ one: sql`1` }).from(repoSyncLinks).where(and(eq(repoSyncLinks.projectId, v.projectId), repoSyncLinks.enabled))),
        // A switch to one tree that has not stored its flag: its files may be on the volume, and go again when it fails.
        not(unfinishedSwitch(v.projectId)),
        // A paused export (P7.2) is never looked at: no run, no row write, until a person resumes it.
        isNull(e.pausedAt),
        sql`${v.headVersionId} IS DISTINCT FROM ${e.lastVersionId}`,
        or(isNull(e.nextAttemptAt), lte(e.nextAttemptAt, now)),
        sql`(${e.status} IS DISTINCT FROM 'failed' OR ${v.headVersionId} IS DISTINCT FROM ${e.failedHeadVersionId})`,
      ),
    )
    .orderBy(sql`(${e.projectId} IS NOT NULL) ASC`, sql`COALESCE(${e.nextAttemptAt}, ${e.updatedAt}) ASC`, asc(v.projectId))
    .limit(limit);
  return rows.map((row) => ({
    projectId: row.projectId,
    head: row.head!,
    status: (row.status as ConfigExportStatus | null) ?? null,
    attempts: row.attempts ?? 0,
    lastErrorCode: row.lastErrorCode ?? null,
    lastCommitSha: row.lastCommitSha ?? null,
  }));
}

type StatusWrite = Partial<Omit<typeof configGitExports.$inferInsert, 'projectId' | 'updatedAt'>> & { status: ConfigExportStatus };

/** Insert or update the project's status row. A project deleted meanwhile (`23503`) writes nothing. */
async function writeStatus(projectId: string, set: StatusWrite, now: Date): Promise<void> {
  try {
    await db
      .insert(configGitExports)
      .values({ projectId, ...set, updatedAt: now })
      .onConflictDoUpdate({ target: configGitExports.projectId, set: { ...set, updatedAt: now } });
  } catch (err) {
    if (errorSqlstate(err) === '23503') return;
    throw err;
  }
}

interface Unexported {
  /** The versions to export, oldest first; the volume's creation commit (no parent, no file) is never one. */
  pending: VolumeCommit[];
  /** The walk found the last exported version. */
  anchored: boolean;
  /** Every version id the walk listed, newest first. */
  listed: string[];
}

/** A version the config import wrote (`CONFIG_IMPORT_AUTHOR`): it holds git's config at the commit its message names. */
const isImportVersion = (commit: VolumeCommit) => commit.on_behalf_of?.kind === CONFIG_IMPORT_AUTHOR.kind && commit.on_behalf_of.id === CONFIG_IMPORT_AUTHOR.id;

/**
 * The versions after the last exported one, oldest first. With none exported
 * to the branch yet (`exported` null), the versions after the newest import:
 * the import copied the branch's config, so the versions before it, older
 * copies included, never reach the branch. A volume with no import in the
 * walk exports every version it lists.
 */
async function unexportedVersions(cv: ConfigVolume, exported: string | null): Promise<Unexported> {
  const newer: VolumeCommit[] = [];
  let anchored = false;
  let imported = false;
  let before: string | undefined;
  for (let page = 0; page < WALK_PAGES && !anchored && !imported; page++) {
    const listed = await listVolumeCommits(cv.volume, WALK_PAGE, before ? { before } : {});
    for (const commit of listed) {
      if (commit.id === exported) {
        anchored = true;
        break;
      }
      if (exported === null && isImportVersion(commit)) {
        imported = true;
        break;
      }
      newer.push(commit);
    }
    if (listed.length < WALK_PAGE) break;
    before = listed.at(-1)!.id;
  }
  const listed = newer.map((commit) => commit.id);
  // A trailer naming a version the volume does not list: export the head alone (a whole tree), not every listed version.
  const wanted = exported !== null && !anchored ? newer.slice(0, 1) : newer;
  return { pending: wanted.reverse().filter((commit) => commit.parent_id), anchored, listed };
}

const gitMode = (bits: number | null | undefined): ExportFile['mode'] => ((bits ?? 0) & 0o111 ? '100755' : '100644');

/** Platinum's answer to a read of a folder (or a link): an entry that is not a regular file. */
const isNotAFile = (err: unknown) => err instanceof DriveStorageError && err.status === 409 && err.code === 'not_a_file';
/** Platinum's file-system answer to a read under a file (a folder that became a file): no entry there. */
const isNotADirectory = (err: unknown) => err instanceof DriveStorageError && err.status === 409 && err.code === 'not_a_directory';

/**
 * What version `at` holds at `path`: the file with its mode (the listing's,
 * else Platinum's stat); `gone` when it holds nothing there (Platinum's
 * `path_not_found`, or `409 not_a_directory` for a path under a file);
 * `not_a_file` when it holds a folder there (`409 not_a_file`). Both calls
 * stop with `signal`.
 */
async function readExportFile(cv: ConfigVolume, path: string, at: string, signal: AbortSignal, listedMode?: number): Promise<ExportFile | 'gone' | 'not_a_file'> {
  let bytes: Uint8Array;
  try {
    bytes = await readConfigFileBytes(cv, path, { at, signal });
  } catch (err) {
    if (err instanceof RepoFileNotFoundError || isNotADirectory(err)) return 'gone';
    if (isNotAFile(err)) return 'not_a_file';
    throw err;
  }
  const mode = listedMode ?? (await statConfigFileMode(cv, path, at, signal));
  return { path, bytes, mode: gitMode(mode) };
}

const isFile = (read: ExportFile | 'gone' | 'not_a_file'): read is ExportFile => typeof read !== 'string';

/** One version's commit content: the files to write, the exact paths to remove, and what it holds that git cannot keep. */
interface VersionChange {
  writes: ExportFile[];
  deletes: string[];
  /** The path index the removals were chosen from (the paths the volume held up to this version); empty when it was not read (no parent, or nothing there to remove). */
  held: ReadonlySet<string>;
  /**
   * The paths git cannot keep that the version holds: counted on a whole
   * tree; `carried` when its diff names none (its parent's count stands);
   * null when its diff names one (added or removed: a listing decides).
   */
  unkeepable: number | 'carried' | null;
  /** Read as one whole tree, not from what the version changed. */
  whole?: true;
}

/** A version that changes nothing in git: its commit names it, so the next run starts after it. */
const NOTHING: VersionChange = { writes: [], deletes: [], held: new Set(), unkeepable: 'carried' };

/** The path index up to the version being exported, read on first use. */
type HeldAt = () => Promise<ReadonlySet<string>>;

/** Byte order of the UTF-8 paths, as git lists a tree. */
const byPathBytes = (a: { path: string }, b: { path: string }) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path));

/**
 * The files of version `at`, listed page by page: `version_too_large` as
 * soon as the listing names more than {@link CONFIG_EXPORT_MAX_FILES} files
 * or {@link CONFIG_EXPORT_MAX_BYTES} bytes, before any file is read (a file
 * listed with no size counts when it is read). Stops at the run's deadline (a
 * page in flight too), and lets other work run between two pages.
 */
async function configFilesWithin(cv: ConfigVolume, at: string, deadline: Deadline, tree: TreeRules): Promise<ConfigTreeEntry[]> {
  const files: ConfigTreeEntry[] = [];
  let bytes = 0;
  deadline.check();
  for await (const page of configTreePages(cv, at, deadline.signal)) {
    for (const entry of page) {
      files.push(entry);
      if (Number.isFinite(entry.size)) bytes += entry.size!;
    }
    // Leaving the loop stops the listing: no further page is read.
    if (files.length > maxFilesOf(tree) || bytes > CONFIG_EXPORT_MAX_BYTES) throw tooLarge();
    await new Promise<void>((resolve) => setImmediate(resolve));
    deadline.check();
  }
  return files.sort(byPathBytes);
}

/**
 * Read `entries` at version `at`, {@link FILE_CONCURRENCY} at a time. The
 * reads stop with `version_too_large` once the bytes read pass
 * {@link CONFIG_EXPORT_MAX_BYTES} (those in flight end first), and with
 * `deadline_exceeded` once the run's time is up (those in flight stop too).
 */
async function readWithin(
  cv: ConfigVolume,
  at: string,
  entries: ReadonlyArray<{ path: string; mode?: number }>,
  deadline: Deadline,
): Promise<Array<ExportFile | 'gone' | 'not_a_file'>> {
  let bytes = 0;
  return mapWithConcurrency(entries, FILE_CONCURRENCY, async (entry) => {
    deadline.check();
    const read = await readExportFile(cv, entry.path, at, deadline.signal, entry.mode);
    if (isFile(read) && (bytes += read.bytes.byteLength) > CONFIG_EXPORT_MAX_BYTES) throw tooLarge();
    return read;
  });
}

/** Platinum's diff names more entries than {@link volumeCommitChangedPaths} follows (10 pages of 1,000). */
const isDiffTooLarge = (err: unknown) => err instanceof DriveStorageError && err.code === 'diff_too_large';

/**
 * A version whose parent was exported: the paths Platinum's diff names
 * (files, and folders as their own entries), read at the version.
 * - A file: written.
 * - Gone (`path_not_found`): the file at that path in `parent` is removed;
 *   when it is a folder there (a removed folder), every file under it that
 *   the volume held.
 * - A folder now (`not_a_file`): at most the file at exactly that path is
 *   removed (a file that became a folder), never a file under it: the folder
 *   still holds them.
 * The parent is never listed under a path: one lookup of exactly the gone
 * and folder paths, then one of the held paths under each removed folder
 * (`entriesAt`). So a large branch folder costs one entry, never its files.
 * Only a path the volume held is removed (the path index up to this
 * version, read only when the parent holds something to remove): a file a
 * push added under a removed folder stays. A path git cannot keep is left
 * out before it is read; app source and memory are never touched, also
 * under a removed folder. A diff that names more paths than one version may
 * export, or more entries than the diff reader follows (`diff_too_large`), is
 * read as one whole tree, within the caps.
 */
async function changedSinceParent(cv: ConfigVolume, at: string, target: ExportTarget, parent: string | null, heldAt: HeldAt, deadline: Deadline, tree: TreeRules): Promise<VersionChange> {
  let diff: string[];
  try {
    diff = await volumeCommitChangedPaths(cv.volume, at, { signal: deadline.signal });
  } catch (err) {
    if (isDiffTooLarge(err)) return wholeVersion(cv, at, target, parent, heldAt, deadline, tree);
    throw err;
  }
  const changed = diff.filter((path) => !isContentPath(path, tree));
  const paths = changed.filter(isExportablePath);
  if (paths.length > maxFilesOf(tree)) return wholeVersion(cv, at, target, parent, heldAt, deadline, tree);
  const read = await readWithin(cv, at, paths.map((path) => ({ path })), deadline);
  const gone = paths.filter((_, i) => read[i] === 'gone');
  const folders = paths.filter((_, i) => read[i] === 'not_a_file');
  const there = await entriesAt(target, parent, [...gone, ...folders]);
  // A file at a gone path, or at a path that is a folder now (a file that became a folder), goes.
  const files = [...gone, ...folders].filter((path) => isFileEntry(there.get(path)));
  // A removed folder: the held paths under it, each looked up at the parent.
  const removedFolders = gone.filter((path) => there.get(path)?.type === 'tree');
  const held = files.length > 0 || removedFolders.length > 0 ? await heldAt() : new Set<string>();
  const under = [...pathsUnder(held, removedFolders)];
  const inside = await entriesAt(target, parent, under);
  const removed = new Set([...files, ...under.filter((path) => isFileEntry(inside.get(path)))]);
  return {
    writes: read.filter(isFile),
    deletes: [...removed].filter((path) => held.has(path) && !isContentPath(path, tree)),
    held,
    unkeepable: paths.length < changed.length ? null : 'carried',
  };
}

/**
 * Any other version: every file it holds; and a path of the parent commit is
 * removed only when the version does not hold it and the volume held it
 * (`held`: the path index up to this version). Never from `manifest_path`.
 * The parent is never listed whole: each held path the version lacks is
 * looked up there (`entriesAt`), and a file or a symlink there goes. A path
 * git cannot keep is left out before it is read, and a parent's copy of it
 * stays while the version holds it (git on Linux keeps HFS+ aliases). Within
 * the caps and the deadline ({@link configFilesWithin}, {@link readWithin}).
 */
async function wholeVersion(cv: ConfigVolume, at: string, target: ExportTarget, parent: string | null, heldAt: HeldAt, deadline: Deadline, tree: TreeRules): Promise<VersionChange> {
  const listed = (await configFilesWithin(cv, at, deadline, tree)).filter((entry) => !isContentPath(entry.path, tree));
  const kept = listed.filter((entry) => isExportablePath(entry.path));
  const read = await readWithin(cv, at, kept, deadline);
  const holds = new Set(listed.map((entry) => entry.path));
  const held = parent ? await heldAt() : new Set<string>();
  const lacks = [...held].filter((path) => !holds.has(path) && !isContentPath(path, tree));
  const there = await entriesAt(target, parent, lacks);
  return { writes: read.filter(isFile), deletes: lacks.filter((path) => there.get(path)?.type === 'blob'), held, unkeepable: listed.length - kept.length, whole: true };
}

/**
 * The config paths git cannot keep that version `at` holds: one listing,
 * within the caps and the deadline. Null when the listing fails or stops:
 * the count only feeds the status, so it never stops the export. The log
 * names the error.
 */
async function countUnkeepable(projectId: string, cv: ConfigVolume, at: string, deadline: Deadline, tree: TreeRules): Promise<number | null> {
  try {
    return (await configFilesWithin(cv, at, deadline, tree)).filter((entry) => !isContentPath(entry.path, tree) && !isExportablePath(entry.path)).length;
  } catch (err) {
    logger.warn(`[config-git-export] project ${projectId}: counting the paths git cannot keep in version ${at} failed; the status keeps its code`, {
      error: failureNames(err),
    });
    return null;
  }
}

/** Who made the version: the path index first (production Platinum stores no author), then Platinum's own, then Kortix. */
export function versionAuthor(commit: VolumeCommit, record: ConfigPathChange | undefined): ConfigAuthor {
  if (record) return record.author;
  const said = commit.on_behalf_of;
  return said ? { kind: authorKindOf(said.kind), id: said.id, label: said.label } : { kind: 'system', id: null, label: 'Kortix' };
}

/**
 * The commit message: the version's message, then the trailer that names the
 * version, and the `Kortix-Actor` / `Kortix-Session` trailers
 * `configCommitMessage` writes, from the version's author (a person's user
 * id; an agent's session id).
 */
export function exportMessage(versionId: string, author: ConfigAuthor, message: string): string {
  const body = message.trim() || `Config version ${versionId}`;
  const actor = author.kind === 'person' ? author.id || 'none' : 'none';
  const session = author.kind === 'agent' ? author.id || 'none' : 'none';
  return `${body}\n\n${CONFIG_VERSION_TRAILER}: ${versionId}\nKortix-Actor: ${actor}\nKortix-Session: ${session}`;
}

/** The error code of a failure: an export error's own; a volume read's `volume_unavailable`; anything else `git_failed`. */
function errorCode(err: unknown): ConfigExportErrorCode {
  if (err instanceof ConfigExportError) return err.code;
  if (err instanceof DriveStorageError) return 'volume_unavailable';
  return 'git_failed';
}

/**
 * The error code of a failure in a run: once its deadline stopped the run,
 * `deadline_exceeded` for any error but an export error's own (a Platinum call
 * the deadline stopped throws the volume client's 503); else {@link errorCode}.
 */
function runErrorCode(err: unknown, deadline: Deadline): ConfigExportErrorCode {
  return deadline.signal.aborted && !(err instanceof ConfigExportError) ? 'deadline_exceeded' : errorCode(err);
}

/** The codes of a default branch manifest that keeps the export off it: `failed` at once; only a new head retries. */
const REFUSALS: ReadonlySet<ConfigExportErrorCode> = new Set(['validator_present', 'manifest_unreadable']);
/** The codes a retry of the same head cannot change: `failed` at once; only a new head retries. */
const FAILED_AT_ONCE: ReadonlySet<ConfigExportErrorCode> = new Set([...REFUSALS, 'version_too_large']);

function refuseValidator(found: Exclude<ManifestValidator, null>): ConfigExportError {
  return found === 'declared'
    ? new ConfigExportError('validator_present', 'The default branch declares a workspace validator: a reviewed git change owns the config')
    : new ConfigExportError('manifest_unreadable', 'A default branch manifest does not parse and names config_validator: it may declare a validator');
}

interface ExportRun {
  /** Versions pushed. */
  exported: number;
  /** The newest version git holds and its commit, after the run. */
  last: { versionId: string; commit: string } | null;
  /** Why the run stopped before it exported every pending version. */
  failure: ConfigExportErrorCode | null;
  /** Every version the volume listed is in git now: the head is covered. */
  complete: boolean;
  /** Paths git cannot keep that the newest exported version holds; null: not counted (the run stopped on a failure, or the count failed or could not be made). */
  unkeepable: number | null;
  /** Writes of this run git dropped (a path its own rules refuse). */
  dropped: number;
  /** Writes of this run left out because the branch holds an entry the commit keeps at their path (a folder) or at a folder of it (a file, a symlink or a gitlink). */
  shadowed: number;
}

/**
 * Has a push changed the branch's config since the last export? A path that
 * differs between the export commit and the parent, that is not content, and
 * that is config by the config rules or by the volume's path index (read on
 * the first path that needs it). The comparison is read as a stream, in
 * git's order, up to the first such path, and at most
 * {@link CONFIG_DRIFT_SCAN_PATHS} paths. Past them, the rest of the push is
 * not read: {@link configPathsChanged} answers.
 */
async function configDrifted(target: ExportTarget, parent: string, manifestPath: string | null, heldAt: HeldAt, tree: TreeRules): Promise<boolean> {
  let read = 0;
  let past = false;
  for await (const path of changedPathsBetween(target, target.exported!.commit, parent)) {
    if (++read > CONFIG_DRIFT_SCAN_PATHS) {
      // Leaving the loop stops git.
      past = true;
      break;
    }
    if (isContentPath(path, tree)) continue;
    // One tree: a path the volume does not hold (a file it cannot keep) is no drift by name alone.
    if (isRuntimeConfigPath(path, { manifestPath, ...tree }) || (await heldAt()).has(path)) return true;
  }
  return past && configPathsChanged(target, parent, manifestPath, heldAt, tree);
}

/**
 * The drift check past {@link CONFIG_DRIFT_SCAN_PATHS} changed paths, by
 * lookups at the export commit and the parent ({@link pathsDiffer}), whatever
 * the push's size: first the config paths by name (the manifest names, the
 * root files, and each fixed folder as one entry: its tree, or a file named
 * as the folder), then the held
 * paths that are neither content nor config by name. A held path that is
 * config by name is compared in the first step: as a config file, or under
 * a fixed folder, whose tree differs whenever a path under it does. The same
 * answer as reading every changed path, except a fixed folder that differs
 * only by an empty folder (git never commits one), which counts as a change
 * here.
 */
async function configPathsChanged(target: ExportTarget, parent: string, manifestPath: string | null, heldAt: HeldAt, tree: TreeRules): Promise<boolean> {
  const exported = target.exported!.commit;
  if (await pathsDiffer(target, exported, parent, configPathsByName(manifestPath))) return true;
  const held = [...(await heldAt())].filter((path) => !isContentPath(path, tree) && !isRuntimeConfigPath(path, { manifestPath, ...tree }));
  return pathsDiffer(target, exported, parent, { files: held, folders: [] });
}

/**
 * Export the pending versions of one project to `branch`. Throws
 * {@link ConfigExportError} when nothing could be pushed. `counted`: the
 * commit an `ok` row without `path_skipped` names. While git's last export
 * is that commit, its version holds no path git cannot keep (0). Else the
 * count is unknown: a whole tree of this run counts it, else one listing.
 * Within one run's deadline ({@link startDeadline}): a version that fails
 * after it fails with `deadline_exceeded`.
 */
async function exportVersions(project: ProjectRow, cv: ConfigVolume, branch: string, authed: GitBackedProject, counted: string | null): Promise<ExportRun> {
  const deadline = startDeadline();
  try {
    return await exportWithin(project, cv, branch, authed, counted, deadline);
  } finally {
    deadline.stop();
  }
}

/**
 * The commit and config version GitHub sync left equal, when a workspace that
 * turned the sync off exports again: its newest change may have come from
 * git, and no trailer names such a version. Null when the branch does not
 * hold that commit, or an export came after it.
 */
async function syncedAnchor(projectId: string, target: ExportTarget): Promise<ExportTarget['exported']> {
  const link = await findSyncLink(projectId);
  if (!link?.commitSha || !link.configVersionId || !target.parent) return null;
  if (!(await isAncestor(target.repoPath, link.commitSha, target.parent))) return null;
  if (target.exported && !(await isAncestor(target.repoPath, target.exported.commit, link.commitSha))) return null;
  return { versionId: link.configVersionId, commit: link.commitSha };
}

/** {@link exportVersions} within `deadline`. */
async function exportWithin(project: ProjectRow, cv: ConfigVolume, branch: string, authed: GitBackedProject, counted: string | null, deadline: Deadline): Promise<ExportRun> {
  const target = await openExportTarget(authed, branch);
  const tree: TreeRules = { oneTree: resolveFeatureFlag(project.metadata, 'config_one_tree') };
  target.exported = (await syncedAnchor(project.projectId, target)) ?? target.exported;
  const { pending, anchored, listed } = await unexportedVersions(cv, target.exported?.versionId ?? null);
  if (target.exported && !anchored) {
    logger.warn(`[config-git-export] project ${project.projectId}: the last exported version is not among the newest ${WALK_PAGE * WALK_PAGES}; exporting the head alone`);
  }
  // A row counted another commit (another branch or repository): unknown.
  const known = target.exported !== null && target.exported.commit === counted ? 0 : null;
  if (pending.length === 0) {
    // Only a version the walk found is listed: a trailer the volume does not list leaves the count unknown.
    const unkeepable = target.exported ? (known ?? (anchored ? await countUnkeepable(project.projectId, cv, target.exported.versionId, deadline, tree) : null)) : 0;
    return { exported: 0, last: target.exported, failure: null, complete: true, unkeepable, dropped: 0, shadowed: 0 };
  }
  const checkValidator = branch === authed.defaultBranch;
  if (checkValidator && target.parent) {
    const found = await gitManifestValidator(authed, project.manifestPath, target.parent);
    if (found) throw refuseValidator(found);
  }
  const batch = pending.slice(0, VERSIONS_PER_PROJECT);
  let newest = pending.at(-1)!;
  let records = await versionRecords(project.projectId, [...batch, newest].map((commit) => commit.id));
  // A switch to one tree that started after this run read the workspace: the run ends before its version.
  let cut = -1;
  if (!tree.oneTree) ({ at: cut, records } = await undecidedMove(project.projectId, [...batch, newest], records));
  if (cut === 0) return { exported: 0, last: target.exported, failure: null, complete: false, unkeepable: known, dropped: 0, shadowed: 0 };
  if (cut > 0) {
    batch.splice(cut);
    newest = batch.at(-1)!;
  }
  const built: Array<{ versionId: string; commit: string }> = [];
  let parent = target.parent;
  let previous = anchored ? target.exported!.versionId : null;
  let failure: ConfigExportErrorCode | null = null;
  // How many paths git cannot keep are in the version at `parent`; null: unknown.
  let unkeepable = known;
  let dropped = 0;
  let shadowed = 0;
  let undone = false;
  for (let i = 0; i < batch.length; i++) {
    const commit = batch[i]!;
    try {
      deadline.check();
      // The path index up to this version (rows of the versions after it do not count), read only when a step needs it.
      let index: Awaited<ReturnType<typeof indexedPaths>> | undefined;
      const indexAt = async () => (index ??= await indexedPaths(project.projectId, listed.slice(0, listed.indexOf(commit.id)), notConfigMessages(tree.oneTree === true)));
      const heldAt = async () => (await indexAt()).held;
      // The branch's config changed after the last export: the first commit restores the whole version.
      if (built.length === 0 && previous !== null && parent && (await configDrifted(target, parent, project.manifestPath, heldAt, tree))) previous = null;
      const record = records.get(commit.id);
      const skip = isUndoneMove(record);
      undone ||= skip;
      const change =
        skip ? NOTHING
        : previous !== null && commit.parent_id === previous
          ? await changedSinceParent(cv, commit.id, target, parent, heldAt, deadline, tree)
          : await wholeVersion(cv, commit.id, target, parent, heldAt, deadline, tree);
      const author = versionAuthor(commit, record);
      // A whole tree read between a switch that was taken back and its removal holds the files of that switch.
      const others = change.whole && (parent || undone) ? (await indexAt()).others : null;
      const config = { writes: others?.size ? change.writes.filter((file) => !others.has(file.path)) : change.writes, deletes: change.deletes };
      const { writes, deletes } = tree.oneTree
        ? await withoutPrivateFiles({ cv, at: commit.id, target, parent, ...config, rules: { manifestPath: project.manifestPath, ...tree }, heldAt, signal: deadline.signal })
        : config;
      const stays = change.writes.length - writes.length + change.deletes.length - deletes.length;
      if (stays) {
        logger.warn(`[config-git-export] project ${project.projectId}: ${stays} change(s) of version ${commit.id} stay in Kortix: a switch to one tree that was taken back wrote the file, the repository ignores it, it holds what looks like a secret, or GitHub Actions runs it`);
      }
      const next = await buildExportCommit(target, parent, {
        writes,
        deletes,
        held: change.held,
        authorName: gitAuthorName(author.label),
        authoredAt: record?.createdAt ?? commit.created_at,
        message: exportMessage(commit.id, author, record?.message ?? commit.message ?? ''),
      });
      const found = checkValidator ? await gitManifestValidator(authed, project.manifestPath, next.sha) : null;
      if (found) throw refuseValidator(found);
      built.push({ versionId: commit.id, commit: next.sha });
      if (change.unkeepable !== 'carried') unkeepable = change.unkeepable;
      dropped += next.dropped;
      shadowed += next.shadowed;
      parent = next.sha;
      // A drifted branch still waits for a whole version.
      if (!skip || previous !== null) previous = commit.id;
    } catch (err) {
      const code = runErrorCode(err, deadline);
      if (REFUSALS.has(code)) throw err;
      if (code === 'version_too_large' && commit.id !== newest.id) {
        // Never exported: the run goes on with the newest version alone, as one whole tree.
        logger.warn(`[config-git-export] project ${project.projectId}: version ${commit.id} holds more than one version may export; exporting the newest version alone`);
        batch.splice(i + 1, batch.length, newest);
        continue;
      }
      failure = code;
      logger.warn(`[config-git-export] project ${project.projectId}: building the commit of version ${commit.id} failed (${failure})`, {
        error: failureNames(err),
      });
      break;
    }
  }
  if (built.length === 0) throw new ConfigExportError(failure ?? 'git_failed', 'No version could be exported');
  const last = built.at(-1)!;
  // Still unknown (a diff named such a path, or no row counted git's last export): one listing counts them; a failed one leaves it unknown.
  if (failure === null && unkeepable === null) unkeepable = await countUnkeepable(project.projectId, cv, last.versionId, deadline, tree);
  await pushExport(target, last.commit);
  const complete = cut < 0 && failure === null && last.versionId === newest.id;
  return { exported: built.length, last, failure, complete, unkeepable: failure ? null : unkeepable, dropped, shadowed };
}

/** Failures in a row before this one: a skip or a success starts the count again. */
const failuresSoFar = (candidate: Candidate) => (candidate.status === 'retrying' || candidate.status === 'failed' ? candidate.attempts : 0);

/**
 * The status after a failed run: back off, or `failed` after 24 h of
 * failures. A moved tip is tried again at the next tick. A validator on the
 * default branch (or a manifest there that may declare one), and a version
 * over the caps (`version_too_large`), are `failed` at once: only a new head
 * retries them.
 */
function failureStatus(candidate: Candidate, code: ConfigExportErrorCode, now: Date): StatusWrite {
  const before = failuresSoFar(candidate);
  if (code === 'tip_moved') return { status: 'retrying', attempts: before, lastErrorCode: code, nextAttemptAt: now, failedHeadVersionId: null };
  const attempts = before + 1;
  const failed = FAILED_AT_ONCE.has(code) || failingForMs(attempts) >= FAILED_AFTER_MS;
  return {
    status: failed ? 'failed' : 'retrying',
    attempts,
    lastErrorCode: code,
    nextAttemptAt: failed ? null : new Date(now.getTime() + backoffMs(attempts)),
    failedHeadVersionId: failed ? candidate.head : null,
  };
}

/** Record a skip; the next look waits 10, 20, 40, then 60 minutes for skips in a row. */
async function skip(candidate: Candidate, reason: ConfigExportSkip, now: Date): Promise<number> {
  const skips = candidate.status === 'skipped' ? candidate.attempts + 1 : 1;
  await writeStatus(
    candidate.projectId,
    { status: 'skipped', attempts: skips, lastErrorCode: reason, nextAttemptAt: new Date(now.getTime() + skipWaitMs(skips)), failedHeadVersionId: null },
    now,
  );
  return 0;
}

/** One project: export what is pending and record the status. Answers the versions exported. */
async function exportProject(candidate: Candidate, now: Date): Promise<number> {
  const [project] = await db.select().from(projectsView).where(eq(projectsView.projectId, candidate.projectId)).limit(1);
  // Gone meanwhile: its volume row went with it (cascade), and no status row can be written.
  if (!project) return 0;
  if (project.status === 'archived') return skip(candidate, 'archived', now);
  if (!(await configVolumeFlag(project))) return skip(candidate, 'flag_off', now);
  const cv = servableVolumeHead(candidate.head) ? await findConfigVolume(project.projectId) : null;
  if (!cv) return skip(candidate, 'no_head', now);
  if (!project.repoUrl) return skip(candidate, 'no_remote', now);
  let run: ExportRun;
  try {
    let authed: Awaited<ReturnType<typeof withProjectGitAuth>>;
    try {
      authed = await withProjectGitAuth(project);
    } catch (err) {
      throw new ConfigExportError('git_auth_failed', 'Resolving the repository credential failed', { cause: err });
    }
    const managed = getProjectGitRemote(project, await getProjectGitConnection(project.projectId)).managed;
    // An `ok` row without the code: the version of the commit it names keeps every path.
    const counted = candidate.status === 'ok' && candidate.lastErrorCode === null ? candidate.lastCommitSha : null;
    run = await exportVersions(project, cv, managed ? authed.defaultBranch : OWN_REPO_BRANCH, authed, counted);
  } catch (err) {
    const code = errorCode(err);
    // A branch that moved is exported again at the next tick.
    logger[code === 'tip_moved' ? 'info' : 'warn'](`[config-git-export] project ${project.projectId}: export failed (${code})`, { error: failureNames(err) });
    await writeStatus(project.projectId, failureStatus(candidate, code, now), now);
    return 0;
  }
  const progress = run.last ? { lastVersionId: run.last.versionId, lastCommitSha: run.last.commit } : {};
  if (run.dropped > 0) logger.warn(`[config-git-export] project ${project.projectId}: git dropped ${run.dropped} write(s) of this run`);
  if (run.shadowed > 0) {
    logger.warn(`[config-git-export] project ${project.projectId}: ${run.shadowed} write(s) of this run would replace a folder, file, symlink or gitlink of the branch that the volume never held; left out`);
  }
  if (run.unkeepable) logger.warn(`[config-git-export] project ${project.projectId}: the newest exported version holds ${run.unkeepable} path(s) git cannot keep`);
  if (run.failure) {
    await writeStatus(project.projectId, { ...progress, ...failureStatus(candidate, run.failure, now) }, now);
  } else {
    // Everything the volume lists is in git (or there was nothing to export): the candidate's head is covered,
    // also when git's newest export names an older or a newer version (the Postgres head lags Platinum's).
    // The commit is named only when it is the head's own; else no commit is paired with the head.
    const covered = run.complete ? { lastVersionId: candidate.head, lastCommitSha: run.last?.versionId === candidate.head ? run.last.commit : null } : {};
    // An unknown count keeps the row's code; `path_skipped` is the only code of an `ok` row.
    const holdsUnkeepable = run.unkeepable === null ? candidate.lastErrorCode === PATH_SKIPPED : run.unkeepable > 0;
    const lastErrorCode = holdsUnkeepable || run.dropped > 0 || run.shadowed > 0 ? PATH_SKIPPED : null;
    // A row without the code starts the next run from 0 at the commit it names: with an unknown count it names none, so the next run counts again.
    const uncounted = lastErrorCode === null && run.unkeepable === null ? { lastCommitSha: null } : {};
    await writeStatus(
      project.projectId,
      { status: 'ok', attempts: 0, lastErrorCode, nextAttemptAt: null, failedHeadVersionId: null, ...progress, ...covered, ...uncounted },
      now,
    );
  }
  if (run.exported > 0) logger.info(`[config-git-export] project ${project.projectId}: exported ${run.exported} version(s)`);
  return run.exported;
}

/**
 * The workspace's `config_volume` switch: a wait the export set (a skip
 * waits up to 60 minutes, a retry up to 60) ends, so the job's next tick
 * looks at the workspace. No time is written: a row with no next attempt is
 * due on any clock (`selectCandidates`).
 */
export async function makeConfigExportDue(projectId: string): Promise<void> {
  await db.update(configGitExports).set({ nextAttemptAt: null }).where(eq(configGitExports.projectId, projectId));
}

/**
 * One tick of the export job: at most {@link PROJECTS_PER_TICK} projects, two
 * at a time. Answers the versions exported. A project whose run throws gets
 * a failure row with its backoff, and never stops the others.
 */
export async function runConfigGitExportTick(now: Date = new Date()): Promise<number> {
  const candidates = await selectCandidates(now, PROJECTS_PER_TICK);
  const exported = await mapWithConcurrency(candidates, PROJECT_CONCURRENCY, (candidate) =>
    exportProject(candidate, now).catch(async (err: unknown) => {
      logger.error(`[config-git-export] project ${candidate.projectId}: the export run threw`, { error: failureNames(err) });
      const code = err instanceof ConfigExportError || err instanceof DriveStorageError ? errorCode(err) : 'unexpected';
      await writeStatus(candidate.projectId, failureStatus(candidate, code, now), now).catch((writeErr: unknown) => {
        logger.error(`[config-git-export] project ${candidate.projectId}: writing the failure row failed`, {
          error: failureNames(writeErr),
        });
      });
      return 0;
    }),
  );
  return exported.reduce((sum, n) => sum + n, 0);
}

/**
 * GitHub sync left git and config version `versionId` equal at `commitSha`:
 * the export's row says so, for its status and for the next switch to on.
 * Writes only when that changed.
 */
export async function noteConfigInGit(projectId: string, versionId: string, commitSha: string): Promise<void> {
  const said = { status: 'ok', lastVersionId: versionId, lastCommitSha: commitSha, attempts: 0, nextAttemptAt: null, lastErrorCode: null, failedHeadVersionId: null, updatedAt: new Date() } as const;
  await db
    .insert(configGitExports)
    .values({ projectId, ...said })
    .onConflictDoUpdate({
      target: configGitExports.projectId,
      set: said,
      setWhere: sql`${configGitExports.lastVersionId} is distinct from ${versionId} or ${configGitExports.status} <> 'ok'`,
    });
}
