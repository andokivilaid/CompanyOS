import { loadRegistry, sh, which, repoRoot, removeWorktree, WT_HOME, psTable, cwdTable, listenPorts, ARTIFACT_DIRS, sweepBusy, parsePorcelain, meaningfulChanges, isNoise, lastActivity, decideAutoclean, parseDfFreeBytes, autocleanPass, decideCap, capOwnerDir, cacheTrims, installRunning, RECENT_WRITE_MIN, parseWorktreePorcelain, isClaudeWorktree, lockState, procStatStart, mergedPrIndex, prCovering, decideBranch, type AutocleanCandidate, type AutocleanVerdict, type AutocleanConfig, type AutocleanPass, type CapDir, type CapVerdict, type CacheTrim, type LockState, type MergedPr, type SlotEntry } from '../lib';
import { existsSync, rmSync, statSync, fstatSync, linkSync, openSync, closeSync, writeFileSync, readFileSync, renameSync } from 'node:fs';
import { removeBuildDir } from './mounts';
import { basename, dirname, join as joinPath } from 'node:path';

/**
 * What a checkout's git state says about it. Impure: runs `git` with
 * --no-optional-locks so the probe never refreshes the index (a refreshed
 * index used to read as "active 1m ago").
 */
interface CheckoutProbe {
  /** changed tracked + untracked (non-ignored) files that are not NOISE_PATHS. */
  meaningful: string[];
  /** NOISE_PATHS entries with a change, restorable with `git checkout --`. */
  noise: string[];
  headCommitMs: number | null;
  /** commits on HEAD (and the registered branch) that no remote ref contains; null when unknown. */
  unpushed: number | null;
  changedMtimesMs: number[];
}
const git = (path: string, ...args: string[]) => sh(['git', '--no-optional-locks', '-C', path, ...args]);
export function probeCheckout(path: string, branch?: string): CheckoutProbe {
  const entries = parsePorcelain(git(path, 'status', '--porcelain').stdout);
  const meaningful = meaningfulChanges(entries);
  const noise = entries.filter((x) => isNoise(x.path) && x.xy !== '??').map((x) => x.path);
  const changedMtimesMs: number[] = [];
  for (const x of meaningful.slice(0, 500)) {
    try { changedMtimesMs.push(statSync(joinPath(path, x.path)).mtimeMs); } catch {}
  }
  const head = Number(git(path, 'log', '-1', '--format=%ct').stdout.trim());
  const refs = ['HEAD', ...(branch && git(path, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`).ok ? [`refs/heads/${branch}`] : [])];
  const up = git(path, 'rev-list', '--count', ...refs, '--not', '--remotes');
  const unpushed = up.ok && /^\d+$/.test(up.stdout.trim()) ? Number(up.stdout.trim()) : null;
  return {
    meaningful: meaningful.map((x) => x.path), noise,
    headCommitMs: Number.isFinite(head) && head > 0 ? head * 1000 : null,
    unpushed, changedMtimesMs,
  };
}

/** `find` inside one checkout, skipping node_modules, .git and nested worktrees (.claude/worktrees/*). */
export function findIn(wt: string, wts: string[], ...test: string[]): string[] {
  const nested = wts.filter((o) => o !== wt && o.startsWith(`${wt}/`)).flatMap((o) => ['-path', o, '-prune', '-o']);
  return sh(['find', wt, ...nested, '(', '-name', 'node_modules', '-o', '-name', '.git', ')', '-prune', '-o', ...test]).stdout
    .split('\n').filter(Boolean);
}
/** ARTIFACT_DIRS in one checkout, minus anything under a src/ dir and any dir that holds a tracked file. */
export function artifactDirs(wt: string, wts: string[]): string[] {
  return findIn(wt, wts, '-type', 'd', '(', ...ARTIFACT_DIRS.flatMap((n, i) => (i ? ['-o', '-name', n] : ['-name', n])), ')', '-prune', '-print')
    .filter((d) => !d.slice(wt.length).includes('/src/'))
    .filter((d) => !sh(['git', '-C', wt, 'ls-files', '--', d]).stdout.trim());
}
export const recentWrite = (dir: string, minutes: number) => sh(['find', dir, '-type', 'f', '-mmin', `-${minutes}`, '-print', '-quit']).stdout.trim() !== '';
export const duKb = (d: string) => Number(sh(['du', '-sk', d]).stdout.split('\t')[0]) || 0;
/** The primary checkout: the directory that holds the shared `.git`. */
export function primaryRoot(): string {
  const common = sh(['git', 'rev-parse', '--path-format=absolute', '--git-common-dir']).stdout.trim();
  return common ? dirname(common) : repoRoot();
}

const AUTOCLEAN_LOCK = joinPath(WT_HOME, 'autoclean.lock');
const AUTOCLEAN_LOCK_STALE_MS = 15 * 60_000;
/** One autoclean at a time on the box. A second caller skips instead of waiting. */
export function tryAutocleanLock(): (() => void) | null {
  const acquire = () => {
    const fd = openSync(AUTOCLEAN_LOCK, 'wx');
    writeFileSync(fd, String(process.pid));
    closeSync(fd);
    return () => { try { rmSync(AUTOCLEAN_LOCK, { force: true }); } catch {} };
  };
  try { return acquire(); } catch { /* held, or stale: break a stale lock below */ }
  try {
    breakStaleAutocleanLock();
    return acquire();
  } catch { return null; }
}
/**
 * Removes the autoclean lock only when it is older than 15 min. Never
 * stat-then-delete by path: another caller can break and re-take the lock in
 * between, and the delete would remove its fresh lock. The age is read from an
 * open descriptor, the lock is moved aside with one atomic rename, and the moved
 * file is deleted only when it is the same inode that was found stale. A fresh
 * lock moved by mistake is linked back.
 */
function breakStaleAutocleanLock(): void {
  const fd = openSync(AUTOCLEAN_LOCK, 'r');
  let ino: number;
  try {
    const st = fstatSync(fd);
    if (Date.now() - st.mtimeMs <= AUTOCLEAN_LOCK_STALE_MS) return;
    ino = st.ino;
  } finally { closeSync(fd); }
  const moved = `${AUTOCLEAN_LOCK}.stale-${process.pid}`;
  renameSync(AUTOCLEAN_LOCK, moved);
  const movedFd = openSync(moved, 'r');
  try {
    if (fstatSync(movedFd).ino !== ino) { try { linkSync(moved, AUTOCLEAN_LOCK); } catch {} }
  } finally { closeSync(movedFd); }
  rmSync(moved, { force: true });
}

/** A checkout autoclean may touch: a registry slot, or a Claude Code isolation worktree. */
interface Checkout {
  kind: 'slot' | 'claude';
  /** slot name, or `claude:<id>`. */
  name: string;
  path: string;
  branch?: string;
  entry?: SlotEntry;
  lock: LockState;
}
interface AutocleanPlan {
  verdict: AutocleanVerdict;
  checkout: Checkout;
  sweepDirs: string[];
  sweepKb: number;
  cap: CapVerdict[];
  unpushed: number | null;
  merged: boolean;
}
interface BranchPlan { name: string; remove: boolean; why: string }
export interface FullPlan {
  pass: AutocleanPass;
  freeBytes: number | null;
  plans: AutocleanPlan[];
  branches: BranchPlan[];
  trims: CacheTrim[];
  trimsBlocked: boolean;
}

const MERGED_CACHE = joinPath(WT_HOME, 'merged-prs.json');
const MERGED_CACHE_TTL_MS = 10 * 60_000;
let mergedIdx: Map<string, MergedPr[]> | null | undefined;
/**
 * Recently merged PRs of the repo, by head branch: one `gh` call (~6 s for
 * 500 PRs), cached for 10 minutes so `create`/`start` rarely pay it. Null when
 * `gh` is missing, signed out or offline: callers fall back to git.
 */
function mergedPrs(root: string): Map<string, MergedPr[]> | null {
  if (mergedIdx !== undefined) return mergedIdx;
  try {
    // Age and content from one descriptor: a stat-then-read by path could read
    // a cache another process replaced in between (CodeQL js/file-system-race).
    const fd = openSync(MERGED_CACHE, 'r');
    try {
      if (Date.now() - fstatSync(fd).mtimeMs < MERGED_CACHE_TTL_MS) return (mergedIdx = mergedPrIndex(readFileSync(fd, 'utf8')));
    } finally { closeSync(fd); }
  } catch {}
  if (!which('gh')) return (mergedIdx = null);
  const r = sh(['gh', 'pr', 'list', '--state', 'merged', '--limit', '500', '--json', 'number,headRefName,headRefOid'], { cwd: root });
  if (!r.ok) return (mergedIdx = null);
  // Write aside and rename into place: a reader never sees a half-written
  // cache, and the write never races the read above (CodeQL js/file-system-race).
  try {
    const tmp = `${MERGED_CACHE}.${process.pid}.tmp`;
    writeFileSync(tmp, r.stdout);
    renameSync(tmp, MERGED_CACHE);
  } catch {}
  return (mergedIdx = mergedPrIndex(r.stdout));
}

/**
 * Every file the branch changed (merge-base..tip) is identical in origin/dev:
 * merging it would change nothing. Catches a squash merge when `gh` is not
 * available. Rename detection is off (it costs minutes on old branches).
 */
function treeInDev(root: string, tip: string): boolean {
  const mb = sh(['git', '-C', root, 'merge-base', 'origin/dev', tip]).stdout.trim();
  if (!mb) return false;
  const files = sh(['git', '-C', root, 'diff', '--no-renames', '--name-only', '-z', mb, tip]).stdout.split('\0').filter(Boolean);
  if (!files.length) return true;
  if (files.length > 2000) return false;
  const ls = (ref: string) => sh(['git', '-C', root, 'ls-tree', '-r', '--full-tree', ref, '--', ...files]);
  const a = ls('origin/dev'), b = ls(tip);
  return a.ok && b.ok && a.stdout === b.stdout;
}

/**
 * Is the work on `tip` in dev? In order: the tip is an ancestor of origin/dev;
 * a merged PR for `branch` covers the tip (`prCovering`); without `gh`, every
 * changed file matches origin/dev (`treeInDev`, only when the branch has
 * commits on no remote).
 */
function branchMerged(root: string, branch: string | undefined, tip: string | undefined, unpushed: number | null): boolean {
  if (!tip) return false;
  if (sh(['git', '-C', root, 'merge-base', '--is-ancestor', tip, 'origin/dev']).ok) return true;
  const idx = mergedPrs(root);
  if (idx) {
    if (!branch) return false;
    return prCovering(idx.get(branch), tip, (oid) => {
      if (!sh(['git', '-C', root, 'cat-file', '-e', `${oid}^{commit}`]).ok) return null;
      const r = sh(['git', '-C', root, 'rev-list', '--count', tip, '--not', oid, '--remotes']);
      return r.ok && /^\d+$/.test(r.stdout.trim()) ? Number(r.stdout.trim()) : null;
    }) !== null;
  }
  return unpushed !== 0 && treeInDev(root, tip);
}

/** Start time of a live pid (Linux /proc), undefined when alive but unknowable, null when gone. Signal 0 only probes. */
function procStart(pid: number): string | null | undefined {
  try { process.kill(pid, 0); } catch (e: any) { return e?.code === 'EPERM' ? undefined : null; }
  try { return procStatStart(readFileSync(`/proc/${pid}/stat`, 'utf8')) ?? undefined; } catch { return undefined; }
}

const mtimeMs = (p: string) => { try { return statSync(p).mtimeMs; } catch { return NaN; } };
const isoOr = (ms: number) => (Number.isFinite(ms) ? new Date(ms).toISOString() : undefined);

function freeBytesOf(dir: string): number | null {
  return parseDfFreeBytes(sh(['df', '-Pk', dir]).stdout);
}

/** Build output dirs of one checkout, with size, for the cap rule. `skip` = dirs already being swept. */
function capDirsOf(path: string, wts: string[], cwds: string[], commands: string[], capBytes: number, skip: Set<string>): CapDir[] {
  return artifactDirs(path, wts).filter((d) => !skip.has(d)).map((d) => {
    const kb = duKb(d);
    const over = kb * 1024 > capBytes;
    return { dir: d, kb, recentWrite: over && recentWrite(d, RECENT_WRITE_MIN), pkgBusy: over && sweepBusy(capOwnerDir(d), cwds, commands) };
  });
}

/**
 * Probe every registry slot and every Claude Code isolation worktree, and
 * decide. Never touches the primary checkout, a worktree git does not list,
 * or a git worktree outside the registry and `<primary>/.claude/worktrees/`
 * (scratchpad checkouts).
 */
export function planAutoclean(cfg: AutocleanConfig, current: string | undefined, measure: boolean): FullPlan {
  const reg = loadRegistry();
  const primary = primaryRoot();
  const freeBytes = freeBytesOf(dirname(primary));
  const pass = autocleanPass(cfg, freeBytes);
  const live = listenPorts();
  const ps = psTable();
  const cwds = cwdTable().map((r) => r.cwd);
  const commands = ps.map((r) => r.command);
  const gitWts = parseWorktreePorcelain(sh(['git', '-C', primary, 'worktree', 'list', '--porcelain']).stdout);
  const wts = gitWts.map((w) => w.path);
  const now = Date.now();
  const commonDir = joinPath(primary, '.git');

  const checkouts: Checkout[] = Object.entries(reg.slots).map(([name, e]) => ({ kind: 'slot', name, path: e.path, branch: e.branch, entry: e, lock: 'none' }));
  for (const w of gitWts) {
    if (!isClaudeWorktree(w.path, primary) || checkouts.some((c) => c.path === w.path)) continue;
    checkouts.push({ kind: 'claude', name: `claude:${basename(w.path)}`, path: w.path, branch: w.branch, lock: lockState(w.locked, procStart) });
  }

  const plans: AutocleanPlan[] = [];
  for (const co of checkouts) {
    const e = co.entry;
    const missing = !existsSync(co.path);
    const listed = wts.includes(co.path);
    const probe = missing || !listed ? null : probeCheckout(co.path, co.branch);
    let activity: number | null;
    if (co.kind === 'slot') {
      activity = lastActivity({ createdAt: e!.createdAt, lastUsedAt: e!.lastUsedAt, headCommitMs: probe?.headCommitMs, changedMtimesMs: probe?.changedMtimesMs });
    } else {
      // No registry: the worktree's admin dir (HEAD, index, lock) changes when the agent works in it.
      const admin = joinPath(commonDir, 'worktrees', basename(co.path));
      const touched = Math.max(mtimeMs(admin), mtimeMs(joinPath(admin, 'HEAD')), mtimeMs(joinPath(admin, 'locked')));
      activity = lastActivity({ lastUsedAt: isoOr(touched), headCommitMs: probe?.headCommitMs, changedMtimesMs: probe?.changedMtimesMs });
    }
    const unpushed = probe ? probe.unpushed : 0;
    const cand: AutocleanCandidate = {
      name: co.name,
      primary: co.path.replace(/\/+$/, '') === primary,
      live: e ? (live ? live.has(e.ports.web) || live.has(e.ports.api) : e.status === 'running') : false,
      busy: (!missing && sweepBusy(co.path, cwds, commands)) || co.lock === 'agent-running' || co.lock === 'other',
      missing,
      unregistered: !missing && !listed,
      meaningfulChanges: probe?.meaningful.length ?? 0,
      unpushed,
      lastActivity: activity,
      current: co.kind === 'slot' && co.name === current,
    };
    // Merge detection costs git (and maybe one gh call): only ask when it can change the verdict.
    const idle = activity === null ? 0 : now - activity;
    const mayRemove = probe && !cand.live && !cand.busy && cand.meaningfulChanges === 0 && idle >= pass.mergedRemoveIdleMs;
    cand.merged = mayRemove ? branchMerged(primary, co.branch, sh(['git', '-C', co.path, 'rev-parse', 'HEAD']).stdout.trim() || undefined, unpushed) : false;
    const verdict = decideAutoclean(cand, pass, now);
    const lockReason = co.kind === 'claude' ? gitWts.find((w) => w.path === co.path)?.locked : undefined;
    if (co.lock === 'agent-running') verdict.why = 'Claude agent still running (worktree lock)';
    if (co.lock === 'other') verdict.why = `locked by a person (${lockReason || 'no reason given'})`;
    const sweepDirs = verdict.sweep ? artifactDirs(co.path, wts) : [];
    if (verdict.sweep && !sweepDirs.length) { verdict.sweep = false; verdict.why = verdict.why.replace(/ — sweep build output$/, ' — no build output to sweep'); }
    const sweepKb = measure ? sweepDirs.reduce((n, d) => n + duKb(d), 0) : 0;
    const cap = verdict.remove || missing || !listed || cand.primary
      ? []
      : decideCap({ primary: cand.primary, live: cand.live }, capDirsOf(co.path, wts, cwds, commands, cfg.capBytes, new Set(sweepDirs)), cfg.capBytes);
    plans.push({ verdict, checkout: co, sweepDirs, sweepKb, cap, unpushed, merged: !!cand.merged });
  }

  // Leftover worktree-agent-* branches: one rev-list finds every one that holds a commit on no remote.
  const checkedOut = new Set(gitWts.map((w) => w.branch).filter(Boolean) as string[]);
  const agentBranches = sh(['git', '-C', primary, 'for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads/worktree-agent-*']).stdout
    .split('\n').filter(Boolean).map((l) => l.split(' ') as [string, string]);
  const unpushedTips = new Set(agentBranches.length
    ? sh(['git', '-C', primary, 'rev-list', '--branches=worktree-agent-*', '--not', '--remotes']).stdout.split('\n').filter(Boolean)
    : []);
  const branches = agentBranches.map(([name, tip]) => {
    const isOut = checkedOut.has(name);
    const unp = unpushedTips.has(tip) ? 1 : 0;
    const merged = !isOut && unp > 0 ? branchMerged(primary, name, tip, unp) : false;
    const d = decideBranch({ name, checkedOut: isOut, unpushed: unp, merged });
    return d.remove || d.why !== `${unp} commit(s) on no remote` ? d : { ...d, why: 'commits on no remote, not merged' };
  });

  const trims = pass.pressure ? cacheTrims((bin) => !!which(bin)) : [];
  return { pass, freeBytes, plans, branches, trims, trimsBlocked: pass.pressure && installRunning(commands) };
}

/** Run `fn` with console.log captured; replay the lines only when it throws. */
async function quietly(fn: () => Promise<void>): Promise<void> {
  const lines: unknown[][] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => { lines.push(args); };
  try { await fn(); } catch (err) { console.log = log; for (const l of lines) log(...l); throw err; } finally { console.log = log; }
}

/**
 * Remove one Claude Code isolation worktree. A lock left by an agent that no
 * longer runs is lifted first; `git worktree remove` without --force refuses
 * a checkout with changes, so real work can never go. The branch goes too
 * when its commits are on a remote or merged.
 */
function removeClaudeWorktree(p: AutocleanPlan): void {
  const root = primaryRoot();
  const { path, branch } = p.checkout;
  const noise = probeCheckout(path).noise;
  if (noise.length) sh(['git', '-C', path, 'checkout', '--', ...noise]);
  if (p.checkout.lock === 'agent-gone') sh(['git', '-C', root, 'worktree', 'unlock', path]);
  removeWorktree(root, path, false);
  sh(['git', '-C', root, 'worktree', 'prune']);
  if (!branch) return;
  if (!sh(['git', '-C', root, 'branch', '-d', branch]).ok && (p.merged || p.unpushed === 0)) sh(['git', '-C', root, 'branch', '-D', branch]);
}

export async function executeAutoclean(plan: FullPlan, nukeOne: (name: string, entry: SlotEntry, flags: Record<string, boolean>) => Promise<void>, warn: (message: string) => void) {
    const { plans, pass } = plan;
    const toSweep = plans.filter((p) => p.verdict.sweep);
    const toRemove = plans.filter((p) => p.verdict.remove);
    const toCap = plans.flatMap((p) => p.cap.filter((c) => c.remove).map((c) => ({ p, c })));
    const toBranch = plan.branches.filter((b) => b.remove);
    const trim = plan.trims.length > 0 && !plan.trimsBlocked;
    // Re-probe right before acting: a session may have started since the scan.
    const live = listenPorts();
    const cwds = cwdTable().map((r) => r.cwd);
    const commands = psTable().map((r) => r.command);
    const nowBusy = (co: Checkout) =>
      (co.entry && live ? live.has(co.entry.ports.web) || live.has(co.entry.ports.api) : false) ||
      (existsSync(co.path) && sweepBusy(co.path, cwds, commands));
    const sweepMin = Math.max(RECENT_WRITE_MIN, Math.ceil(pass.sweepIdleMs / 60_000));
    let swept = 0, sweptKb = 0, capped = 0, removed = 0, branchesDeleted = 0;
    const failed: string[] = [];
    for (const p of toSweep) {
      if (nowBusy(p.checkout)) continue;
      let n = 0;
      for (const d of p.sweepDirs) {
        if (recentWrite(d, sweepMin)) continue;
        sweptKb += duKb(d);
        removeBuildDir(d);
        n++;
      }
      if (n) swept++;
    }
    for (const { p, c } of toCap) {
      const co = p.checkout;
      const isLive = co.entry && live ? live.has(co.entry.ports.web) || live.has(co.entry.ports.api) : false;
      if (isLive || !existsSync(c.dir) || sweepBusy(capOwnerDir(c.dir), cwds, commands) || recentWrite(c.dir, RECENT_WRITE_MIN)) continue;
      sweptKb += duKb(c.dir);
      removeBuildDir(c.dir);
      capped++;
    }
    for (const p of toRemove) {
      const co = p.checkout;
      if (nowBusy(co)) continue;
      const kb = existsSync(co.path) ? duKb(joinPath(co.path, 'apps/web/.next')) : 0;
      try {
        if (co.kind === 'slot') await quietly(() => nukeOne(co.name, co.entry!, { 'branch-pushed': true, ...(p.merged ? { 'branch-merged': true } : {}) }));
        else {
          const w = parseWorktreePorcelain(sh(['git', '-C', primaryRoot(), 'worktree', 'list', '--porcelain']).stdout).find((x) => x.path === co.path);
          if (!w || lockState(w.locked, procStart) === 'agent-running' || lockState(w.locked, procStart) === 'other') continue;
          removeClaudeWorktree(p);
        }
        removed++; sweptKb += kb;
      } catch (err: any) { failed.push(co.name); warn(`autoclean: "${co.name}" not removed: ${err?.message ?? err}`); }
    }
    const root = primaryRoot();
    for (const b of toBranch) {
      // `git branch -D` refuses a branch a worktree has checked out, so a new checkout since the scan is safe.
      if (sh(['git', '-C', root, 'branch', '-D', b.name]).ok) branchesDeleted++;
    }
    sh(['git', '-C', root, 'worktree', 'prune']);
    const trimmed: string[] = [];
    if (trim && !installRunning(psTable().map((r) => r.command))) {
      for (const t of plan.trims) if (sh(t.argv, { cwd: root }).ok) trimmed.push(t.label);
    }
    const freeAfter = freeBytesOf(dirname(root));
    return { swept, sweptKb, capped, removed, branchesDeleted, failed, trimmed, freeAfter };
}

export async function withAutocleanLock(fn: () => Promise<void>, held: () => void): Promise<void> {
  const release = tryAutocleanLock();
  if (!release) { held(); return; }
  try { await fn(); } finally { release(); }
}
