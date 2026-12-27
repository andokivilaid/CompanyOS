import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../src/fixtures/repo';

// On 2026-10-07 a migration older than dev's newest merged, and every Deploy Dev
// stopped at migrate (checkOrder). pre-push runs scripts/check-migration-order.sh,
// which refuses a branch whose new migration sorts at or before origin/dev's newest.
// The clock rule is in migration-order-clock.test.ts, the untrusted-name cases in
// migration-order-names.test.ts, the CI job's --merged mode in
// migration-order-ci.test.ts, and the commit check and real hooks in
// migration-order-hooks.test.ts: each file stays under ~10 s.

const SCRIPT = join(REPO_ROOT, 'scripts', 'check-migration-order.sh');
const DIR = 'packages/db/migrations';

function repo(devRef = 'refs/remotes/origin/dev') {
  const dir = mkdtempSync(join(tmpdir(), 'migration-order-'));
  const git = (...args: string[]) =>
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, encoding: 'utf8' });
  const add = (name: string) => {
    mkdirSync(dirname(join(dir, DIR, name)), { recursive: true });
    writeFileSync(join(dir, DIR, name), 'select 1;\n');
    git('add', '-A');
    git('commit', '-q', '-m', name);
    return git('rev-parse', 'HEAD').stdout.trim();
  };
  git('init', '-q', '-b', 'dev');
  add('20261007073001000_newest_on_dev.sql');
  if (devRef) git('update-ref', devRef, 'HEAD');
  git('switch', '-q', '-c', 'feature');
  const push = (sha: string, ref = 'refs/heads/feature', now?: string, shell = 'sh') =>
    spawnSync(shell, [SCRIPT], {
      cwd: dir,
      encoding: 'utf8',
      input: `${ref} ${sha} ${ref} ${'0'.repeat(40)}\n`,
      env: now ? { ...process.env, MIGRATION_ORDER_NOW: now } : process.env,
    });
  // A staging branch with a release commit of its own; returns its tip.
  const staging = () => {
    const at = git('branch', '--show-current').stdout.trim();
    git('switch', '-q', '-c', 'staging', 'feature');
    writeFileSync(join(dir, 'release.txt'), 'release\n');
    git('add', 'release.txt');
    git('commit', '-q', '-m', 'staging release');
    const tip = git('rev-parse', 'HEAD').stdout.trim();
    git('switch', '-q', at);
    return tip;
  };
  return { add, push, git, dir, staging };
}

describe('migration-order guard', () => {
  it('allows a new migration that sorts after origin/dev', () => {
    const { add, push } = repo();
    expect(push(add('20261007134337000_new.sql')).status).toBe(0);
  });

  it('refuses a new migration that sorts before origin/dev', () => {
    const { add, push } = repo();
    const r = push(add('20261006182246238_old.sql'));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${DIR}/20261006182246238_old.sql`);
  });

  it('refuses an older concurrent migration too', () => {
    const { add, push } = repo();
    expect(push(add('20261006182246238_idx.concurrent.ts')).status).toBe(1);
  });

  it('reads upstream/dev in a fork checkout whose origin has no dev', () => {
    const { add, push } = repo('refs/remotes/upstream/dev');
    const r = push(add('20261006182246238_old.sql'));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${DIR}/20261006182246238_old.sql`);
  });

  it('compares against the newer of a stale origin/dev and upstream/dev', () => {
    const { add, push, git } = repo();
    const fork = git('rev-parse', 'HEAD').stdout.trim();
    git('switch', '-q', 'dev');
    git('update-ref', 'refs/remotes/upstream/dev', add('20261007140000000_newer_on_upstream.sql'));
    git('update-ref', 'refs/remotes/origin/dev', fork);
    git('switch', '-q', 'feature');
    git('merge', '-q', 'dev');
    expect(push(add('20261007100000000_between.sql')).status).toBe(1);
  });

  it('warns and allows the push when no dev ref exists', () => {
    const { add, push } = repo('');
    const r = push(add('20261006182246238_old.sql'));
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('check skipped');
  });

  it('allows a stage-fix branch that carries a migration origin/dev already has', () => {
    // A release fix lands on dev first, then is cherry-picked onto staging.
    // staging has its own commit, so the stage-fix commit differs from dev's
    // and the guard must look the file up on origin/dev.
    const { add, push, git, staging } = repo();
    git('switch', '-q', 'dev');
    const fix = add('20261007140000000_fix.sql');
    git('update-ref', 'refs/remotes/origin/dev', fix);
    git('switch', '-q', '-c', 'stage-fix', staging());
    const picked = add('20261007140000000_fix.sql');
    expect(picked).not.toBe(fix);
    expect(push(picked, 'refs/heads/stage-fix/x').status).toBe(0);
    expect(push(add('20261007100000000_not_on_dev.sql'), 'refs/heads/stage-fix/x').status).toBe(1);
  });

  it('allows a branch with no new migration', () => {
    expect(repo().push('HEAD').status).toBe(0);
  });

  it('--head checks a commit at merge time, after dev got a newer migration than the last push saw', () => {
    // The gap the pre-push hook cannot see: the branch pushed while it sorted
    // last, then dev moved, then `gh pr merge` ran no hook.
    const { add, push, git } = repo();
    const head = add('20261007100000000_branch.sql');
    expect(push(head).status).toBe(0);
    git('switch', '-q', 'dev');
    git('update-ref', 'refs/remotes/origin/dev', add('20261007140000000_newer_on_dev.sql'));
    const check = (rev: string) =>
      spawnSync('sh', [SCRIPT, '--head', rev], {
        cwd: git('rev-parse', '--show-toplevel').stdout.trim(),
        encoding: 'utf8',
        env: { ...process.env, MIGRATION_ORDER_NO_FETCH: '1' },
      });
    const r = check(head);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${DIR}/20261007100000000_branch.sql`);
    expect(check('dev').status).toBe(0);
  });

  it('--head and --pr need a value', () => {
    const { git } = repo();
    const dir = git('rev-parse', '--show-toplevel').stdout.trim();
    for (const flag of ['--head', '--pr']) {
      expect(spawnSync('sh', [SCRIPT, flag], { cwd: dir, encoding: 'utf8' }).status).toBe(2);
    }
  });
});
