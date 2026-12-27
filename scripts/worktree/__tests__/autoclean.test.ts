import { chmodSync, utimesSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import {
  autocleanConfig, parsePorcelain, meaningfulChanges, NOISE_PATHS, lastActivity, decideAutoclean,
  diskLevel, diskThresholds, parseDfFreeBytes, 
  type AutocleanCandidate, type AutocleanConfig,
} from '../lib';

const H = 3_600_000;
const NOW = Date.parse('2026-11-10T12:00:00Z');
const GB = 1024 ** 3;
const CFG: AutocleanConfig = { enabled: true, sweepIdleMs: 24 * H, removeIdleMs: 48 * H, mergedRemoveIdleMs: 24 * H, pressureRemoveIdleMs: 12 * H, capBytes: 3 * GB, pressureFreeBytes: 15 * GB };
const cand = (o: Partial<AutocleanCandidate> = {}): AutocleanCandidate => ({
  name: 'wt', primary: false, live: false, busy: false, missing: false,
  meaningfulChanges: 0, unpushed: 0, lastActivity: NOW - 72 * H, ...o,
});
const act = (o: Partial<AutocleanCandidate>) => {
  const v = decideAutoclean(cand(o), CFG, NOW);
  return v.remove ? 'remove' : v.sweep ? 'sweep' : 'keep';
};

describe('autocleanConfig', () => {
  test('defaults: on, 24h sweep, 48h remove, 24h merged, 12h pressure, 3 GB cap, 15 GB pressure', () => {
    expect(autocleanConfig({})).toEqual({ config: CFG, warnings: [] });
  });
  test('env overrides the thresholds', () => {
    const { config } = autocleanConfig({ KORTIX_WORKTREE_SWEEP_IDLE: '6h', KORTIX_WORKTREE_REMOVE_IDLE: '1w' });
    expect(config.sweepIdleMs).toBe(6 * H);
    expect(config.removeIdleMs).toBe(7 * 24 * H);
  });
  test('an invalid duration falls back to the default and warns', () => {
    const { config, warnings } = autocleanConfig({ KORTIX_WORKTREE_REMOVE_IDLE: '2 days' });
    expect(config.removeIdleMs).toBe(48 * H);
    expect(warnings).toHaveLength(1);
  });
  test('KORTIX_WORKTREE_AUTOCLEAN=0|false|off|no turns it off; anything else keeps it on', () => {
    for (const v of ['0', 'false', 'OFF', 'no']) expect(autocleanConfig({ KORTIX_WORKTREE_AUTOCLEAN: v }).config.enabled).toBe(false);
    for (const v of ['1', 'true', '', 'yes']) expect(autocleanConfig({ KORTIX_WORKTREE_AUTOCLEAN: v }).config.enabled).toBe(true);
  });
});

describe('parsePorcelain + meaningfulChanges', () => {
  test('modified, untracked, rename, quoted path', () => {
    const out = ' M apps/web/src/lib/seo/content-timestamps.json\n?? scratch/\nR  old.ts -> new.ts\n M "a b.ts"\n';
    expect(parsePorcelain(out)).toEqual([
      { xy: ' M', path: 'apps/web/src/lib/seo/content-timestamps.json' },
      { xy: '??', path: 'scratch' },
      { xy: 'R ', path: 'new.ts' },
      { xy: ' M', path: 'a b.ts' },
    ]);
  });
  test('a change only to a noise path is not a meaningful change', () => {
    expect(meaningfulChanges(parsePorcelain(` M ${NOISE_PATHS[0]}\n`))).toEqual([]);
    expect(meaningfulChanges(parsePorcelain(` M ${NOISE_PATHS[0]}\n M apps/api/src/x.ts\n`)).map((e) => e.path)).toEqual(['apps/api/src/x.ts']);
  });
});

describe('lastActivity', () => {
  test('newest of createdAt, lastUsedAt, HEAD commit, changed-file mtimes', () => {
    expect(lastActivity({ createdAt: new Date(NOW - 90 * H).toISOString(), lastUsedAt: new Date(NOW - 50 * H).toISOString(), headCommitMs: NOW - 60 * H, changedMtimesMs: [NOW - 70 * H] })).toBe(NOW - 50 * H);
    expect(lastActivity({ createdAt: new Date(NOW - 90 * H).toISOString(), headCommitMs: NOW - 60 * H, changedMtimesMs: [NOW - 2 * H] })).toBe(NOW - 2 * H);
  });
  test('missing and invalid inputs are ignored; nothing known is null', () => {
    expect(lastActivity({ createdAt: 'garbage', headCommitMs: null })).toBeNull();
    expect(lastActivity({ lastUsedAt: new Date(NOW).toISOString() })).toBe(NOW);
  });
});

describe('decideAutoclean', () => {
  test('primary, live and busy checkouts are never touched', () => {
    expect(act({ primary: true })).toBe('keep');
    expect(act({ live: true })).toBe('keep');
    expect(act({ busy: true })).toBe('keep');
    expect(act({ busy: true, missing: true })).toBe('keep');
  });
  test('a directory git does not list as a worktree is never touched', () => {
    expect(act({ unregistered: true })).toBe('keep');
  });
  test('idle < 24h: keep; 24h–48h: sweep; ≥ 48h clean and pushed: remove', () => {
    expect(act({ lastActivity: NOW - 23 * H })).toBe('keep');
    expect(act({ lastActivity: NOW - 24 * H })).toBe('sweep');
    expect(act({ lastActivity: NOW - 47 * H })).toBe('sweep');
    expect(act({ lastActivity: NOW - 48 * H })).toBe('remove');
  });
  test('real uncommitted changes keep the worktree, but its build output is swept', () => {
    expect(act({ meaningfulChanges: 1 })).toBe('sweep');
  });
  test('a branch with commits on no remote keeps the worktree; unknown push state too', () => {
    expect(act({ unpushed: 3 })).toBe('sweep');
    expect(act({ unpushed: null })).toBe('sweep');
  });
  test('the worktree the command runs for is never removed', () => {
    expect(act({ current: true })).toBe('sweep');
  });
  test('unknown activity touches nothing', () => {
    expect(act({ lastActivity: null })).toBe('keep');
  });
  test('a missing directory frees its slot only after the remove threshold', () => {
    expect(act({ missing: true, lastActivity: NOW - 1 * H })).toBe('keep');
    expect(act({ missing: true, lastActivity: NOW - 49 * H })).toBe('remove');
  });
  test('thresholds come from the config', () => {
    const v = decideAutoclean(cand({ lastActivity: NOW - 3 * H }), { sweepIdleMs: 1 * H, removeIdleMs: 2 * H }, NOW);
    expect(v.remove).toBe(true);
  });
  test('every verdict carries a reason', () => {
    for (const o of [{}, { live: true }, { meaningfulChanges: 2 }, { lastActivity: NOW }]) expect(decideAutoclean(cand(o), CFG, NOW).why.length).toBeGreaterThan(0);
  });
});

describe('disk guard', () => {
  test('levels: ≥ 10 GB ok, < 10 GB warn, < 4 GB refuse', () => {
    expect(diskLevel(41 * GB)).toBe('ok');
    expect(diskLevel(10 * GB)).toBe('ok');
    expect(diskLevel(9.9 * GB)).toBe('warn');
    expect(diskLevel(4 * GB)).toBe('warn');
    expect(diskLevel(3.9 * GB)).toBe('refuse');
    expect(diskLevel(46 * 1024 ** 2)).toBe('refuse');
  });
  test('thresholds: defaults, env overrides, garbage ignored, refuse capped at warn', () => {
    expect(diskThresholds({})).toEqual({ warnBytes: 10 * GB, refuseBytes: 4 * GB });
    expect(diskThresholds({ KORTIX_WORKTREE_DISK_WARN_GB: '30', KORTIX_WORKTREE_DISK_REFUSE_GB: '8' })).toEqual({ warnBytes: 30 * GB, refuseBytes: 8 * GB });
    expect(diskThresholds({ KORTIX_WORKTREE_DISK_WARN_GB: 'lots', KORTIX_WORKTREE_DISK_REFUSE_GB: '-1' })).toEqual({ warnBytes: 10 * GB, refuseBytes: 4 * GB });
    expect(diskThresholds({ KORTIX_WORKTREE_DISK_WARN_GB: '2' })).toEqual({ warnBytes: 2 * GB, refuseBytes: 2 * GB });
  });
  test('parses df -Pk', () => {
    const out = 'Filesystem     1024-blocks     Used Available Capacity Mounted on\n/dev/vdb         102626232 62543888  40065960      61% /work\n';
    expect(parseDfFreeBytes(out)).toBe(40065960 * 1024);
    expect(parseDfFreeBytes('')).toBeNull();
  });
});



describe('autoclean CLI IO boundary', () => {
  test('dry run preserves missing slots and unregistered directories with an isolated home', () => {
    const base = mkdtempSync(join(tmpdir(), 'autoclean-io-'));
    try {
      const repo = join(base, 'repo'), home = join(base, 'home');
      mkdirSync(repo); mkdirSync(join(home, 'worktrees'), { recursive: true });
      const git = (...args: string[]) => Bun.spawnSync(['git', '-C', repo, ...args]);
      expect(git('init', '-b', 'dev').exitCode).toBe(0);
      expect(git('-c', 'user.name=Fixture', '-c', 'user.email=agent@kortix.ai', 'commit', '--allow-empty', '-m', 'fixture').exitCode).toBe(0);
      const unknown = join(base, 'unregistered'); mkdirSync(unknown);
      writeFileSync(join(unknown, 'keep'), 'untouched');
      const slot = (path: string) => ({ slot: 0, projectId: 'fixture', path, branch: 'fixture', ports: { web: 61000, api: 61001 }, status: 'stopped', createdAt: '2020-01-01T00:00:00Z' });
      const registry = JSON.stringify({ version: 1, slots: { missing: slot(join(base, 'missing')), unknown: slot(unknown) } });
      writeFileSync(join(home, 'worktrees/registry.json'), registry);
      const result = Bun.spawnSync([process.execPath, process.env.AUTOCLEAN_FIXTURE_CLI || join(import.meta.dir, '../cli.ts'), 'autoclean', '--dry-run', '--repo', repo], {
        cwd: '/', env: { ...process.env, KORTIX_HOME: home, KORTIX_WORKTREE_PRESSURE_GB: '0' },
      });
      expect(result.exitCode).toBe(0);
      const output = result.stdout.toString();
      expect(output).toContain('dry run: would sweep');
      expect(output).toContain('directory missing');
      expect(output).toContain('not a git worktree');
      expect(readFileSync(join(home, 'worktrees/registry.json'), 'utf8')).toBe(registry);
      expect(readFileSync(join(unknown, 'keep'), 'utf8')).toBe('untouched');
      expect(existsSync(join(home, 'worktrees/autoclean.lock'))).toBe(false);
    } finally { rmSync(base, { recursive: true, force: true }); }
  }, 30_000); // a real CLI process: a busy runner takes over the default 5 s
});


describe('autoclean guarded execution', () => {
  test('re-probes busy and recent writes, continues after removal failure, and releases a thrown-error lock', async () => {
    const base = mkdtempSync(join(tmpdir(), 'autoclean-guards-'));
    try {
      const bin = join(base, 'bin'), home = join(base, 'home');
      mkdirSync(bin); mkdirSync(join(home, 'worktrees'), { recursive: true });
      const old = join(base, 'old'), recent = join(base, 'recent'), busy = join(base, 'busy');
      for (const dir of [old, recent, busy]) { mkdirSync(dir); writeFileSync(join(dir, 'artifact'), 'keep'); }
      utimesSync(join(old, 'artifact'), new Date(0), new Date(0));
      const fake = (name: string, body: string) => { const path = join(bin, name); writeFileSync(path, '#!/bin/sh\n' + body); chmodSync(path, 0o755); };
      fake('ps', `echo '99999 1 bun ${busy}'`);
      fake('lsof', 'exit 0');
      fake('bash', 'exit 0');
      fake('git', 'exit 0');
      fake('df', "printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\nfixture 100000 1 99999 1%% /\\n'");
      const runner = join(base, 'run.ts');
      writeFileSync(runner, `import { executeAutoclean, withAutocleanLock } from ${JSON.stringify(join(import.meta.dir, '../lib/autoclean-io.ts'))};
import { autocleanPass, autocleanConfig } from ${JSON.stringify(join(import.meta.dir, '../lib.ts'))};
import { existsSync } from 'node:fs';
const { config } = autocleanConfig({});
const checkout = (name, path) => ({ kind: 'slot', name, path, lock: 'none', entry: { ports: { web: 61000, api: 61001 } } });
const candidate = (name, path, sweep, remove) => ({ checkout: checkout(name, path), verdict: { name, sweep, remove, why: 'fixture' }, sweepDirs: [path], sweepKb: 0, cap: [], unpushed: 0, merged: false });
const plan = { pass: autocleanPass(config, 100 * 1024 ** 3), freeBytes: 100 * 1024 ** 3, plans: [candidate('busy', ${JSON.stringify(busy)}, true, false), candidate('recent', ${JSON.stringify(recent)}, true, false), candidate('old', ${JSON.stringify(old)}, true, false), candidate('fails', 'missing-fails', false, true), candidate('next', 'missing-next', false, true)], branches: [], trims: [], trimsBlocked: false };
const called = [], warnings = [];
const result = await executeAutoclean(plan, async name => { called.push(name); if (name === 'fails') throw new Error('fixture refusal'); }, message => warnings.push(message));
let threw = false;
try { await withAutocleanLock(async () => { throw new Error('fixture failure'); }, () => { throw new Error('lock unavailable'); }); } catch { threw = true; }
console.log(JSON.stringify({ result, called, warnings, threw, locked: existsSync(${JSON.stringify(join(home, 'worktrees/autoclean.lock'))}) }));`);
      const result = Bun.spawnSync([process.execPath, runner], { env: { ...process.env, KORTIX_HOME: home, PATH: bin + ':' + process.env.PATH }, cwd: base });
      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout.toString());
      expect(output.called).toEqual(['fails', 'next']);
      expect(output.result.failed).toEqual(['fails']);
      expect(output.result.removed).toBe(1);
      expect(output.result.swept).toBe(1);
      expect(output.warnings).toEqual(['autoclean: "fails" not removed: fixture refusal']);
      expect(output.threw).toBe(true);
      expect(output.locked).toBe(false);
      expect(existsSync(old)).toBe(false);
      expect(readFileSync(join(recent, 'artifact'), 'utf8')).toBe('keep');
      expect(readFileSync(join(busy, 'artifact'), 'utf8')).toBe('keep');
    } finally { rmSync(base, { recursive: true, force: true }); }
  });
});


