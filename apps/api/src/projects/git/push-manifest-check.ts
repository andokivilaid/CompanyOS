// The push gate's manifest check: does a push to the default branch land a
// kortix.yaml that is not YAML? Such a file turns the project to its last good
// version (`readManifest`), so the git proxy refuses it before it lands. It
// also lists the paths each ref of a push changes, for the refusal of config
// changes on a workspace served from its config volume.
//
// The pack is indexed into a temporary bare repository whose
// `objects/info/alternates` names the project's mirror, then the new file is
// read from it. The pushed objects never enter the mirror. A thin pack's bases
// that the mirror's partial store lacks are fetched by `git index-pack` itself,
// from the store's upstream into that repository: for that one command it is a
// partial clone of the upstream, with the store's credential. The pack arrives as
// the chunks the push gate read it into (shared/byte-chunks.ts) and reaches
// `git index-pack` one chunk per write: no second copy of it is joined. Every case the
// manifest check cannot decide answers "no error": a push is never refused
// because that check failed. The path list answers null instead, and its
// caller decides (it refuses a push that moves the default branch).

import { isManifestSyntaxError, manifestCandidatePaths, parseManifestText, YAML_TEXT_MAX_CHARS, yamlTextTooLargeMessage } from '@kortix/manifest-schema';
import { spawn, type ChildProcess } from 'node:child_process';
import type { Writable } from 'node:stream';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { childProcessEnv } from '../../config';
import { logger } from '../../lib/logger';
import { ensureCommitTrees, ensureStoreObjects, lsTreeBlobs, partialStoreUpstream, provenMirrorTip, refreshMirror } from './mirror';
import { missingObjectIdsFromGitError } from './object-store';
import type { GitBackedProject } from './types';
import { traceGitCall } from '../../lib/git-trace';
import { byteChunks, type ByteChunks } from '../../shared/byte-chunks';

/**
 * A push larger than this is not checked: the manifest check forwards it as
 * it is; a workspace served from its config volume refuses it.
 */
export const MAX_CHECKED_PUSH_BYTES = 32 * 1024 * 1024;
/**
 * The whole check, indexing included: 15 s. Past it the check answers that it
 * cannot decide, and the git children it still runs are killed.
 */
const CHECK_TIMEOUT_MS = 15_000;
/** Rounds of fetching the bases a thin pack needs. */
const MAX_BASE_FETCH_ROUNDS = 3;
/**
 * The most bytes one git child of the check may write, stdout and stderr
 * together: 10 MiB, the API's default git read buffer (`runGitBuffer`). Past
 * it the child is killed and its read cannot decide.
 */
export const MAX_GIT_OUTPUT_BYTES = 10 * 1024 * 1024;
/**
 * The most pack bytes the quarantine may hold while the push's pack indexes:
 * the push itself (at most MAX_CHECKED_PUSH_BYTES) and the bases `git
 * index-pack` fetches for it, at most 64 MiB more, the bound of every object
 * fetch into a store. Past it git and its fetch are killed and the check
 * cannot decide.
 */
export const MAX_QUARANTINE_PACK_BYTES = MAX_CHECKED_PUSH_BYTES + 64 * 1024 * 1024;
/**
 * A manifest larger than this holds more than `YAML_TEXT_MAX_CHARS`
 * characters (one takes at most 4 bytes), so the parser refuses it. The check
 * refuses it from its size and never reads it.
 */
export const MAX_MANIFEST_BYTES = 4 * YAML_TEXT_MAX_CHARS;
/**
 * The most paths one `diff-tree` read of the path check takes for a ref:
 * 10,000. The gate classifies every listed path on the event loop, in one run
 * for the at most 16 distinct refs of a push: measured at 0.6 to 0.8 µs a
 * path, about 0.1 s for a push at the bound. Past the bound git is stopped
 * (its child killed) and the ref is undecided: the default branch cannot be
 * decided, and any other ref is forwarded unchecked.
 */
