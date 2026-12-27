/**
 * A per-project count of the git processes the API starts on a project's git
 * store, written to the log as one line per project about once a minute
 * (Config Volume Plan P3.11).
 *
 *   config git reads { project_id, reads, by_op: { fetch: 2, 'ls-tree': 9 }, window_s: 60, process_role: 'web' }
 *
 * What the line counts: every git process the API starts on the project's
 * store directory (`repoCachePath(project)`), whoever asked for it (a config
 * read, a session start, a connector call, a trigger sweep, the file browser,
 * a snapshot, a config write), plus the `ls-remote` calls in `branches.ts`
 * (`listBranches`, `resolveRemoteBranchTip`), plus each read the git proxy
 * (`/v1/git/<project>`) forwards to the git host for a box: `info-refs` and
 * `upload-pack`. A push forwarded by the proxy is not counted, nor is a
 * request the proxy refuses before it forwards. `by_op` says which kind. So a project that nobody uses and that
 * is served from its config volume shows no line. A project with other
 * traffic shows the other traffic too: read `by_op`, and join a time range
 * with the request log for that `project_id`.
 *
 * How: `traceGitCall` (`git-trace.ts`) is called by the API's git helpers
 * (`runGit`, `runGitCapture`, `runGitBuffer`, the object-store fetches, the
 * snapshot, release-tree, archive and migration paths). It passes the
 * subcommand and the directory here. A project's store path is registered by
 * `repoCachePath` ({@link registerGitStore}), so a call whose directory (or,
 * for a clone, destination argument) is a registered store counts for that
 * project. A caller that has the project but no store directory
 * (`git ls-remote <url>`) passes `projectId` itself.
 *
 * What the count cannot see:
 * - a read that starts no process: the in-memory read cache
 *   (`projects/git/read-cache.ts`) and a mirror that is inside its refresh
 *   interval answer without git. "No line" is not "0 reads" when there was no
 *   traffic either;
 * - work in a scratch, quarantine or checkout folder (a release tree build, a
 *   push check, a snapshot checkout): that folder is not a project store.
 *   Its read of the store through `file://` or alternates is not counted; the
 *   `refreshMirror` before it is;
 * - git work that belongs to no project store: scaffold, seed and eval-task
 *   repositories, and the provisioning and migration copies (they pass the
 *   trace and are not attributed);
 * - a process killed before `shutdown()` flushes (a graceful exit writes the
 *   open window).
 *
 * `op` comes from a fixed set ({@link KNOWN_OPS}: the git subcommands the API
 * runs, and the two proxy ops); anything else counts as `other`, so a line
 * never carries a path, a ref, a branch name or a URL: it carries the project
 * id only. Writes and housekeeping ({@link NOT_READS}) are not
 * counted. `merge-tree` is counted: it answers a question (does this merge
 * conflict, and what is the result), and the objects it writes are a side
 * effect of that read.
 *
 * A read adds to the open window. The window closes, and its lines are
 * written, on the first read after it is 60 s old; a one-shot timer closes it
 * at 60 s when no read follows. No loop runs: the timer exists while a window
 * holds reads. A failure in the counter never fails the read.
 *
 * After the per-project lines, a closed window writes one JSON line to stdout
 * (never to Better Stack), the sum of the window over every project:
 *
 *   {"kortix_metric":"config_git_reads","reads":11,"projects":2,"window_s":60,"process_role":"web"}
 *
 * A CloudWatch metric filter cannot read a number out of a `config git reads`
 * line (it is not a JSON event); it reads `reads` from this line. The filter
 * and the alarm on it are `config-watch-alarms.tf` in
 * `infra/terraform/compliance-monitoring`.
 */
import { config } from '../config';
import { logger } from './logger';
import { runOutsideRequestContext } from './request-context';

export const CONFIG_GIT_READS_WINDOW_MS = 60_000;

/** Git subcommands that write, or only set up a repository: not reads. */
const NOT_READS = new Set([
  '-',
  '--version',
  'add',
  'branch',
  'checkout',
  'commit',
  'commit-tree',
  'config',
  'gc',
  'hash-object',
  'fast-import',
  'index-pack',
  'init',
  'mktag',
  'mktree',
  'mv',
  'pack-refs',
  'prune',
  'push',
  'read-tree',
  'remote',
  'repack',
  'rm',
  'symbolic-ref',
  'tag',
  'unpack-objects',
  'update-index',
  'update-ref',
  'write-tree',
]);

/**
 * The ops a line may name: every git subcommand the API runs, and the proxy's
 * `info-refs` and `upload-pack`. An op outside it (an option value that slipped
 * past `git-trace.ts`, a branch name) counts as `other`.
 */
const KNOWN_OPS = new Set([
  'add', 'archive', 'branch', 'cat-file', 'check-attr', 'checkout', 'clone', 'commit', 'commit-tree', 'config',
  'count-objects', 'describe', 'diff', 'diff-tree', 'fast-import', 'fetch', 'for-each-ref', 'gc', 'grep',
  'hash-object', 'index-pack', 'info-refs', 'init', 'log', 'ls-files', 'ls-remote', 'ls-tree', 'merge', 'merge-base',
  'merge-tree', 'mktag', 'mktree', 'mv', 'name-rev', 'pack-objects', 'pack-refs', 'prune', 'push', 'read-tree',
  'remote', 'repack', 'reset', 'rev-list', 'rev-parse', 'rm', 'show', 'show-ref', 'status', 'symbolic-ref', 'tag',
  'unpack-objects', 'update-index', 'update-ref', 'upload-pack', 'write-tree',
]);

