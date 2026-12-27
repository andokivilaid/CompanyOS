import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../src/fixtures/repo';

// The "Migrations are sequential" job of .github/workflows/db-migrations.yml runs
// `scripts/check-migration-order.sh --merged <base>` after the merge (the push to
// dev) and on the release pull request, when a database may have applied the
// file already. On 2026-12-05 three merges in one hour each dated a migration
// after the one before (54, 18 and 6 min ahead of UTC). A fake clock
// (MIGRATION_ORDER_NOW) replaces the real one; nothing sleeps.

const SCRIPT = join(REPO_ROOT, 'scripts', 'check-migration-order.sh');
const DIR = 'packages/db/migrations';
const NOW = String(Date.UTC(2026, 11, 4, 14, 0, 0) / 1000); // 2026-12-04T14:00:00Z
const at = (iso: string) => String(Date.parse(iso) / 1000);

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'migration-ci-'));
  const git = (...args: string[]) =>
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { cwd: dir, encoding: 'utf8' });
  const commit = (path: string, body: string) => {
    mkdirSync(join(dir, DIR), { recursive: true });
    writeFileSync(join(dir, path), body);
    git('add', path);
    git('commit', '-q', '-m', path);
    return git('rev-parse', 'HEAD').stdout.trim();
  };
  const add = (name: string) => commit(`${DIR}/${name}`, 'select 1;\n');
  const readme = () => commit('README', 'not a migration\n');
  git('init', '-q', '-b', 'dev');
  add('20261007073001000_old.sql');
  const head = () => git('rev-parse', 'HEAD').stdout.trim();
  // The job runs on the checked-out HEAD. The workflow sets
  // MIGRATION_ORDER_APPLIED=true on dev and on the release pull request.
  const merged = (base: string, now = NOW, applied = true) =>
    spawnSync('sh', [SCRIPT, '--merged', base], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, MIGRATION_ORDER_NOW: now, MIGRATION_ORDER_APPLIED: String(applied) },
    });
  return { add, readme, merged, head };
}

describe('migration-order guard: --merged (the CI job)', () => {
  it('fails while the commit holds a stamp ahead of UTC, also one the base has, and says to wait, not to rename', () => {
    // A cancelled run, or a run that starts after the merge, has the future
    // file in its base: only a check of the whole tree still sees it.
    const { add, readme, merged } = repo();
    const base = add('20261204145500000_future.sql');
    readme();
    const r = merged(base);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(
      '::error::these migrations are dated more than 5 minutes ahead of UTC (now 2026-12-04T14:00:00Z). Do not rename them. Re-run this job after 2026-12-04T14:55:00Z.',
    );
    expect(r.stdout).toContain(`${DIR}/20261204145500000_future.sql (2026-12-04T14:55:00Z, 0 h 55 min ahead)`);
    expect(r.stdout).toContain('Wait until 2026-12-04T14:55:00Z, then re-run this job.');
    expect(r.stdout).not.toMatch(/Rename (it|each)|date -u/);
  });

  it('passes the same commit once the clock reaches 5 minutes before the stamp', () => {
    const { add, readme, merged } = repo();
    const base = add('20261204145500000_future.sql');
    readme();
    expect(merged(base, at('2026-12-04T14:49:59Z')).status).toBe(1);
    const r = merged(base, at('2026-12-04T14:50:00Z'));
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('OK: no migration on HEAD is dated more than 5 minutes ahead of UTC');
  });

  it("refuses a new migration that sorts at or before the base's newest", () => {
    const { add, merged } = repo();
    const base = add('20261204120000000_newest.sql');
    add('20261204110000000_older.sql');
    const r = merged(base);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(`::error::these new migrations sort at or before the base's newest migration, ${DIR}/20261204120000000_newest.sql`);
    expect(r.stdout).toContain(`  ${DIR}/20261204110000000_older.sql`);
  });

  it('skips only the order check with no base (a manual run)', () => {
    const { add, merged } = repo();
    add('20261204120000000_newest.sql');
    add('20261204110000000_older.sql');
    const past = merged('');
    expect(past.status).toBe(0);
    expect(past.stdout).toContain('order check skipped');
    add('20261204145500000_future.sql');
    expect(merged('').status).toBe(1);
  });

  it('fails when the base is not a commit in the clone, and names the next step', () => {
    const { merged, head } = repo();
    // A force-push: the old tip is not in the clone. A re-run cannot fix that.
    const gone = 'deadbeef'.repeat(5);
    const r = merged(gone);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(`::error::the base ${gone} is not a commit in this clone`);
    expect(r.stdout).toContain('The clock check ran, and a re-run fails the same way.');
    expect(r.stdout).toContain(`sh scripts/check-migration-order.sh --merged ${gone} on a checkout of ${head()}`);
    // A push that creates the branch sends 40 zeros: there is no old tip.
    const created = merged('0'.repeat(40));
    expect(created.status).toBe(1);
    expect(created.stdout).toContain(`::error::the base ${'0'.repeat(40)} is not a commit in this clone`);
    expect(created.stdout).toContain(`sh scripts/check-migration-order.sh --head ${head()}`);
  });

  it('on a manual run of another branch, does not call the files merged', () => {
    // workflow_dispatch can run on any branch. A future file there may be the
    // branch's own, so a re-date is right for it, and wrong for a file dev has.
    const { add, readme, merged } = repo();
    const base = add('20261204145500000_future.sql');
    readme();
    const r = merged(base, NOW, false);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('::error::these migrations are dated more than 5 minutes ahead of UTC (now 2026-12-04T14:00:00Z):');
    expect(r.stdout).toContain(`${DIR}/20261204145500000_future.sql (2026-12-04T14:55:00Z, 0 h 55 min ahead)`);
    expect(r.stdout).not.toContain('Do not rename them');
    expect(r.stdout).not.toContain('Do not rename a merged migration');
    expect(r.stdout).toContain('Do not rename a file that dev has');
    expect(r.stdout).toContain('Re-date a file that only this branch has from date -u +%Y%m%d%H%M%S000');
  });
});