export const MAX_CHANGED_PATHS_PER_REF = 10_000;

interface PushedManifestError {
  path: string;
  message: string;
  line?: number;
  column?: number;
}

const ZERO_SHA = /^0+$/;

/** A git read of the check. `pastRecords`: it listed more records than its bound, and was stopped there. */
type GitRead = { stdout: string; stderr: string; exitCode: number; pastRecords?: true };

/** How one git child of the check runs. */
interface GitRun {
  /** Aborts the check: the child's process group is killed. */
  signal?: AbortSignal;
  /**
   * The most NUL-terminated records (`-z`) the read takes from stdout; past
   * it the child is killed and the read answers `pastRecords`.
   */
  maxRecords?: number;
  /** The child's environment; the API's own when absent (no lazy fetch, config.ts). */
  env?: NodeJS.ProcessEnv;
  /** Past `maxBytes` of packs in `dir` the child is killed and the read cannot decide. */
  packBound?: { dir: string; maxBytes: number };
}

/**
 * Run git with `input` on its stdin and read its output, at most
 * MAX_GIT_OUTPUT_BYTES of it. The child leads its own process group, and
 * every stop kills the whole group (SIGKILL): an abort, the output, record or
 * pack bound. A process git starts itself, such as the fetch of the bases
 * `index-pack` lacks, dies with it.
 */
function runGitWithInput(args: string[], cwd: string, input: ByteChunks | null, run: GitRun = {}): Promise<GitRead> {
  const { signal, maxRecords, env, packBound } = run;
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({ stdout: '', stderr: 'aborted', exitCode: 1 });
    traceGitCall(args, cwd);
    const child = spawn('git', args, { cwd, detached: true, ...(env ? { env } : {}) });
    const killGroup = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // The group is gone already.
      }
    };
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let written = 0;
    let records = 0;
    let pastRecords = false;
    // A killed child can still write into the quarantine until it exits, and
    // the caller removes the quarantine next: a stopped read answers on `exit`.
    let stopped: string | null = null;
    let exited = false;
    const stoppedRead = (reason: string): GitRead => ({ stdout: '', stderr: reason, exitCode: 1, ...(pastRecords ? { pastRecords: true as const } : {}) });
    const stop = (reason: string) => {
      if (stopped !== null) return;
      stopped = reason;
      out.length = 0;
      err.length = 0;
      killGroup();
      if (exited) resolve(stoppedRead(reason));
    };
    const onAbort = () => stop('aborted');
    signal?.addEventListener('abort', onAbort, { once: true });
    const watch = packBound
      ? setInterval(() => {
          void packBytes(packBound.dir).then((bytes) => {
            if (bytes <= packBound.maxBytes || stopped !== null) return;
            logger.warn('[git-proxy] push check: the quarantine passed its pack bound; git was stopped', { command: args.slice(0, 2).join(' '), maxBytes: packBound.maxBytes });
            stop('the quarantine passed its pack bound');
          });
        }, 50)
      : undefined;
    const settle = () => {
      signal?.removeEventListener('abort', onAbort);
      if (watch) clearInterval(watch);
    };
    const keep = (into: Buffer[]) => (chunk: Buffer) => {
      if (stopped !== null) return;
      written += chunk.length;
      if (written <= MAX_GIT_OUTPUT_BYTES) return void into.push(chunk);
      // Past the bound nothing is read: the child is killed, and the read cannot decide.
      logger.warn('[git-proxy] push check: a git read passed the output bound and was stopped', { command: args.slice(0, 2).join(' ') });
      stop('git output passed the bound');
    };
    const keepOut = keep(out);
    child.stdout.on('data', (chunk: Buffer) => {
      if (stopped === null && maxRecords !== undefined) {
        for (let at = chunk.indexOf(0); at !== -1 && records <= maxRecords; at = chunk.indexOf(0, at + 1)) records += 1;
        if (records > maxRecords) {
          // Past the record bound nothing more is read: the child is killed.
          pastRecords = true;
          stop('git listed more records than the read takes');
          return;
        }
      }
      keepOut(chunk);
    });
    child.stderr.on('data', keep(err));
    child.on('error', (error) => {
      settle();
      resolve({ stdout: '', stderr: error.message, exitCode: 1 });
    });
    // `exit`, not `close`: a process the child started can hold its pipes open after it exits.
    child.on('exit', () => {
      exited = true;
      if (stopped !== null) {
        settle();
        resolve(stoppedRead(stopped));
      }
    });
    child.on('close', (code) => {
      settle();
      if (stopped === null) {
        resolve({ stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), exitCode: code ?? 1 });
      }
    });
    child.stdin.on('error', () => {});
    void writeChunks(child, child.stdin, input);
  });
}

