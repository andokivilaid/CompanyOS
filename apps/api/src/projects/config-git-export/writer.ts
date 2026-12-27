/**
 * The git half of the config export (Config Volume Plan P7.1): reads the
 * target branch, finds the last exported version from git itself (the
 * `Kortix-Config-Version` trailer), builds one commit per version in the
 * project's mirror, and pushes them with one lease on the tip it read.
 *
 * Built from the commit writer's lower-level steps (`hashBlobs`,
 * `authGitPush`, `readRemoteBranchTip`), not from
 * `commitMultipleFilesToBranch`: that one refuses a config write to the
 * default branch of a workspace served from its volume, which is exactly
 * what this export writes. It never force-pushes: the lease names the tip it
 * read (or "no branch"), and every commit it pushes descends from that tip.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { childProcessEnv } from '../../config';
import { traceGitCall } from '../../lib/git-trace';
import { hashBlobs, authGitPush, readRemoteBranchTip } from '../git/commit-writer';
import {
  ensureCommitTrees,
  hostFromRepoUrl,
  invalidateProjectMirror,
  isRemotePushPolicyRejection,
  isTransientGitMirrorError,
  noteSessionBranchPushed,
  refreshMirror,
  retryTransientGitMirror,
  runGit,
  runGitCapture,
  spawn,
} from '../git/mirror';
import { NO_LAZY_FETCH_ENV, runWithInput } from '../git/object-store';
import type { GitBackedProject } from '../git/types';

/** The trailer that names the config version a commit exports. */
export const CONFIG_VERSION_TRAILER = 'Kortix-Config-Version';
/** The author and committer email of every export commit: the anchor reads only commits with it. */
export const EXPORT_EMAIL = 'noreply@kortix.ai';

const TRAILER_LINE = new RegExp(`^${CONFIG_VERSION_TRAILER}: (vc_[A-Za-z0-9]+)\\s*$`, 'gm');

/** Why an export run stopped: a class, never a remote's message or repository content. */
export type ConfigExportErrorCode =
  | 'push_rejected'
  | 'tip_moved'
  | 'remote_unavailable'
  | 'git_failed'
  | 'git_auth_failed'
  | 'volume_unavailable'
  | 'validator_present'
  | 'manifest_unreadable'
  | 'version_too_large'
  | 'deadline_exceeded'
  | 'unexpected';

export class ConfigExportError extends Error {
  constructor(
    readonly code: ConfigExportErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'ConfigExportError';
  }
}

/** Where the export commits: the branch, the tip it read, and the commit the next export commit descends from. */
export interface ExportTarget {
  project: GitBackedProject;
  repoPath: string;
  branch: string;
  /** The remote branch's tip as the mirror read it; null when the branch does not exist yet. */
  tip: string | null;
  /** The parent of the next commit: the tip, or (new branch) the default branch's tip; null for an empty repository. */
  parent: string | null;
  /** The newest commit with the trailer, and the version it exports; null when no commit has one. */
  exported: { versionId: string; commit: string } | null;
}

/** One config file of a version, as exact bytes and git's mode. */
export interface ExportFile {
  path: string;
  bytes: Uint8Array;
  /** `100644` or `100755`. */
  mode: '100644' | '100755';
}

/** One commit of the export: the files it writes, the paths it removes, and who and why. */
export interface ExportCommit {
  writes: ExportFile[];
  /** Each removes the file at exactly that path, never a file under it (a folder path removes nothing). */
  deletes: string[];
  /** The paths the volume held up to this version (its path index): the only paths the commit may remove. */
  held: ReadonlySet<string>;
  /** Git author and committer name. */
  authorName: string;
  /** The version's time (ISO 8601): the author date. */
  authoredAt: string;
  /** The full commit message, trailers included. */
  message: string;
}

async function branchTip(repoPath: string, branch: string): Promise<string | null> {
  const tip = await runGitCapture(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], repoPath);
  const sha = tip.stdout.trim();
  return tip.exitCode === 0 && /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

/**
 * The version the newest export commit on `from`'s first-parent line
 * exports, and that commit: the last `Kortix-Config-Version` line of the
 * newest commit authored by {@link EXPORT_EMAIL} whose message has one. A
 * merged side branch, a squash or a person's commit that copied the trailer
 * is never the anchor. Read from the mirror's history (commits only, no file
 * read).
 */
