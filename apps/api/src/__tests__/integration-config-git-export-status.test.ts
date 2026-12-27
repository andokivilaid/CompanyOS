/**
 * Integration test (real Postgres, local bare git repositories as the
 * remotes, Platinum faked at `fetch`): the status row of the config git
 * export (Config Volume Plan P7.1).
 *
 * - A lost status row: the next run reads the trailer from git and exports
 *   only the new version.
 * - A project with no remote is `skipped` with `no_remote`.
 * - The flag off (from the start, or turned off after an export) is
 *   `skipped` with `flag_off`: nothing is pushed.
 * - The head is covered: a volume with only its creation commit, and a
 *   Postgres head that lags Platinum's, are `ok` with `last_version_id` = the
 *   head, and the next tick does not look at them.
 * - A count of the paths git cannot keep that stays unknown (its listing
 *   failed), after an `ok` row without the code: the row names no commit, so
 *   the next run counts again and sets `path_skipped`.
 *
 * What a commit holds: `integration-config-git-export.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

const { eq } = await import('drizzle-orm');
const { configGitExports } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { runConfigGitExportTick } = await import('../projects/config-git-export/export');
const { BASE, THREE, at, fake, install, log, out, remove, retireAll, root, setFlag, setHead, statusOf, tipOf, trailerOf, v, workspace } =
  await import('./helpers/config-git-export');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-git-export-status');
  install();
});
afterAll(remove);

describe('the config git export status', () => {
  test('a lost status row: the next run reads the trailer and exports only the new version', async () => {
    const w = await workspace(THREE);
    await runConfigGitExportTick(at(0));
    const exported = tipOf(w.bare);
    await db.delete(configGitExports).where(eq(configGitExports.projectId, w.projectId));

    await runConfigGitExportTick(at(1));
    expect(tipOf(w.bare)).toBe(exported);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(3), lastCommitSha: exported });

    await db.delete(configGitExports).where(eq(configGitExports.projectId, w.projectId));
    const v4 = fake.land(w.volumeId, { 'prompts/hello.md': 'Hello.\n' });
    await setHead(w.projectId, v4);
    await runConfigGitExportTick(at(2));
    const [latest, before] = log(w.bare, 'main', 2);
    expect(before!.sha).toBe(exported);
    expect(latest!.body).toContain(`Kortix-Config-Version: ${v4}`);
    expect(out(root, '--git-dir', w.bare, 'diff', '--name-only', exported, 'main')).toBe('prompts/hello.md');
  });

  test('a project with no remote is skipped and says so', async () => {
    const w = await workspace(THREE, { repo: false });
    await runConfigGitExportTick(at(0));
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'skipped', attempts: 1, lastErrorCode: 'no_remote', lastVersionId: null, nextAttemptAt: at(10).toISOString() });
  });

  test('the flag off, from the start or turned off after an export: skipped flag_off, nothing pushed', async () => {
    const off = await workspace(THREE, { flag: false });
    const seed = tipOf(off.bare);
    const on = await workspace(THREE);
    await runConfigGitExportTick(at(0));
    expect(tipOf(off.bare)).toBe(seed);
    expect(await statusOf(off.projectId)).toMatchObject({ status: 'skipped', lastErrorCode: 'flag_off' });

    const exported = tipOf(on.bare);
    await setFlag(on.projectId, false);
    const v4 = fake.land(on.volumeId, { 'prompts/hello.md': 'Hello.\n' });
    await setHead(on.projectId, v4);
    await runConfigGitExportTick(at(1));
    expect(tipOf(on.bare)).toBe(exported);
    expect(await statusOf(on.projectId)).toMatchObject({ status: 'skipped', lastErrorCode: 'flag_off', lastVersionId: v(3) });
  });

  test('the head is covered: only a creation commit, or a Postgres head behind Platinum; the next tick does not look again', async () => {
    const empty = await workspace([{}]);
    const seed = tipOf(empty.bare);
    const lagging = await workspace(THREE);
    // A save that landed on Platinum but whose head Postgres did not record.
    const v4 = fake.land(lagging.volumeId, { 'prompts/hello.md': 'Hello.\n' });
    await runConfigGitExportTick(at(0));

    expect(tipOf(empty.bare)).toBe(seed);
    expect(await statusOf(empty.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(0), updatedAt: at(0).toISOString() });
    expect(trailerOf(log(lagging.bare, 'main', 1)[0]!.body)).toBe(v4);
    // The head names version 3, the newest export commit is version 4's: no commit is paired with the head.
    expect(await statusOf(lagging.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(3), lastCommitSha: null, updatedAt: at(0).toISOString() });

    await runConfigGitExportTick(at(1));
    expect(await statusOf(empty.projectId)).toMatchObject({ updatedAt: at(0).toISOString() });
    expect(await statusOf(lagging.projectId)).toMatchObject({ updatedAt: at(0).toISOString() });
  });

  test('a count that stays unknown names no commit: a failed listing on a version that holds a path git cannot keep, after an ok row without the code; the next run counts again and sets path_skipped', async () => {
    // Earlier tests' projects must not take the one fault.
    await retireAll();
    const w = await workspace([{}, BASE]);
    await runConfigGitExportTick(at(0));
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(1), lastErrorCode: null, lastCommitSha: tipOf(w.bare) });

    // v2 adds a path git cannot keep; the one listing that would count it fails.
    const v2 = fake.land(w.volumeId, { 'skills/x/.git/config': '[core]\n' });
    await setHead(w.projectId, v2);
    fake.inject(/^list \/$/, 500, 'internal');
    await runConfigGitExportTick(at(1));
    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v2);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v2, lastErrorCode: null, lastCommitSha: null });

    // v3 changes another file and the listing answers: the run counts again.
    const v3 = fake.land(w.volumeId, { 'prompts/a.md': 'A.\n' });
    await setHead(w.projectId, v3);
    const seen = fake.reads.length;
    await runConfigGitExportTick(at(2));
    expect(fake.reads.slice(seen).filter((r) => r.route === 'list')).toEqual([{ route: 'list', path: '/', at: v3 }]);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v3, lastErrorCode: 'path_skipped', lastCommitSha: tipOf(w.bare) });
  });
});