/** The bytes of the packs in `dir`, the temporary ones `index-pack` is writing included. */
async function packBytes(dir: string): Promise<number> {
  let total = 0;
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (!name.endsWith('.pack') && !name.startsWith('tmp_pack_')) continue;
    total += (await stat(join(dir, name)).catch(() => null))?.size ?? 0;
  }
  return total;
}

/**
 * Write `input` to the child's stdin one chunk per write, each after the last
 * drained, then end it: the chunks are never joined. Stops when stdin or the
 * child closes, or when the holder empties `input.chunks` in place (the push
 * let its bytes go).
 */
async function writeChunks(child: ChildProcess, stdin: Writable, input: ByteChunks | null): Promise<void> {
  for (let index = 0; input && index < input.chunks.length; index += 1) {
    if (stdin.destroyed) return;
    if (!stdin.write(input.chunks[index]!)) await drained(child, stdin);
  }
  if (!stdin.destroyed) stdin.end();
}

/** Resolves once `stdin` drains, errors or closes, or the child closes. */
function drained(child: ChildProcess, stdin: Writable): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      stdin.off('drain', done);
      stdin.off('error', done);
      stdin.off('close', done);
      child.off('close', done);
      resolve();
    };
    stdin.once('drain', done);
    stdin.once('error', done);
    stdin.once('close', done);
    child.once('close', done);
  });
}

/**
 * Run a read in the quarantine. An object the mirror's partial store does not
 * hold yet is fetched into the mirror (a real upstream object), then the read
 * runs again. `maxRecords`: as for `runGitWithInput`.
 */
async function quarantineGit(
  quarantine: Quarantine,
  args: string[],
  input: ByteChunks | null = null,
  maxRecords?: number,
): Promise<GitRead> {
  for (let round = 0; ; round += 1) {
    const result = await runGitWithInput(args, quarantine.path, input, { signal: quarantine.signal, maxRecords });
    if (result.exitCode === 0 || round >= MAX_BASE_FETCH_ROUNDS || quarantine.signal?.aborted) return result;
    const missing = missingObjectIdsFromGitError(result.stderr);
    if (missing.length === 0 || quarantine.signal?.aborted) return result;
    await ensureStoreObjects(quarantine.mirror, missing);
  }
}

/** The blob id of the first manifest candidate in `commit`'s tree, or null. */
async function manifestBlob(
  quarantine: Quarantine,
  commit: string,
  candidates: string[],
): Promise<{ path: string; blob: string } | null | 'unknown'> {
  // `-z` and literal: the workspace's `manifest_path` is read as named, never quoted, never a pathspec.
  const listed = await quarantineGit(quarantine, ['--literal-pathspecs', 'ls-tree', '-z', commit, '--', ...candidates]);
  if (listed.exitCode !== 0) return 'unknown';
  const blobs = new Map(lsTreeBlobs(listed.stdout).map((entry) => [entry.path, entry.revision]));
  const path = candidates.find((candidate) => blobs.has(candidate));
  return path ? { path, blob: blobs.get(path)! } : null;
}

/** A temporary bare repository over the mirror; `signal` aborts the check (its git children are killed). */
type Quarantine = { path: string; mirror: string; signal?: AbortSignal };