export async function lastExportedVersion(repoPath: string, from: string): Promise<{ versionId: string; commit: string } | null> {
  const log = await runGitCapture(
    ['log', '-1', '--first-parent', `--author=<${EXPORT_EMAIL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}>`, '-E', `--grep=^${CONFIG_VERSION_TRAILER}: vc_`, '--format=%H%n%B', from],
    repoPath,
  );
  if (log.exitCode !== 0) throw new ConfigExportError('git_failed', 'Reading the export history failed');
  const commit = log.stdout.slice(0, 40);
  const versionId = [...log.stdout.slice(40).matchAll(TRAILER_LINE)].map((match) => match[1]!).at(-1);
  return versionId && /^[0-9a-f]{40}$/.test(commit) ? { versionId, commit } : null;
}

/**
 * Fetch the remote and read the export target: `branch`'s tip, the parent of
 * the next commit (a branch that does not exist yet starts from the default
 * branch), and the last exported version from the trailer.
 */
export async function openExportTarget(project: GitBackedProject, branch: string): Promise<ExportTarget> {
  let repoPath: string;
  try {
    repoPath = await refreshMirror(project, true);
  } catch (err) {
    throw new ConfigExportError(isTransientGitMirrorError(err) ? 'remote_unavailable' : 'git_failed', 'Fetching the repository failed', { cause: err });
  }
  const tip = await branchTip(repoPath, branch);
  const parent = tip ?? (branch === project.defaultBranch ? null : await branchTip(repoPath, project.defaultBranch));
  if (parent) await ensureCommitTrees(repoPath, [parent]);
  return { project, repoPath, branch, tip, parent, exported: parent ? await lastExportedVersion(repoPath, parent) : null };
}

/**
 * The longest record a streamed git call may print: 10 MiB, the output cap of
 * one captured call (`runGitCapture`). A longer one (a path of that size)
 * fails the run with `git_failed`.
 */
const MAX_RECORD_BYTES = 10 * 1024 * 1024;
/** How long one streamed git call may run: 30 s, as a captured one. */
const STREAM_TIMEOUT_MS = 30_000;

/**
 * The NUL-terminated records git prints for `args` (a `-z` listing or
 * comparison), one by one, read as a stream: no cap on git's output, and
 * memory for one record at a time. Leaving the loop early stops git, so a
 * caller that stops at the record it needs never reads the rest of a large
 * tree or push. Throws `git_failed` (message `failure`) when git fails, runs
 * longer than {@link STREAM_TIMEOUT_MS}, or prints a record longer than
 * {@link MAX_RECORD_BYTES}. Git never fetches a missing object here
 * (`GIT_NO_LAZY_FETCH`): the caller makes the trees present first
 * (`ensureCommitTrees`).
 */
async function* gitRecords(repoPath: string, args: string[], failure: string): AsyncGenerator<string> {
  traceGitCall(args, repoPath);
  const child = spawn('git', args, { cwd: repoPath, env: childProcessEnv({ GIT_TERMINAL_PROMPT: '0', ...NO_LAZY_FETCH_ENV }), stdio: ['ignore', 'pipe', 'pipe'] });
  // Drained and never read: an export error names a class, never git's text.
  child.stderr.resume();
  const exited = new Promise<number | null>((resolve) => {
    child.on('error', () => resolve(null));
    child.once('close', (code) => resolve(code));
  });
  const timer = setTimeout(() => child.kill('SIGKILL'), STREAM_TIMEOUT_MS);
  let finished = false;
  try {
    // The start of a record that a later chunk ends.
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
      let start = 0;
      for (let end = chunk.indexOf(0); end !== -1; end = chunk.indexOf(0, start)) {
        const tail = chunk.subarray(start, end);
        const record = pendingBytes === 0 ? tail : Buffer.concat([...pending, tail]);
        pending = [];
        pendingBytes = 0;
        start = end + 1;
        yield record.toString('utf8');
      }
      if (start < chunk.length) {
        pending.push(chunk.subarray(start));
        pendingBytes += chunk.length - start;
        if (pendingBytes > MAX_RECORD_BYTES) throw new ConfigExportError('git_failed', failure);
      }
    }
    if ((await exited) !== 0 || pendingBytes > 0) throw new ConfigExportError('git_failed', failure);
    finished = true;
  } finally {
    clearTimeout(timer);
    // The caller left the loop early, or the read failed: git stops.
    if (!finished) child.kill('SIGKILL');
  }
}

