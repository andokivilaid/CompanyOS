import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../src/fixtures/repo';

// 2026-12-05: #13788, #13804 and #13807 merged stamps 54, 18 and 6 min ahead of
// UTC, each dated after the one before. pre-commit runs
// `check-migration-order.sh --staged`: it refuses a staged new migration more
// than 5 min ahead of UTC, a `git mv` re-date included. pre-push runs the same
// script on the pushed commits. The last two describes run a real `git commit`
// and a real `git push` through .githooks. A fake clock (MIGRATION_ORDER_NOW)
// replaces the real one; nothing sleeps.

const SCRIPT = join(REPO_ROOT, 'scripts', 'check-migration-order.sh');
const HOOKS = join(REPO_ROOT, '.githooks');
const DIR = 'packages/db/migrations';
const NOW = String(Date.UTC(2026, 11, 5, 14, 0, 0) / 1000); // 2026-12-05T14:00:00Z

// dev: one old migration (plus `onDev`) and shared.txt; origin/dev points at it;
// HEAD is a feature branch cut from it.
function repo(onDev: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'migration-future-'));
  // A synthetic blocked term keeps the real hook's blocked-terms step off dotenvx.
  const env = { ...process.env, MIGRATION_ORDER_NOW: NOW, BLOCKED_COMMIT_TERMS: 'synthetic-blocked-term' };
  const git = (...args: string[]) =>
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], {
      cwd: dir,
      encoding: 'utf8',
      env,
    });
  const write = (path: string, body = 'select 1;\n') => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  };
  const commit = (message: string, files: Record<string, string>) => {
    for (const [path, body] of Object.entries(files)) write(path, body);
    git('add', ...Object.keys(files));
    git('commit', '-q', '-m', message);
  };
  git('init', '-q', '-b', 'dev');
  commit('dev', {
    'shared.txt': 'base\n',
    ...Object.fromEntries(['20261001000000000_old_on_dev.sql', ...onDev].map((name) => [`${DIR}/${name}`, 'select 1;\n'])),
  });
  git('update-ref', 'refs/remotes/origin/dev', 'HEAD');
  git('switch', '-q', '-c', 'feature');
  const stage = (name: string) => {
    write(`${DIR}/${name}`);
    git('add', `${DIR}/${name}`);
  };
  const check = () => spawnSync('sh', [SCRIPT, '--staged'], { cwd: dir, encoding: 'utf8', env });
  return { git, write, commit, stage, check };
}

describe('staged migration clock check', () => {
  it('refuses a new migration 6 minutes ahead and names file, UTC times and the fix', () => {
    const { stage, check } = repo();
    stage('20261205140600000_six_ahead.sql');
    const r = check();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${DIR}/20261205140600000_six_ahead.sql (2026-12-05T14:06:00Z, 0 h 6 min ahead)`);
    expect(r.stderr).toContain('now 2026-12-05T14:00:00Z');
    expect(r.stderr).toContain('date -u +%Y%m%d%H%M%S000');
  });

  it('refuses a stamp 55 minutes ahead', () => {
    const { stage, check } = repo();
    stage('20261205145500000_round_hour.sql');
    expect(check().stderr).toContain('0 h 55 min ahead');
  });

  it('allows a new migration 4 minutes ahead', () => {
    const { stage, check } = repo();
    stage('20261205140400000_four_ahead.sql');
    expect(check().status).toBe(0);
  });

  it('allows a new migration in the past', () => {
    const { stage, check } = repo();
    stage('20261205130000000_past.sql');
    expect(check().status).toBe(0);
  });

  it('does not apply the order rule at commit time', () => {
    // A stamp before dev's newest passes here; pre-push refuses it later.
    const { stage, check } = repo(['20261205100000000_newest_on_dev.sql']);
    stage('20261205090000000_before_newest.sql');
    expect(check().status).toBe(0);
  });

  it('runs the clock check in a checkout with no dev ref', () => {
    const { git, stage, check } = repo();
    git('update-ref', '-d', 'refs/remotes/origin/dev');
    stage('20261205145500000_no_ref.sql');
    const r = check();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('0 h 55 min ahead');
  });

  it('passes a conflicted merge of dev while dev holds a migration 55 minutes ahead', () => {
    // The feature branch and dev each have their own commit and both edit
    // shared.txt, so the merge stops and the commit runs pre-commit. dev's file
    // is staged as new, and origin/dev already has it.
    const { git, write, commit, check } = repo();
    commit('feature edit', { 'shared.txt': 'feature\n' });
    git('switch', '-q', 'dev');
    commit('dev edit', { 'shared.txt': 'dev\n', [`${DIR}/20261205145500000_dev_future.sql`]: 'select 2;\n' });
    git('update-ref', 'refs/remotes/origin/dev', 'HEAD');
    git('switch', '-q', 'feature');
    expect(git('merge', '-q', 'origin/dev').status).not.toBe(0);
    write('shared.txt', 'resolved\n');
    git('add', 'shared.txt');
    expect(git('diff', '--cached', '--name-only', '--diff-filter=A').stdout).toContain('20261205145500000_dev_future.sql');
    expect(check().status).toBe(0);
  });

  it('refuses the same merge when origin/dev is stale, and says to fetch dev', () => {
    const { git, write, commit, check } = repo();
    commit('feature edit', { 'shared.txt': 'feature\n' });
    git('switch', '-q', 'dev');
    commit('dev edit', { 'shared.txt': 'dev\n', [`${DIR}/20261205145500000_dev_future.sql`]: 'select 2;\n' });
    git('switch', '-q', 'feature');
    expect(git('merge', '-q', 'dev').status).not.toBe(0);
    write('shared.txt', 'resolved\n');
    git('add', 'shared.txt');
    const r = check();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('run git fetch origin dev, then retry');
  });

  it('tells an author who dates after dev\'s future newest to wait for it, never to date later', () => {
    // dev's newest is 55 min ahead. A stamp after it is in the future too, and
    // a fresh date -u stamp sorts before it: the block spreads either way.
    const { stage, check } = repo(['20261205145500000_future_on_dev.sql']);
    stage('20261205145600000_after_dev.sql');
    const r = check();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(
      `dev's newest migration is dated ahead of UTC: ${DIR}/20261205145500000_future_on_dev.sql (2026-12-05T14:55:00Z, 0 h 55 min ahead)`,
    );
    expect(r.stderr).toContain('Do not date a migration after it');
    expect(r.stderr).toContain('Wait until 2026-12-05T14:55:00Z, then re-date each from date -u +%Y%m%d%H%M%S000');
    expect(r.stderr).not.toContain('Rename each to a fresh timestamp');
  });
});