/**
 * Make the quarantine a partial clone of `url`, the upstream of the mirror's
 * partial store: a base its pack lacks is fetched from there by id, by `git
 * index-pack` alone (every other read of the check runs with no lazy fetch).
 */
async function promisorQuarantine(quarantine: Quarantine, url: string): Promise<boolean> {
  const settings: Array<[string, string]> = [
    ['core.repositoryformatversion', '1'],
    ['extensions.partialClone', 'origin'],
    ['remote.origin.url', url],
    ['remote.origin.promisor', 'true'],
    ['remote.origin.partialclonefilter', 'blob:none'],
  ];
  for (const [key, value] of settings) {
    const set = await runGitWithInput(['config', key, value], quarantine.path, null, { signal: quarantine.signal });
    if (set.exitCode !== 0) return false;
  }
  return true;
}

/**
 * Index `pack` into a temporary bare repository over the project's mirror,
 * run `read` there, and remove it. `undecided` when the pack does not index
 * or `opts.signal` aborts before `read` runs; `read` checks the signal
 * itself. The bases of a thin pack that the mirror's partial store lacks are
 * fetched by `git index-pack` from the store's upstream, into the quarantine
 * only (`promisorQuarantine`), within the check's time bound and
 * MAX_QUARANTINE_PACK_BYTES. A pack does not index when git refuses it, or a
 * base cannot be fetched within those bounds. Without a pack (a push of
 * commits the upstream already holds) the new tips' trees are fetched into
 * the mirror instead. `opts.repoPath`: the mirror, already refreshed by the
 * caller.
 */