/**
 * The paths that differ between two commits (both trees in the mirror; no
 * file read), one by one, read as a stream ({@link gitRecords}): a caller that
 * stops early reads no more of a large push. None when they are the same
 * commit.
 */
export async function* changedPathsBetween(target: ExportTarget, from: string, to: string): AsyncGenerator<string> {
  if (from === to) return;
  await ensureCommitTrees(target.repoPath, [from, to]);
  yield* gitRecords(target.repoPath, ['diff-tree', '-r', '-z', '--name-only', '--no-renames', from, to], 'Comparing the branch with the last export failed');
}

/** Code points HFS+ ignores in a name: git strips them before it compares a name with `.git` (`is_hfs_dotgit`). */
const HFS_IGNORED = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;
/** `.git` or its NTFS short name `git~1` (ASCII, any case), then only dots and spaces up to the end or a `:` stream name (`is_ntfs_dotgit`). */
const NTFS_DOTGIT = /^(?:\.git|git~1)[. ]*(?::|$)/i;
/** A lone UTF-16 surrogate: written as UTF-8 it becomes U+FFFD, another name than the volume's. */
const LONE_SURROGATE = /\p{Cs}/u;

/**
 * A path git keeps in a tree, by git's own rules (`verify_path`) with the
 * NTFS and HFS protection that git turns on by host (NTFS everywhere, HFS on
 * macOS), so the answer is the same on every host: relative; no empty, `.`
 * or `..` segment; no segment that names `.git` on NTFS (`.git` or `git~1`
 * in any case, then dots or spaces, or a `:` stream name; checked after each
 * `\` too) or on HFS+ (`.git` once its ignorable code points are gone).
 * `update-index --index-info` skips any other path and exits 0, so the
 * export leaves such a path out first and never reads it. The check after
 * the build ({@link buildExportCommit}) catches what this one misses.
 */
export function isExportablePath(path: string): boolean {
  if (!path || path.includes('\0') || LONE_SURROGATE.test(path)) return false;
  return path
    .split('/')
    .every(
      (segment) =>
        segment !== '' &&
        segment !== '.' &&
        segment !== '..' &&
        !/^\.git$/i.test(segment.replace(HFS_IGNORED, '')) &&
        segment.split('\\').every((part) => !NTFS_DOTGIT.test(part)),
    );
}

/** Pathspec bytes per `ls-tree` call: a quarter of the smallest `ARG_MAX` (1 MiB on macOS), whatever the paths' length (up to 4 KiB each). */
const LS_TREE_CHUNK_BYTES = 256 * 1024;

/** `paths` in runs of at most {@link LS_TREE_CHUNK_BYTES} bytes each. */
function pathspecChunks(paths: readonly string[]): string[][] {
  const chunks: string[][] = [];
  let bytes = Infinity;
  for (const path of paths) {
    const size = Buffer.byteLength(path) + 1;
    if (bytes + size > LS_TREE_CHUNK_BYTES) {
      chunks.push([]);
      bytes = 0;
    }
    chunks.at(-1)!.push(path);
    bytes += size;
  }
  return chunks;
}

/** One `ls-tree -z` entry (with or without `-r`): mode, type, object id, path. */
const LS_TREE_ENTRY = /^(\d+) (\w+) ([0-9a-f]{40}(?:[0-9a-f]{24})?)\t([\s\S]+)$/;

/** One entry of a tree: git's mode, its object type (`blob`: a file or a symlink; `tree`: a folder; `commit`: a gitlink) and object id. */
export interface TreeEntry {
  path: string;
  mode: string;
  type: string;
  sha: string;
}

