/**
 * Integration test (real Postgres, local bare git repositories as the
 * remotes, Platinum faked at `fetch`): in what order a tick of the config git
 * export (Config Volume Plan P7.1) looks at projects, and a run that throws.
 *
 * - Never-seen projects go first, then the one waiting longest
 *   (`COALESCE(next_attempt_at, updated_at)`): ten projects the job just
 *   looked at (more versions pending, no next attempt time) go to the back.
 * - A run that throws writes a failure row with its backoff; the next tick
 *   moves on, and the retry after it finishes the work.
 *
 * Which projects are candidates at all: `integration-config-git-export-schedule.test.ts`.
 *
 * Every test removes the volume rows of the tests before it (`retireAll`),
 * so only its own projects compete for the ten places of a tick.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';

const { sql } = await import('drizzle-orm');
const { db } = await import('../shared/db');
const { configGitExports } = await import('@kortix/db');
const { runConfigGitExportTick } = await import('../projects/config-git-export/export');
const { at, bareRepo, install, log, remove, retireAll, statusOf, tipOf, trailerOf, v, workspacesById } = await import('./helpers/config-git-export');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-git-export-order');
  install();
});
afterAll(remove);
beforeEach(retireAll);

describe('the config git export order', () => {
  test('never-seen projects first, then the longest waiting; the ten the job just looked at go to the back', async () => {
    const all = await workspacesById(12, { repo: false });
    const recent = all.slice(0, 10);
    const [waiting, unseen] = all.slice(10);
    for (const w of [waiting!, unseen!]) {
      const bare = bareRepo(`${w.projectId}-remote`);
      await db.execute(sql`UPDATE kortix.projects SET repo_url = ${bare} WHERE project_id = ${w.projectId}::uuid`);
      Object.assign(w, { bare });
    }
    // Ten projects the job looked at just now, with more versions pending (a batch stops at 20): no next attempt time.
    for (const w of recent) {
      await db.insert(configGitExports).values({ projectId: w.projectId, status: 'ok', lastVersionId: v(1), nextAttemptAt: null, updatedAt: at(0) });
    }
    // A retry due five minutes ago.
    await db.insert(configGitExports).values({ projectId: waiting!.projectId, status: 'retrying', attempts: 3, lastErrorCode: 'remote_unavailable', nextAttemptAt: at(-5), updatedAt: at(-9) });

    await runConfigGitExportTick(at(0));

    expect(await statusOf(unseen!.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(3) });
    expect(await statusOf(waiting!.projectId)).toMatchObject({ status: 'ok', attempts: 0, lastVersionId: v(3) });
    expect(trailerOf(log(unseen!.bare, 'main', 1)[0]!.body)).toBe(v(3));
    expect(trailerOf(log(waiting!.bare, 'main', 1)[0]!.body)).toBe(v(3));
  });

  test('a run that throws writes a failure row with its backoff; the next tick moves on; the retry finishes', async () => {
    const [w] = await workspacesById(1);
    const id = w!.projectId;
    // The success row cannot be written: the run throws after its push.
    await db.execute(sql.raw(`CREATE FUNCTION kortix.cvexp_refuse_ok() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.status = 'ok' AND NEW.project_id = '${id}'::uuid THEN RAISE EXCEPTION 'synthetic status write failure'; END IF; RETURN NEW; END $$`));
    await db.execute(sql.raw('CREATE TRIGGER cvexp_refuse_ok BEFORE INSERT OR UPDATE ON kortix.config_git_exports FOR EACH ROW EXECUTE FUNCTION kortix.cvexp_refuse_ok()'));
    try {
      await runConfigGitExportTick(at(0));
      const exported = tipOf(w!.bare);
      expect(trailerOf(log(w!.bare, 'main', 1)[0]!.body)).toBe(v(3));
      expect(await statusOf(id)).toMatchObject({ status: 'retrying', attempts: 1, lastErrorCode: 'unexpected', nextAttemptAt: at(1).toISOString(), updatedAt: at(0).toISOString() });

      // Before its retry time the project is not looked at.
      await runConfigGitExportTick(at(0.5));
      expect(await statusOf(id)).toMatchObject({ updatedAt: at(0).toISOString() });

      await db.execute(sql.raw('DROP TRIGGER cvexp_refuse_ok ON kortix.config_git_exports'));
      await runConfigGitExportTick(at(1));
      expect(tipOf(w!.bare)).toBe(exported);
      expect(await statusOf(id)).toMatchObject({ status: 'ok', attempts: 0, lastVersionId: v(3), lastCommitSha: exported });
    } finally {
      await db.execute(sql.raw('DROP TRIGGER IF EXISTS cvexp_refuse_ok ON kortix.config_git_exports'));
      await db.execute(sql.raw('DROP FUNCTION IF EXISTS kortix.cvexp_refuse_ok()'));
    }
  });
});