describe('pre-commit hook: a real git commit', () => {
  // The commit runs .githooks/pre-commit, so a filter in the hook that misses a
  // rename fails here too, not only one in the script.
  const redate = (to: string) => {
    const r = repo();
    r.commit('the branch migration', { [`${DIR}/20261205130000000_app.sql`]: 'select 2;\n' });
    r.git('mv', `${DIR}/20261205130000000_app.sql`, `${DIR}/${to}`);
    expect(r.git('diff', '--cached', '--name-status').stdout).toMatch(/^R100\t/);
    const head = r.git('rev-parse', 'HEAD').stdout;
    const commit = r.git('-c', `core.hooksPath=${HOOKS}`, 'commit', '-q', '-m', 're-date the migration');
    return { ...r, commit, moved: r.git('rev-parse', 'HEAD').stdout !== head };
  };

  it('refuses a git mv re-date to a stamp 55 minutes ahead', () => {
    const { commit, moved } = redate('20261205145500000_app.sql');
    expect(commit.status).toBe(1);
    expect(commit.stderr).toContain(`${DIR}/20261205145500000_app.sql (2026-12-05T14:55:00Z, 0 h 55 min ahead)`);
    expect(moved).toBe(false);
  });

  it('commits a git mv re-date to a past stamp', () => {
    const { commit, moved, git } = redate('20261205135900000_app.sql');
    expect(commit.status, commit.stderr).toBe(0);
    expect(moved).toBe(true);
    expect(git('ls-tree', '--name-only', 'HEAD', `${DIR}/`).stdout).toContain('20261205135900000_app.sql');
  });
});

describe('pre-push hook: a real git push', () => {
  // The push runs .githooks/pre-push, so a hook that stops calling the script
  // fails here. The commit runs no hook: pre-push is the check under test.
  it('refuses to push a new migration dated 55 minutes ahead, and the remote never gets the branch', () => {
    const { git, commit } = repo();
    const remote = mkdtempSync(join(tmpdir(), 'migration-remote-'));
    expect(spawnSync('git', ['init', '-q', '--bare', remote]).status).toBe(0);
    git('remote', 'add', 'origin', remote);
    expect(git('push', '-q', 'origin', 'dev').status).toBe(0);
    git('fetch', '-q', 'origin');
    commit('a future migration', { [`${DIR}/20261205145500000_app.sql`]: 'select 2;\n' });
    const push = git('-c', `core.hooksPath=${HOOKS}`, 'push', '-q', 'origin', 'feature');
    expect(push.status).toBe(1);
    expect(push.stderr).toContain(`${DIR}/20261205145500000_app.sql (2026-12-05T14:55:00Z, 0 h 55 min ahead)`);
    expect(spawnSync('git', ['--git-dir', remote, 'rev-parse', '-q', '--verify', 'refs/heads/feature']).status).not.toBe(0);
  });
});