function treeEntry(record: string): TreeEntry | null {
  const match = LS_TREE_ENTRY.exec(record);
  return match ? { mode: match[1]!, type: match[2]!, sha: match[3]!, path: match[4]! } : null;
}

/** An entry that is not a folder: a file, a symlink or a gitlink. */
export const isFileEntry = (entry: TreeEntry | undefined): entry is TreeEntry => entry !== undefined && entry.type !== 'tree';

/**
 * A path a tree can hold: no NUL, and no empty, `.` or `..` segment. Git
 * reads any other pathspec as another path (`a/../b` as `b`) or refuses it
 * (`../x` is outside the repository), so such a path is never looked up.
 */
const isTreePath = (path: string) => !path.includes('\0') && path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');

/**
 * What `treeish` holds at exactly each of `paths`, by path; a path it holds
 * nothing at is absent. `ls-tree` without `-r`: a folder is one entry, and
 * nothing a folder holds is listed, whatever its size. One call per path
 * depth (a call that names a path and a path under it lists every entry of
 * the first one), in chunks of {@link LS_TREE_CHUNK_BYTES}, read as a stream
 * ({@link gitRecords}): at most one entry per path.
 */
async function lookUp(repoPath: string, treeish: string, paths: Iterable<string>): Promise<Map<string, TreeEntry>> {
  const byDepth = new Map<number, string[]>();
  for (const path of new Set(paths)) {
    if (!isTreePath(path)) continue;
    const depth = path.split('/').length;
    const level = byDepth.get(depth);
    if (level) level.push(path);
    else byDepth.set(depth, [path]);
  }
  const found = new Map<string, TreeEntry>();
  for (const level of byDepth.values()) {
    const wanted = new Set(level);
    for (const chunk of pathspecChunks(level)) {
      for await (const record of gitRecords(repoPath, ['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', treeish, '--', ...chunk], 'Listing the export tree failed')) {
        const entry = treeEntry(record);
        if (entry && wanted.has(entry.path)) found.set(entry.path, entry);
      }
    }
  }
  return found;
}

/**
 * What `commit` holds at exactly each of `paths` ({@link lookUp}): never what
 * a folder holds, so a large branch folder costs one entry. Empty for no
 * commit.
 */
export async function entriesAt(target: ExportTarget, commit: string | null, paths: readonly string[]): Promise<Map<string, TreeEntry>> {
  if (!commit || paths.length === 0) return new Map();
  return lookUp(target.repoPath, commit, paths);
}

/**
 * Whether commits `from` and `to` differ at any of `paths.files` or under any
 * of `paths.folders`, by lookups alone ({@link lookUp}): one entry per path per
 * commit, whatever else either commit holds. A file path compares the mode and
 * object of a file, a symlink or a gitlink there; a folder or nothing counts
 * as no file. A folder path compares the folder's tree object; anything else
 * counts as no folder. So a file path differs exactly when `diff-tree -r` names
 * it, and a folder path when it names a path under it, or when the folders
 * differ only by an empty folder (git never commits one).
 */
export async function pathsDiffer(target: ExportTarget, from: string, to: string, paths: { files: readonly string[]; folders: readonly string[] }): Promise<boolean> {
  const wanted = [...paths.files, ...paths.folders];
  if (from === to || wanted.length === 0) return false;
  await ensureCommitTrees(target.repoPath, [from, to]);
  const before = await lookUp(target.repoPath, from, wanted);
  const after = await lookUp(target.repoPath, to, wanted);
  const file = (entry: TreeEntry | undefined) => (isFileEntry(entry) ? `${entry.mode} ${entry.sha}` : null);
  const folder = (entry: TreeEntry | undefined) => (entry?.type === 'tree' ? entry.sha : null);
  return (
    paths.files.some((path) => file(before.get(path)) !== file(after.get(path))) ||
    paths.folders.some((path) => folder(before.get(path)) !== folder(after.get(path)))
  );
}

/**
 * The index of the first of sorted `paths` at or after `key` (`paths.length`
 * when none is). The paths that start with a prefix are one run of sorted
 * paths, from that index: the paths under a folder are found with no folder
 * of any path built.
 */
