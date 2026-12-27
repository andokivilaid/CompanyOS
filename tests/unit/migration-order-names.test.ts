import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../src/fixtures/repo';

// scripts/check-migration-order.sh reads new migration file names from a branch
// it does not trust. A name must never reach shell arithmetic, a pattern or the
// terminal: it is refused as invalid. Split from migration-order-guard.test.ts to
// keep each file under ~10 s.

const SCRIPT = join(REPO_ROOT, 'scripts', 'check-migration-order.sh');
const DIR = 'packages/db/migrations';
const NOW = String(Date.UTC(2026, 11, 4, 14, 0, 0) / 1000);

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'migration-names-'));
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
  git('update-ref', 'refs/remotes/origin/dev', 'HEAD');
  git('switch', '-q', '-c', 'feature');
  const push = (sha: string, now?: string, shell = 'sh') =>
    spawnSync(shell, [SCRIPT], {
      cwd: dir,
      encoding: 'utf8',
      input: `refs/heads/feature ${sha} refs/heads/feature ${'0'.repeat(40)}\n`,
      env: now ? { ...process.env, MIGRATION_ORDER_NOW: now } : process.env,
    });
  return { add, push, dir };
}

describe('migration-order guard: untrusted file names', () => {
  // A new file name comes from a branch the guard does not trust. It must never
  // reach shell arithmetic, whichever shell runs the script (sh on macOS is bash).
  for (const shell of ['sh', 'bash']) {
    it(`${shell}: an untrusted file name is refused as invalid and runs nothing`, () => {
      const { add, push, dir } = repo();
      // The script runs in the repo directory, so a command that ran leaves ./ran.
      const marker = join(dir, 'ran');
      const sha = add('20991231235959000_x a[$(touch ran)]+1 .sql');
      const r = push(sha, NOW, shell);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('invalid migration file name');
      expect(existsSync(marker)).toBe(false);
    });
  }

  // A refused name is printed with printf, never echo: dash and macOS sh expand
  // the C escapes git writes into a quoted name back into control bytes.
  for (const shell of ['sh', 'bash']) {
    // 99 is a number is_int accepts: only printf keeps the forged line out of the
    // report. 08 is refused by is_int alone and would abort the arithmetic.
    for (const n of ['99', '08']) {
      it(`${shell}: a newline in a name cannot forge a report line (future ${n})`, () => {
        const { add, push } = repo();
        const r = push(add(`20261006182246238_a\nfuture ${n} forged.sql`), NOW, shell);
        expect(r.status).toBe(1);
        expect(r.stderr).toContain('invalid migration file name');
        expect(r.stderr).not.toContain('value too great');
        expect(r.stderr).not.toContain('Illegal number');
        const lines = r.stderr.split('\n');
        expect(lines.filter((l) => l.startsWith('future') || l.includes('min ahead'))).toEqual([]);
        expect(lines.filter((l) => /^\s*forged\.sql/.test(l))).toEqual([]);
      });
    }

    it(`${shell}: ESC and CR bytes in a name never reach the report`, () => {
      const { add, push } = repo();
      const r = push(add('20261006182246238_a\x1b[31m\rb.sql'), NOW, shell);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('invalid migration file name');
      expect(r.stderr).not.toContain('\x1b');
      expect(r.stderr).not.toContain('\r');
    });
  }

  it('refuses a name with a newline instead of skipping it', () => {
    // Out of order too: before the fix this file passed with exit 0.
    const { add, push } = repo();
    const r = push(add('20261006182246238_new\nline.sql'));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('invalid migration file name');
  });

  it('refuses a 16-digit name instead of skipping it', () => {
    const { add, push } = repo();
    const r = push(add('2026100618224623_short.sql'));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('invalid migration file name');
    expect(r.stderr).toContain(`${DIR}/2026100618224623_short.sql`);
  });

  it('refuses a name outside the lint-migrations name rule', () => {
    for (const name of ['20261007134337000__double.sql', '20261007134337000_a.b.sql', '20261007134337000_ünï.sql', '20261007134337000_a b.sql']) {
      const { add, push } = repo();
      const r = push(add(name));
      expect(r.status, name).toBe(1);
      expect(r.stderr, name).toContain('invalid migration file name');
    }
  });

  it('refuses a file in a subdirectory of the migrations folder', () => {
    const { add, push } = repo();
    expect(push(add('sub/20261007134337000_nested.sql')).status).toBe(1);
  });
});
