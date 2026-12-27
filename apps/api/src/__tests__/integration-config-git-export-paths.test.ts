/**
 * Integration test (real Postgres, local bare git repositories as the
 * remotes, Platinum faked at `fetch`): which paths a commit of the config git
 * export (Config Volume Plan P7.1) writes and removes.
 *
 * - A file that became a folder, and a folder that became a file: exported
 *   in one tick, on the changed-path export and on the whole-tree export.
 * - A version whose paths add up to more than `ARG_MAX` bytes exports: the
 *   tree listings run in chunks bounded by bytes.
 * - Versions exported from their changed paths after a clean run never read
 *   the path index and never list a version.
 *
 * Folders in Platinum's diff: `integration-config-git-export-folders.test.ts`.
 * Paths git cannot keep: `…-skips.test.ts`. Which paths the export may
 * remove at all, and drift: `…-scope.test.ts`. A branch path the volume
 * never held: `…-rule.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';

const pathIndex = await import('../projects/config-volume/paths');
const { runConfigGitExportTick } = await import('../projects/config-git-export/export');
const { BASE, GIT_FILES, THREE, at, fake, fileAt, filesAt, install, landSaved, log, out, recordSaved, remove, root, setHead, statusOf, trailerOf, v, workspace } = await import(
  './helpers/config-git-export'
);

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-git-export-paths');
  install();
});
afterAll(remove);

describe('the config git export paths', () => {
  test('a file that becomes a folder, and back: each exported in one tick on the changed-path export', async () => {
    const w = await workspace([{}, { ...BASE, 'skills/foo': 'one file\n' }], { indexed: true });
    await runConfigGitExportTick(at(0));
    expect(fileAt(w.bare, 'main', 'skills/foo').toString()).toBe('one file\n');

    const folder = await landSaved(w, { 'skills/foo/SKILL.md': '# Foo\n', 'skills/foo/ref.md': 'Ref.\n' }, ['skills/foo']);
    await setHead(w.projectId, folder);
    await runConfigGitExportTick(at(1));
    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(folder);
    expect(filesAt(w.bare, 'main').filter((p) => p.startsWith('skills/'))).toEqual(['skills/foo/SKILL.md', 'skills/foo/ref.md']);

    const file = await landSaved(w, { 'skills/foo': 'a file again\n' }, ['skills/foo/SKILL.md', 'skills/foo/ref.md']);
    await setHead(w.projectId, file);
    await runConfigGitExportTick(at(2));
    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(file);
    expect(filesAt(w.bare, 'main').filter((p) => p.startsWith('skills/'))).toEqual(['skills/foo']);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: file, lastErrorCode: null });
  });

  test('a file that is a folder in the version, and a folder that is a file (paths the volume held): one tick on the whole-tree export', async () => {
    const w = await workspace([{}, { ...BASE, 'skills/foo/SKILL.md': '# Foo\n', 'skills/bar': 'bar file\n' }], {
      gitFiles: { ...GIT_FILES, 'skills/foo': 'foo file\n', 'skills/bar/SKILL.md': '# Bar\n' },
    });
    // Version 1 replaced git's two paths, so the path index names them for it (a save records each path it writes or removes).
    await recordSaved(w.projectId, v(1), ['skills/foo', 'skills/foo/SKILL.md', 'skills/bar', 'skills/bar/SKILL.md']);
    await runConfigGitExportTick(at(0));
    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v(1));
    expect(filesAt(w.bare, 'main').filter((p) => p.startsWith('skills/'))).toEqual(['skills/bar', 'skills/foo/SKILL.md']);
  });

  test('a version whose paths add up to more than 1 MiB exports: each tree listing stays under ARG_MAX', async () => {
    // Platinum takes a path of up to 4 KiB (255 bytes a name): 280 paths of ~4,000 bytes are 1.1 MB, past macOS's ARG_MAX of 1 MiB.
    const folder = `skills/long/${Array.from({ length: 15 }, () => 'a'.repeat(250)).join('/')}`;
    const deep = (i: number) => `${folder}/${'b'.repeat(240)}-${i}.md`;
    const many = Object.fromEntries(Array.from({ length: 280 }, (_, i) => [deep(i), `# ${i}\n`]));
    const w = await workspace([{}, { ...BASE, ...many }]);
    await runConfigGitExportTick(at(0));

    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v(1));
    expect(out(root, '--git-dir', w.bare, 'ls-tree', '--name-only', `main:${folder}`).split('\n')).toHaveLength(280);
    expect(fileAt(w.bare, 'main', deep(279)).toString()).toBe('# 279\n');
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(1), lastErrorCode: null });
  });

  test('versions exported from their changed paths after a clean run never read the path index and never list a version', async () => {
    const w = await workspace(THREE);
    await runConfigGitExportTick(at(0));
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(3), lastErrorCode: null });
    const a = fake.land(w.volumeId, { 'prompts/a.md': 'A.\n' });
    const b = fake.land(w.volumeId, { 'prompts/b.md': 'B.\n' });
    await setHead(w.projectId, b);
    const spy = spyOn(pathIndex, 'indexedPaths');
    const seen = fake.reads.length;
    try {
      await runConfigGitExportTick(at(1));
      expect(log(w.bare, 'main', 2).map((c) => trailerOf(c.body))).toEqual([b, a]);
      expect(spy).toHaveBeenCalledTimes(0);
      expect(fake.reads.slice(seen).filter((r) => r.route === 'list')).toEqual([]);
      expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: b, lastErrorCode: null });
    } finally {
      spy.mockRestore();
    }
  });
});