function firstAtOrAfter(paths: readonly string[], key: string): number {
  let low = 0;
  let high = paths.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (paths[middle]! < key) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * The paths of `paths` below any of `folders` (they start with the folder's
 * path and `/`): one search of the sorted paths per folder
 * ({@link firstAtOrAfter}).
 */
export function pathsUnder(paths: Iterable<string>, folders: readonly string[]): Set<string> {
  const under = new Set<string>();
  if (folders.length === 0) return under;
  const sorted = [...paths].sort();
  for (const folder of folders) {
    const prefix = `${folder}/`;
    for (let i = firstAtOrAfter(sorted, prefix); i < sorted.length && sorted[i]!.startsWith(prefix); i++) under.add(sorted[i]!);
  }
  return under;
}

/** A built commit: its sha, how many writes git did not keep, and how many were left out because the parent holds a branch entry the commit keeps at their path or at a folder of it. */
export interface BuiltCommit {
  sha: string;
  dropped: number;
  shadowed: number;
}

/**
 * The writes at a path that `parent` holds as a folder with a file the
 * commit does not remove. Git would replace that folder with the file and
 * drop every file under it, so such a write is left out and the folder
 * stays. A folder whose every file the commit removes takes the file (a
 * folder that became a file). The written paths are looked up one entry
 * each ({@link lookUp}); a folder's files are then read as a stream, in
 * git's order, up to the first one the commit keeps. So one folder write
 * reads at most the files the commit removes under it, plus one.
 */
async function writesOverFolders(repoPath: string, parent: string, commit: ExportCommit): Promise<Set<string>> {
  const writes = commit.writes.map((file) => file.path);
  const written = new Set(writes);
  const removes = new Set(commit.deletes);
  const there = await lookUp(repoPath, parent, writes);
  const over = new Set<string>();
  for (const path of writes) {
    if (there.get(path)?.type !== 'tree') continue;
    const files = gitRecords(repoPath, ['--literal-pathspecs', 'ls-tree', '-r', '-z', '--full-tree', parent, '--', path], 'Listing the export tree failed');
    for await (const record of files) {
      const entry = treeEntry(record);
      // The first file under the folder that stays: the folder stays, and git stops.
      if (entry && !written.has(entry.path) && !removes.has(entry.path)) {
        over.add(path);
        break;
      }
    }
  }
  return over;
}

/**
 * The writes under a branch entry the built tree lost: a path the parent
 * holds as a file, a symlink or a gitlink, that the commit does not remove,
 * and that git replaced with the folder of a write (`update-index` replaces
 * an entry a write conflicts with). That is a folder of the version where the
 * branch holds an entry the volume never held: the commit removes only paths
 * the volume held. An entry the commit removes gives way to the folder (a
 * file that became a folder). Read from the comparison of the built tree
 * with its parent (`D`), so no folder of a written path is listed or built
 * ({@link pathsUnder}).
 */
function writesUnderLost(changes: ReadonlyArray<{ status: string; path: string }>, writes: readonly ExportFile[], removed: ReadonlySet<string>): Set<string> {
  const lost = changes.filter((change) => change.status === 'D' && !removed.has(change.path)).map((change) => change.path);
  return pathsUnder(writes.map((file) => file.path), lost);
}

/**
 * The tree of `parent` (empty for none) with `deletes` and `writes` spliced
 * in through the throwaway index of `indexEnv`, in one `update-index
 * --index-info`. `blobs[i]` is the blob of `writes[i]`.
 */
async function writeExportTree(
  repoPath: string,
  indexEnv: Record<string, string>,
  parent: string | null,
  deletes: readonly string[],
  writes: readonly ExportFile[],
  blobs: ReadonlyArray<{ path: string; sha: string }>,
): Promise<string> {
  await runGit(parent ? ['read-tree', parent] : ['read-tree', '--empty'], repoPath, false, null, indexEnv);
  // Mode 0 removes a path; NUL-terminated records need no quoting.
  const records = [...deletes.map((path) => `0 ${'0'.repeat(40)}\t${path}\0`), ...blobs.map((blob, i) => `${writes[i]!.mode} ${blob.sha}\t${blob.path}\0`)];
  if (records.length > 0) {
    await runWithInput('git', ['update-index', '-z', '--index-info'], repoPath, records.join(''), childProcessEnv({ GIT_TERMINAL_PROMPT: '0', ...NO_LAZY_FETCH_ENV, ...indexEnv }), 60_000);
  }
  // `--missing-ok`: on a partial store the parent's unchanged files are not present; the remote holds them.
  const tree = (await runGit(['write-tree', '--missing-ok'], repoPath, false, null, indexEnv)).stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(tree)) throw new ConfigExportError('git_failed', 'git write-tree did not return a tree');
  return tree;
}