export type ProcessRole = 'web' | 'worker' | 'all';
// A worker process runs `src/worker.ts`; its `KORTIX_PROCESS_ROLE` stays `all`, so boot names it.
let processRole: ProcessRole | undefined;

/** Name this process on the lines it writes. The worker entry calls it with `worker`. */
export function setConfigGitReadsProcessRole(role: ProcessRole | undefined): void {
  processRole = role;
}

/** Start a one-shot timer; returns its cancel. A test passes its own. */
type Scheduler = (run: () => void, ms: number) => () => void;
const realScheduler: Scheduler = (run, ms) => {
  const handle = setTimeout(run, ms);
  handle.unref?.();
  return () => clearTimeout(handle);
};
let schedule: Scheduler = realScheduler;

/** For tests: the timer of the window; no argument restores the real one. */
export function setConfigGitReadsScheduler(scheduler?: Scheduler): void {
  schedule = scheduler ?? realScheduler;
}

/** Write one metric line. Stdout only: the CloudWatch log group reads it, Better Stack does not. */
type MetricWriter = (line: string) => void;
const stdoutWriter: MetricWriter = (line) => void process.stdout.write(`${line}\n`);
let writeMetric: MetricWriter = stdoutWriter;

/** For tests: where the metric line goes; no argument restores stdout. */
export function setConfigGitReadsMetricWriter(writer?: MetricWriter): void {
  writeMetric = writer ?? stdoutWriter;
}

const MAX_STORES = 20_000;
// replica-local: the stores live on this replica's disk.
const storeProjects = new Map<string, string>();

/** Remember that the git store at `path` belongs to `projectId`. */
export function registerGitStore(path: string, projectId: string): void {
  if (storeProjects.get(path) === projectId) return;
  storeProjects.delete(path);
  storeProjects.set(path, projectId);
  if (storeProjects.size > MAX_STORES) storeProjects.delete(storeProjects.keys().next().value!);
}

// replica-local: reads this replica made in the open window, per project and op.
const reads = new Map<string, Map<string, number>>();
let windowStartedAt: number | undefined;
let cancelTimer: (() => void) | undefined;

function storeOwner(cwd: string | undefined, args: readonly string[] | undefined): string | undefined {
  const direct = cwd === undefined ? undefined : storeProjects.get(cwd);
  if (direct !== undefined || !args) return direct;
  // A clone names its store as an argument and has no directory.
  for (const arg of args) {
    const projectId = storeProjects.get(arg);
    if (projectId !== undefined) return projectId;
  }
  return undefined;
}

/**
 * Write the open window's lines and start a new window. Called by the timer,
 * by the first read after the window is over, and by `shutdown()`. Never
 * throws: a window whose lines cannot be written is dropped, and the next
 * window starts empty.
 */
export function flushConfigGitReads(now = Date.now()): void {
  try {
    cancelTimer?.();
    cancelTimer = undefined;
    const closed = [...reads];
    reads.clear();
    const windowSeconds = Math.max(1, Math.round((now - (windowStartedAt ?? now)) / 1000));
    windowStartedAt = undefined;
    const role = processRole ?? config.KORTIX_PROCESS_ROLE;
    let windowReads = 0;
    // The logger adds the fields of the request that happens to flush: this line belongs to none.
    runOutsideRequestContext(() => {
      for (const [projectId, byOp] of closed) {
        let total = 0;
        for (const count of byOp.values()) total += count;
        windowReads += total;
        logger.info('config git reads', { project_id: projectId, reads: total, by_op: Object.fromEntries(byOp), window_s: windowSeconds, process_role: role });
      }
    });
    if (closed.length > 0) {
      writeMetric(JSON.stringify({ kortix_metric: 'config_git_reads', reads: windowReads, projects: closed.length, window_s: windowSeconds, process_role: role }));
    }
  } catch {
    // A log that cannot be written changes nothing for the caller; this window's counts are lost.
    cancelTimer = undefined;
    reads.clear();
    windowStartedAt = undefined;
  }
}

/**
 * Count one git read. `op` is the git subcommand. The project is `projectId`
 * when the caller knows it, else the owner of the store named by `cwd` or
 * `args`. Never throws.
 */
export function recordConfigGitRead(input: { op: string; cwd?: string; args?: readonly string[]; projectId?: string }, now = Date.now()): void {
  try {
    if (NOT_READS.has(input.op)) return;
    const projectId = input.projectId ?? storeOwner(input.cwd, input.args);
    if (projectId === undefined) return;
    if (windowStartedAt !== undefined && now - windowStartedAt >= CONFIG_GIT_READS_WINDOW_MS) flushConfigGitReads(now);
    if (windowStartedAt === undefined) {
      windowStartedAt = now;
      cancelTimer = schedule(() => flushConfigGitReads(), CONFIG_GIT_READS_WINDOW_MS);
    }
    const op = KNOWN_OPS.has(input.op) ? input.op : 'other';
    const byOp = reads.get(projectId) ?? new Map<string, number>();
    byOp.set(op, (byOp.get(op) ?? 0) + 1);
    reads.set(projectId, byOp);
  } catch {
    // A counter that fails changes nothing for the caller.
  }
}

/** For tests: drop the open window and every registered store, with no log line. */
export function resetConfigGitReads(): void {
  cancelTimer?.();
  cancelTimer = undefined;
  processRole = undefined;
  reads.clear();
  storeProjects.clear();
  windowStartedAt = undefined;
}
