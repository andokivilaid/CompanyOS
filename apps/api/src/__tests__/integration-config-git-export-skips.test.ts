/**
 * Integration test (real Postgres, local bare git repositories as the
 * remotes, Platinum faked at `fetch`): paths git cannot keep and the config
 * git export (Config Volume Plan P7.1).
 *
 * - A version that holds paths git cannot keep (`..`, `.git`, and the names
 *   git refuses as `.git` on NTFS and HFS+): the export leaves them out
 *   without reading them, exports every other file, and is `ok` with
 *   `path_skipped`. Names that only look alike (`.gitkeep`, `git~10.md`)
 *   are exported.
 * - `path_skipped` describes the head: a next version that changes another
 *   file keeps the code, and so does a run with nothing to export (a lost
 *   row); the version that removes the path clears it, and a version that
 *   adds it back after a clean run sets it again. Each such run lists the
 *   head once. The log names counts, never a path.
 * - A write git did not keep although every path passed (a file and a file
 *   under it, which no file system holds at once): the check of the built
 *   tree counts it, `ok` with `path_skipped`.
 * - A path the version holds that git cannot keep is never removed: a
 *   parent that holds it (git on Linux keeps HFS+ aliases of `.git`) keeps
 *   its copy, also when the path index names it.
 * - A row counted on another branch never gives the count: after the
 *   workspace moves from a managed repository to its own, whose branch
 *   `kortix` holds an older export, the run lists the head again.
 *
 * A listing that fails to count: `integration-config-git-export-failures.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';

const { eq } = await import('drizzle-orm');
const { configGitExports, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { logger } = await import('../lib/logger');
const { recordVersionPaths } = await import('../projects/config-volume/paths');
const { runConfigGitExportTick } = await import('../projects/config-git-export/export');
const { BASE, GIT_FILES, at, fake, fileAt, filesAt, git, install, log, out, remove, root, setHead, statusOf, tipOf, trailerOf, v, workspace } =
  await import('./helpers/config-git-export');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-git-export-skips');
  install();
});
afterAll(remove);

/** Paths git refuses (`verify_path` with NTFS and HFS protection), at the top and as deeper segments. */
const UNKEEPABLE = [
  '.git/config',
  'skills/a/.git./config',
  'skills/b/.git /config',
  'skills/c/git~1/config',
  'skills/d/GIT~1/config',
  'skills/e/.git::$INDEX_ALLOCATION/config',
  'skills/f/x\\.git/config',
  'skills/g/.g\u200cit/config',
  'skills/h/.gi\ufefft/config',
  'skills/i/../config',
  '../outside.md',
];
/** Names that only look like those: git keeps them. */
const KEPT = { 'skills/k/.gitkeep': '', 'skills/k/git~10.md': 'ten\n', 'skills/k/.github.md': 'hub\n' };