/**
 * Every path where `tree` differs from `parent` (every path of `tree` when
 * there is no parent), with git's status (`A`, `D`, `M`, `T`): the whole
 * trees, compared by `diff-tree -r` (no pathspec), without reading a file.
 * Read as a stream ({@link gitRecords}): the result is this commit's own
 * writes and removals, and an entry git replaced for a write.
 */
async function treeChanges(repoPath: string, parent: string | null, tree: string): Promise<Array<{ status: string; path: string }>> {
  const changes: Array<{ status: string; path: string }> = [];
  if (!parent) {
    for await (const record of gitRecords(repoPath, ['ls-tree', '-r', '-z', '--full-tree', tree], 'Listing the built tree failed')) {
      const entry = treeEntry(record);
      if (entry?.type === 'blob') changes.push({ status: 'A', path: entry.path });
    }
    return changes;
  }
  // `--name-status -z`: the status, then the path, each its own record.
  let status: string | null = null;
  for await (const field of gitRecords(repoPath, ['diff-tree', '-r', '-z', '--no-renames', '--name-status', `${parent}^{tree}`, tree], 'Comparing the built tree with its parent failed')) {
    if (status === null) status = field;
    else {
      changes.push({ status, path: field });
      status = null;
    }
  }
  return changes;
}

/**
 * Build one commit on `parent` in the mirror: `deletes` then `writes` spliced
 * into the parent's tree through a throwaway index, in one `update-index
 * --index-info` (it replaces an entry a write conflicts with, so a file that
 * became a folder, or the reverse, builds). A delete is a mode-0 record: it
 * removes the file at exactly its path, and nothing under a folder path. Two
 * kinds of write are left out (`shadowed`), and the branch entry stays. A
 * write at a path the parent holds as a folder with a file the commit does
 * not remove is left out before the build. A write under a path the parent
 * holds as a file, a symlink or a gitlink the commit does not remove shows
 * in the build: git replaced that entry with the write's folder, so the
 * built tree lost it. Such writes are left out, and the tree is built again.
 *
 * Then two checks of the built tree. Every write is there with its mode and
 * blob, and no delete left a file at its path (one entry per path,
 * {@link lookUp}): a write git did not keep counts in `dropped`; a delete
 * still there throws `git_failed`. And every path where the built tree
 * differs from the parent's is a write of this commit, or a delete of a path
 * the volume held (`held`): any other change (a file git dropped under a
 * written folder, a removal the volume never held) throws `git_failed`.
 * Nothing is pushed.
 */