async function inQuarantine<T>(
  project: GitBackedProject,
  updates: readonly { oldSha: string; newSha: string }[],
  pack: ByteChunks | null,
  undecided: T,
  read: (quarantine: Quarantine) => Promise<T>,
  opts: { repoPath?: string; signal?: AbortSignal } = {},
): Promise<T> {
  const aborted = () => opts.signal?.aborted === true;
  const repoPath = opts.repoPath ?? (await refreshMirror(project));
  if (aborted()) return undecided;
  const path = await mkdtemp(join(tmpdir(), 'kortix-push-check-'));
  const quarantine: Quarantine = { path, mirror: repoPath, ...(opts.signal ? { signal: opts.signal } : {}) };
  try {
    const init = await runGitWithInput(['init', '--bare', '--quiet', path], tmpdir(), null, { signal: opts.signal });
    if (init.exitCode !== 0) return undecided;
    await writeFile(join(path, 'objects', 'info', 'alternates'), `${join(repoPath, 'objects')}\n`);
    // A thin pack's deltas name bases the client knew the server has: the old
    // tips' commits (by id: a branch the mirror did not fetch), trees and files.
    // Each mirror fetch takes no signal: none starts after the abort.
    const oldTips = updates.map((u) => u.oldSha).filter((sha) => !ZERO_SHA.test(sha));
    if (oldTips.length > 0) {
      if (aborted()) return undecided;
      await ensureStoreObjects(repoPath, oldTips).catch(() => {});
      if (aborted()) return undecided;
      await ensureCommitTrees(repoPath, oldTips).catch(() => {});
    }
    if (aborted()) return undecided;
    if (!pack) {
      await ensureCommitTrees(repoPath, updates.map((u) => u.newSha)).catch(() => {});
      return await read(quarantine);
    }
    // The rest of a thin pack's bases: `git index-pack` fetches what the partial
    // store lacks from its upstream, into the quarantine. A store that is not
    // partial holds every base.
    const upstream = await partialStoreUpstream(repoPath).catch(() => null);
    if (aborted()) return undecided;
    let env: NodeJS.ProcessEnv | undefined;
    if (upstream) {
      if (!(await promisorQuarantine(quarantine, upstream.url))) return undecided;
      env = childProcessEnv({ ...upstream.env, GIT_TERMINAL_PROMPT: '0' });
      // The one git command of the API that fetches on its own: with the store's
      // credential, the check's time bound and a pack bound (config.ts sets
      // GIT_NO_LAZY_FETCH for every other one).
      delete env.GIT_NO_LAZY_FETCH;
    }
    const indexed = await runGitWithInput(['index-pack', '--stdin', '--fix-thin'], path, pack, {
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(env ? { env } : {}),
      packBound: { dir: join(path, 'objects', 'pack'), maxBytes: MAX_QUARANTINE_PACK_BYTES },
    });
    if (indexed.exitCode !== 0) {
      logger.warn('[git-proxy] push check skipped: the pack did not index', {
        projectId: project.projectId,
        stderr: indexed.stderr.slice(0, 300),
      });
      return undecided;
    }
    return await read(quarantine);
  } finally {
    await rm(path, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * The paths a push changes on a ref: old tip to new tip. A new ref is
 * compared with where it left the default branch (`defaultTip`): their merge
 * base, or the default tip itself when they share no commit. Never a listing
 * of the whole tree. Null when git cannot list them, or a new ref has no
 * default branch to compare with; 'past-bound' when git lists more than
 * MAX_CHANGED_PATHS_PER_REF of them (it is stopped there).
 */
async function changedPaths(
  quarantine: Quarantine,
  update: { oldSha: string; newSha: string },
  defaultTip: string | null,
): Promise<string[] | null | 'past-bound'> {
  let base = update.oldSha;
  if (ZERO_SHA.test(base)) {
    if (!defaultTip) return null;
    const merged = await quarantineGit(quarantine, ['merge-base', defaultTip, update.newSha]);
    const mergeBase = merged.stdout.trim();
    base = merged.exitCode === 0 && /^[0-9a-f]{40,64}$/.test(mergeBase) ? mergeBase : defaultTip;
    if (quarantine.signal?.aborted) return null;
    await ensureCommitTrees(quarantine.mirror, [base]).catch(() => {});
  }
  const listed = await quarantineGit(quarantine, ['diff-tree', '-r', '-z', '--no-renames', '--name-only', base, update.newSha], null, MAX_CHANGED_PATHS_PER_REF);
  if (listed.pastRecords) return 'past-bound';
  return listed.exitCode === 0 ? listed.stdout.split('\0').filter(Boolean) : null;
}

async function check(
  project: GitBackedProject,
  update: { oldSha: string; newSha: string },
  pack: ByteChunks,
  signal: AbortSignal,
): Promise<PushedManifestError | null> {
  const candidates = manifestCandidatePaths(project.manifestPath);
  return inQuarantine(project, [update], pack, null, async (quarantine) => {
    const pushed = await manifestBlob(quarantine, update.newSha, candidates);
    if (pushed === null || pushed === 'unknown') return null;
    if (!ZERO_SHA.test(update.oldSha)) {
      const before = await manifestBlob(quarantine, update.oldSha, candidates);
      // The push does not change the file: nothing to check.
      if (before !== 'unknown' && before?.blob === pushed.blob) return null;
    }
    // The size first: a manifest too large to parse is refused unread, with the parser's own error.
    const size = await quarantineGit(quarantine, ['cat-file', '-s', pushed.blob]);
    if (size.exitCode !== 0) return null;
    if (Number(size.stdout.trim()) > MAX_MANIFEST_BYTES) {
      return { path: pushed.path, message: yamlTextTooLargeMessage(YAML_TEXT_MAX_CHARS), line: 1, column: 1 };
    }
    const shown = await quarantineGit(quarantine, ['cat-file', 'blob', pushed.blob]);
    if (shown.exitCode !== 0) return null;
    try {
      parseManifestText(shown.stdout);
      return null;
    } catch (err) {
      if (!isManifestSyntaxError(err)) return null;
      const error: PushedManifestError = { path: pushed.path, message: err.message };
      if (err.line !== undefined) error.line = err.line;
      if (err.column !== undefined) error.column = err.column;
      return error;
    }
  }, { signal });
}

/**
 * The paths each ref of a push changes (ref name to paths), read from its
 * pack, which is indexed once for every ref.
 *
 * The default branch: every path that differs from its old tip to its new
 * tip. Any other ref: the paths it changes (old tip to new tip; a new ref
 * from its merge base with the default branch) that ALSO differ between the
 * default branch's current tip and the ref's new tip (a path on one side
 * only differs). A branch rebased onto, or merged with, a main that moved
 * therefore reports none of main's own changes, only its own. One more
 * `diff-tree` per moved ref that changes a path; never a whole-tree listing.
 * Each `diff-tree` read lists at most MAX_CHANGED_PATHS_PER_REF paths: past
 * it git is stopped and the ref is undecided (the default branch: the answer
 * is null; any other ref: its paths are null).
 *
 * The check fetches the default branch tip only (bounded by
 * `CHECK_TIMEOUT_MS`), plus the old tips a thin pack needs, by id; `git
 * index-pack` fetches the pack's other missing bases. Another
 * ref is compared with the default tip only when this check's own fetch
 * proved it (`provenMirrorTip`, no proof older than the fetch's start): a
 * failed fetch leaves the old mirror, and an earlier proof does not see a
 * move made since. Without that proof the default branch is still decided by
 * its own change, and every other ref is undecided: its paths are null (the
 * caller forwards it, best effort). The check then has its own
 * `CHECK_TIMEOUT_MS`; past it the answer is null, no git child or mirror
 * fetch starts, and the running git children are killed. The caller bounds
 * the number of refs.
 *
 * Null when the check cannot decide the default branch, or cannot decide at
 * all: the fetch misses its deadline, the pack does not index (git refuses it,
 * or a base cannot be fetched within the bounds), a git read fails or passes
 * `MAX_GIT_OUTPUT_BYTES`, the default branch changes more than
 * `MAX_CHANGED_PATHS_PER_REF` paths, or the budget passes. The caller decides
 * what null means. `pack` may be the chunks the push gate holds: they are written to
 * `git index-pack` as they are.
 */
export async function pushedChangedPathsByRef(
  project: GitBackedProject,
  updates: readonly { ref: string; oldSha: string; newSha: string }[],
  pack: Uint8Array | ByteChunks | null,
): Promise<Map<string, string[] | null> | null> {
  const chunks = pack ? (pack instanceof Uint8Array ? byteChunks(pack) : pack) : null;
  // The default branch tip only, never the whole mirror: a session push must
  // not pay a fetch of every branch. The fetch shares the mirror's lock with
  // other readers, so it cannot be aborted; it has its own bound.
  const fetchStartedAt = Date.now();
  const repoPath = await withDeadline(
    refreshMirror(project, true, { freshRef: project.defaultBranch, branchOnly: true }),
    CHECK_TIMEOUT_MS,
  ).catch((error) => {
    logger.warn('[git-proxy] push path check: the default branch could not be fetched', {
      projectId: project.projectId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  });
  if (!repoPath) return null;
  const defaultRef = `refs/heads/${project.defaultBranch}`;
  // Another ref is compared with the default tip, so a stale tip would hide
  // or invent config changes on it.
  const others = updates.filter((u) => u.ref !== defaultRef);
  let defaultTip: string | null = null;
  if (others.length > 0) {
    defaultTip = await provenMirrorTip(project, project.defaultBranch, fetchStartedAt).catch(() => null);
    if (!defaultTip) {
      logger.warn('[git-proxy] push path check: the default branch tip is not proven fresh; refs other than the default branch are forwarded unchecked', {
        projectId: project.projectId,
        refs: others.length,
      });
    }
  }
  const checked = defaultTip ? updates : updates.filter((u) => u.ref === defaultRef);
  const undecided = defaultTip ? [] : others;
  if (checked.length === 0) return new Map(undecided.map((u) => [u.ref, null]));
  // The check's budget starts after the fetch. Past it the answer is null,
  // every git child is killed, no git child or mirror fetch starts, and the
  // loop stops (a mirror fetch already in flight ends on its own timeout).
  const abort = new AbortController();
  const read = async (quarantine: Quarantine): Promise<Map<string, string[] | null> | null> => {
    const byRef = new Map<string, string[] | null>(undecided.map((u) => [u.ref, null]));
    // A read past MAX_CHANGED_PATHS_PER_REF leaves its ref undecided. The
    // default branch then cannot be decided: the answer is null. Any other
    // ref gets null paths: it is forwarded unchecked.
    const pastBound = (ref: string) =>
      logger.warn('[git-proxy] push path check: a ref changes more paths than the check lists; it is undecided', {
        projectId: project.projectId,
        defaultBranch: ref === defaultRef,
        maxPaths: MAX_CHANGED_PATHS_PER_REF,
      });
    for (const update of checked) {
      if (abort.signal.aborted) return null;
      const paths = await changedPaths(quarantine, update, defaultTip);
      if (!paths) return null;
      if (paths === 'past-bound') {
        pastBound(update.ref);
        if (update.ref === defaultRef) return null;
        byRef.set(update.ref, null);
        continue;
      }
      if (update.ref === defaultRef || !defaultTip || paths.length === 0) {
        byRef.set(update.ref, paths);
        continue;
      }
      // Bounded too: a ref far from the default branch differs from its tip in many paths.
      const differs = await quarantineGit(quarantine, ['diff-tree', '-r', '-z', '--no-renames', '--name-only', defaultTip, update.newSha], null, MAX_CHANGED_PATHS_PER_REF);
      if (differs.pastRecords) {
        pastBound(update.ref);
        byRef.set(update.ref, null);
        continue;
      }
      if (differs.exitCode !== 0) return null;
      const fromDefault = new Set(differs.stdout.split('\0').filter(Boolean));
      byRef.set(update.ref, paths.filter((path) => fromDefault.has(path)));
    }
    return abort.signal.aborted ? null : byRef;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      abort.abort();
      resolve(null);
    }, CHECK_TIMEOUT_MS);
  });
  try {
    return await Promise.race([
      inQuarantine(project, updates, chunks, null, read, { repoPath, signal: abort.signal }).catch((error) => {
        logger.warn('[git-proxy] push path check failed', {
          projectId: project.projectId,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      }),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** `work`, or a rejection once `ms` passes (`work` itself goes on). */
function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

/**
 * The syntax error of the manifest a push to the default branch would land,
 * or null: the file parses, the push does not change it, or the check could
 * not decide (it never blocks on its own failure). It cannot decide in the
 * cases `pushedChangedPathsByRef` names, and when a read of the file fails.
 * Past `CHECK_TIMEOUT_MS` the answer is null, the check's git children are
 * killed and none starts. `pack` may be the chunks the push gate holds.
 */
export async function pushedManifestSyntaxError(
  project: GitBackedProject,
  update: { oldSha: string; newSha: string },
  pack: Uint8Array | ByteChunks,
): Promise<PushedManifestError | null> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      logger.warn('[git-proxy] push manifest check timed out; the push is forwarded', { projectId: project.projectId });
      abort.abort();
      resolve(null);
    }, CHECK_TIMEOUT_MS);
  });
  try {
    return await Promise.race([
      check(project, update, pack instanceof Uint8Array ? byteChunks(pack) : pack, abort.signal).catch((error) => {
        logger.warn('[git-proxy] push manifest check failed; the push is forwarded', {
          projectId: project.projectId,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      }),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The one-line reason git prints after `! [remote rejected]`. */
export function pushedManifestRefusal(error: PushedManifestError): string {
  const at = error.line ? `${error.path}:${error.line}${error.column ? `:${error.column}` : ''}` : error.path;
  return `${at} is not valid YAML (${error.message}). Fix it, check with \`kortix validate\`, and push again`;
}