/** The paths the export read from the volume (file content or stat). */
const readPaths = () => new Set(fake.reads.filter((r) => r.route === 'content' || r.route === 'stat').map((r) => r.path.replace(/^\//, '')));
/** Run the tick at `minute`: the listings of a whole version it made. */
async function listingsOf(minute: number) {
  const seen = fake.reads.length;
  await runConfigGitExportTick(at(minute));
  return fake.reads.slice(seen).filter((r) => r.route === 'list');
}

describe('the config git export and paths git cannot keep', () => {
  test('a version with paths git cannot keep: never read, left out; every other file is exported; ok with path_skipped', async () => {
    const w = await workspace([{}, { ...BASE, ...KEPT, ...Object.fromEntries(UNKEEPABLE.map((path) => [path, 'not kept\n'])) }]);
    await runConfigGitExportTick(at(0));

    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v(1));
    expect(filesAt(w.bare, 'main')).toEqual([...Object.keys(GIT_FILES), 'README.md', ...Object.keys(KEPT)].sort());
    expect(UNKEEPABLE.filter((path) => readPaths().has(path))).toEqual([]);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(1), attempts: 0, lastErrorCode: 'path_skipped' });
  });

  test('path_skipped describes the head: a next version that changes another file keeps it, so does a run with nothing to export (a lost row); each lists the head once; the log names counts only', async () => {
    const w = await workspace([{}, { ...BASE, 'skills/notes/SKILL.md': '# Notes\n', 'skills/x/.git/config': '[core]\n' }]);
    const lines: string[] = [];
    const spies = (['info', 'warn'] as const).map((level) => spyOn(logger, level).mockImplementation((message: unknown) => void lines.push(String(message))));
    try {
      await runConfigGitExportTick(at(0));
      expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(1), lastErrorCode: 'path_skipped' });

      // The next version changes another file only: exported from its changed paths.
      const v2 = fake.land(w.volumeId, { 'prompts/a.md': 'A.\n' });
      await setHead(w.projectId, v2);
      let listed = await listingsOf(1);
      expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v2);
      expect(filesAt(w.bare, 'main')).toContain('prompts/a.md');
      expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v2, lastErrorCode: 'path_skipped' });
      expect(listed).toEqual([{ route: 'list', path: '/', at: v2 }]);

      // The row is lost: git already holds the head, nothing is exported, and the head still holds the path.
      const tip = tipOf(w.bare);
      await db.delete(configGitExports).where(eq(configGitExports.projectId, w.projectId));
      listed = await listingsOf(2);
      expect(tipOf(w.bare)).toBe(tip);
      expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v2, lastErrorCode: 'path_skipped' });
      expect(listed).toEqual([{ route: 'list', path: '/', at: v2 }]);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    const mine = lines.filter((line) => line.includes(w.projectId));
    const held = `[config-git-export] project ${w.projectId}: the newest exported version holds 1 path(s) git cannot keep`;
    expect(mine.filter((line) => line.includes('git cannot keep'))).toEqual([held, held, held]);
    expect(mine.filter((line) => line.includes('skills/') || line.includes('.git/'))).toEqual([]);
  });

  test('the version that removes the path git cannot keep clears path_skipped; a version that adds it back after a clean run sets it again (each lists that version once)', async () => {
    const bad = 'skills/x/.git/config';
    const w = await workspace([{}, { ...BASE, [bad]: '[core]\n' }]);
    await runConfigGitExportTick(at(0));
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(1), lastErrorCode: 'path_skipped' });

    // Platinum's diff names the path and its folders.
    const v2 = fake.land(w.volumeId, {}, [bad]);
    await setHead(w.projectId, v2);
    let listed = await listingsOf(1);
    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v2);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v2, lastErrorCode: null });
    expect(listed).toEqual([{ route: 'list', path: '/', at: v2 }]);

    // After that clean run, a version adds it back: exported from its changed paths.
    const v3 = fake.land(w.volumeId, { [bad]: '[core]\n' });
    await setHead(w.projectId, v3);
    listed = await listingsOf(2);
    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v3);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v3, lastErrorCode: 'path_skipped' });
    expect(listed).toEqual([{ route: 'list', path: '/', at: v3 }]);
    expect(readPaths().has(bad)).toBe(false);
  });

  test('a write git did not keep although its path passed: the check of the built tree counts it, ok with path_skipped', async () => {
    // No file system holds a file and a file under it at once; git keeps the second record and drops the first.
    const w = await workspace([{}, { ...BASE, 'skills/foo': 'a file\n', 'skills/foo/SKILL.md': '# Foo\n' }]);
    await runConfigGitExportTick(at(0));

    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v(1));
    expect(filesAt(w.bare, 'main').filter((path) => path.startsWith('skills/'))).toEqual(['skills/foo/SKILL.md']);
    expect(readPaths().has('skills/foo')).toBe(true);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(1), lastErrorCode: 'path_skipped' });
  });

  test("a path the version holds that git cannot keep is never removed: the parent's copy stays, also when the path index names it", async () => {
    // Git on Linux has HFS+ protection off, so a branch can hold an HFS+ alias of `.git`: every git process of this test runs so.
    const linuxGit = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.protectHFS', GIT_CONFIG_VALUE_0: 'false' };
    Object.assign(process.env, linuxGit);
    try {
      const alias = 'skills/h/.g\u200cit/config';
      const w = await workspace([{}, { ...BASE, [alias]: 'volume copy\n' }], { gitFiles: { ...GIT_FILES, [alias]: 'git copy\n' } });
      await recordVersionPaths(w.projectId, v(1), [...Object.keys(BASE), alias], { kind: 'system', id: null, label: 'Import' }, 'Import', at(-30));
      await runConfigGitExportTick(at(0));

      expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v(1));
      expect(fileAt(w.bare, 'main', alias).toString()).toBe('git copy\n');
      expect(readPaths().has(alias)).toBe(false);
      expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(1), lastErrorCode: 'path_skipped' });
    } finally {
      for (const key of Object.keys(linuxGit)) delete process.env[key];
    }
  });

  test('a row counted on another branch never gives the count: after the workspace moves from a managed repository to its own, whose branch kortix holds an older export, the run lists the head again', async () => {
    const w = await workspace([{}, BASE]);
    await runConfigGitExportTick(at(0));
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(1), lastErrorCode: null });

    // v2 adds a path git cannot keep; v3 changes another file only.
    const v2 = fake.land(w.volumeId, { 'skills/x/.git/config': '[core]\n' });
    const v3 = fake.land(w.volumeId, { 'prompts/a.md': 'A.\n' });
    await setHead(w.projectId, v3);
    // The repository becomes the workspace's own; its branch kortix already holds an export that names v2.
    const tip = tipOf(w.bare);
    const message = `Config version ${v2}\n\nKortix-Config-Version: ${v2}`;
    const older = out(root, '-c', 'user.name=Kortix', '-c', 'user.email=noreply@kortix.ai', '--git-dir', w.bare, 'commit-tree', `${tip}^{tree}`, '-p', tip, '-m', message);
    git(root, '--git-dir', w.bare, 'update-ref', 'refs/heads/kortix', older);
    await db.update(projects).set({ metadata: { experimental: { config_volume: true } } }).where(eq(projects.projectId, w.projectId));

    const listed = await listingsOf(1);
    expect(log(w.bare, 'kortix', 2).map((c) => trailerOf(c.body))).toEqual([v3, v2]);
    expect(listed).toEqual([{ route: 'list', path: '/', at: v3 }]);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v3, lastErrorCode: 'path_skipped' });
  });
});