export async function buildExportCommit(target: ExportTarget, parent: string | null, commit: ExportCommit): Promise<BuiltCommit> {
  const { repoPath } = target;
  const tempDir = await mkdtemp(join(repoPath, '.kortix-export-'));
  try {
    const indexEnv = { GIT_INDEX_FILE: join(tempDir, 'index') };
    const overFolders = parent && commit.writes.length > 0 ? await writesOverFolders(repoPath, parent, commit) : new Set<string>();
    let writes = commit.writes.filter((file) => !overFolders.has(file.path));
    let blobs = await hashBlobs(
      writes.map((file) => ({ path: file.path, content: file.bytes })),
      tempDir,
      repoPath,
    );
    const removed = new Set(commit.deletes);
    let tree = await writeExportTree(repoPath, indexEnv, parent, commit.deletes, writes, blobs);
    let changes = await treeChanges(repoPath, parent, tree);
    // A branch entry git replaced with the folder of a write: those writes are left out, and the tree is built again.
    const underLost = writesUnderLost(changes, writes, removed);
    if (underLost.size > 0) {
      const keep = writes.map((file) => !underLost.has(file.path));
      writes = writes.filter((_, i) => keep[i]);
      blobs = blobs.filter((_, i) => keep[i]);
      tree = await writeExportTree(repoPath, indexEnv, parent, commit.deletes, writes, blobs);
      changes = await treeChanges(repoPath, parent, tree);
    }
    const built = await lookUp(repoPath, tree, [...writes.map((file) => file.path), ...commit.deletes]);
    // A folder at a removed path holds this commit's writes (a file that became a folder); a file still there is a removal git did not apply.
    if (commit.deletes.some((path) => isFileEntry(built.get(path)))) throw new ConfigExportError('git_failed', 'A removal git did not apply');
    const dropped = blobs.filter((blob, i) => {
      const entry = built.get(blob.path);
      return entry?.sha !== blob.sha || entry.mode !== writes[i]!.mode;
    }).length;
    const written = new Set(writes.map((file) => file.path));
    for (const change of changes) {
      const named = change.status === 'D' ? removed.has(change.path) && commit.held.has(change.path) : written.has(change.path);
      if (!named) throw new ConfigExportError('git_failed', 'The built tree changes a path this commit neither writes nor may remove');
    }
    const ident = {
      GIT_AUTHOR_NAME: commit.authorName,
      GIT_AUTHOR_EMAIL: EXPORT_EMAIL,
      GIT_AUTHOR_DATE: commit.authoredAt,
      GIT_COMMITTER_NAME: commit.authorName,
      GIT_COMMITTER_EMAIL: EXPORT_EMAIL,
    };
    const args = ['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', commit.message];
    const sha = (await runGit(args, repoPath, false, null, ident)).stdout.trim();
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new ConfigExportError('git_failed', 'git commit-tree did not return a commit');
    return { sha, dropped, shadowed: overFolders.size + underLost.size };
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** For tests: runs after the commits are built, before the push (another writer moving the tip in between). */
let beforePushHook: ((target: ExportTarget, head: string) => Promise<void>) | null = null;
export function setConfigExportBeforePush(hook: ((target: ExportTarget, head: string) => Promise<void>) | null): void {
  beforePushHook = hook;
}

/**
 * Push `head` (a descendant of `target.tip`) to `target.branch`, with a lease
 * on the tip the target read (`--force-with-lease=<ref>:<tip>`; an empty
 * value for a branch that must not exist yet). Never a plain force. Throws
 * {@link ConfigExportError}: `tip_moved` when the remote's tip is no longer
 * the one read (the next run commits on the new tip), `push_rejected` when
 * the remote refused it by rule, `remote_unavailable` for a transient
 * failure, `git_failed` otherwise. A push that reported a failure but landed
 * resolves. After a push the mirror forgets what it proved: the default
 * branch drops every proof (`invalidateProjectMirror`); another branch (the
 * own repository's `kortix`) is marked as pushed the way a session branch
 * is, so the default branch's proofs stand.
 */
export async function pushExport(target: ExportTarget, head: string): Promise<void> {
  const { project, repoPath, branch, tip } = target;
  const forget = () => (branch === project.defaultBranch ? invalidateProjectMirror(project.projectId) : noteSessionBranchPushed(project.projectId));
  await beforePushHook?.(target, head);
  const args = ['push', '--no-thin', `--force-with-lease=refs/heads/${branch}:${tip ?? ''}`, 'origin', `${head}:refs/heads/${branch}`];
  try {
    await retryTransientGitMirror({ run: () => authGitPush(project, repoPath, args) });
  } catch (err) {
    forget();
    const remote = await readRemoteBranchTip(project, repoPath, branch, hostFromRepoUrl(project.repoUrl));
    if (remote === head) return;
    if (remote !== undefined && remote !== tip) throw new ConfigExportError('tip_moved', 'The branch moved after it was read', { cause: err });
    if (isRemotePushPolicyRejection(err)) throw new ConfigExportError('push_rejected', 'The remote refused the push', { cause: err });
    if (isTransientGitMirrorError(err) || remote === undefined) throw new ConfigExportError('remote_unavailable', 'The remote did not take the push', { cause: err });
    throw new ConfigExportError('git_failed', 'The push failed', { cause: err });
  }
  forget();
}