test('CLI snapshot distinguishes pushed, merged, unknown probes and Claude locks', () => {
  const base = mkdtempSync(join(tmpdir(), 'autoclean-snapshot-'));
  try {
    const repo = join(base, 'repo'), home = join(base, 'home'), bin = join(base, 'bin');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(home, 'worktrees'), { recursive: true }); mkdirSync(bin);
    const names = ['pushed', 'merged', 'unknown', 'dirty', 'locked', 'gone'];
    const paths = names.map(name => join(repo, '.claude/worktrees', name));
    for (const path of paths) mkdirSync(path, { recursive: true });
    const slots = Object.fromEntries(names.slice(0, 4).map((name, i) => [name, { slot: i, projectId: 'fixture', path: paths[i], branch: name, ports: { web: 61000 + i * 2, api: 61001 + i * 2 }, status: 'stopped', createdAt: '2020-01-01T00:00:00Z' }]));
    const registry = JSON.stringify({ version: 1, slots });
    writeFileSync(join(home, 'worktrees/registry.json'), registry);
    const listing = paths.map((path, i) => 'worktree ' + path + '\nHEAD fixture\nbranch refs/heads/' + names[i] + (names[i] === 'locked' ? '\nlocked human fixture' : names[i] === 'gone' ? '\nlocked claude agent fixture (pid 2147483647 start 1)' : '') + '\n').join('\n');
    const fake = (name: string, body: string) => { const path = join(bin, name); writeFileSync(path, '#!/bin/sh\n' + body); chmodSync(path, 0o755); };
    fake('git', `case "$*" in
*--git-common-dir*) echo '${repo}/.git';;
*'worktree list --porcelain'*) cat <<'LIST'
${listing}
LIST
;;
*'status --porcelain'*) case "$*" in *'/dirty '*) echo ' M changed';; esac;;
*'log -1 --format=%ct'*) echo 1577836800;;
*'rev-parse --verify'*) exit 1;;
*'rev-list --count'*) case "$*" in *'/unknown '*) exit 1;; *) echo 0;; esac;;
*'rev-parse HEAD'*) case "$*" in *'/merged '*) echo merged-tip;; *) echo tip;; esac;;
*'merge-base --is-ancestor'*) case "$*" in *'merged-tip '*) exit 0;; *) exit 1;; esac;;
*'merge-base origin/dev'*) exit 1;;
*'for-each-ref'*) exit 0;;
esac`);
    fake('ps', 'exit 0'); fake('lsof', 'exit 0'); fake('bash', 'exit 0');
    fake('df', "printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\nfixture 100000000 1 99999999 1%% /\\n'");
    const result = Bun.spawnSync([process.execPath, process.env.AUTOCLEAN_FIXTURE_CLI || join(import.meta.dir, '../cli.ts'), 'autoclean', '--dry-run', '--repo', repo], { cwd: '/', env: { ...process.env, KORTIX_HOME: home, PATH: bin + ':' + process.env.PATH } });
    expect(result.exitCode).toBe(0);
    const out = result.stdout.toString();
    expect(out).toContain('pushed'); expect(out).toContain('every commit on a remote');
    expect(out).toContain('merged into dev'); expect(out).toContain('push state unknown, kept');
    expect(out).toContain('uncommitted change(s), kept');
    expect(out).toContain('locked by a person (human fixture)');
    expect(out).toContain('claude:gone');
    expect(readFileSync(join(home, 'worktrees/registry.json'), 'utf8')).toBe(registry);
    for (const path of paths) expect(existsSync(path)).toBe(true);
    expect(existsSync(join(home, 'worktrees/autoclean.lock'))).toBe(false);
  } finally { rmSync(base, { recursive: true, force: true }); }
});
