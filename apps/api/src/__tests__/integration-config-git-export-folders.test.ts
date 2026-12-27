/**
 * Integration test (real Postgres, local bare git repositories as the
 * remotes, Platinum faked at `fetch`): folders in Platinum's diff and the
 * config git export (Config Volume Plan P7.1).
 *
 * Platinum's diff names a folder as an entry of its own (a new or removed
 * folder, one whose own mode changed, a file that became a folder), and its
 * read of a folder answers `409 not_a_file`.
 * - A folder that still exists at the version removes at most a file at
 *   exactly its path, never a file under it: an existing folder whose mode
 *   changed keeps every file the version did not change.
 * - A file that became a folder is gone: next to the folder's files, and
 *   when the folder is empty.
 * - A path the version no longer holds (`path_not_found`) that is a folder
 *   in git: every file under it goes, also when the diff names only the
 *   folder.
 * - A read of a path under a file (`409 not_a_directory`, a folder that
 *   became a file) is a path the version no longer holds: the version
 *   exports, and the file under the old folder goes.
 *
 * App source and memory under a removed folder:
 * `integration-config-git-export-scope.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

const { runConfigGitExportTick } = await import('../projects/config-git-export/export');
const { BASE, at, fake, fileAt, filesAt, install, log, out, remove, root, setHead, statusOf, trailerOf, workspace } = await import('./helpers/config-git-export');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-git-export-folders');
  install();
});
afterAll(remove);

const under = (bare: string, folder: string) => filesAt(bare, 'main').filter((path) => path.startsWith(`${folder}/`));

describe('the config git export and folders', () => {
  test('the diff names a folder that still exists (its mode changed): every file under it that the version did not change stays', async () => {
    // The path index names both files: what keeps a.md is the folder rule, not a missing row.
    const w = await workspace([{}, { ...BASE, 'skills/foo/a.md': 'A\n', 'skills/foo/b.md': 'B\n' }], { indexed: true });
    await runConfigGitExportTick(at(0));
    const a = out(root, '--git-dir', w.bare, 'rev-parse', 'main:skills/foo/a.md');

    const v2 = fake.land(w.volumeId, { 'skills/foo/b.md': 'B2\n' });
    // Platinum's answer: the folder's own mode changed, and one file under it.
    fake.diffs.set(v2, [
      { status: 'modified', path: 'skills/foo', type: 'dir' },
      { status: 'modified', path: 'skills/foo/b.md', type: 'file' },
    ]);
    await setHead(w.projectId, v2);
    await runConfigGitExportTick(at(1));

    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v2);
    expect(under(w.bare, 'skills')).toEqual(['skills/foo/a.md', 'skills/foo/b.md']);
    expect(out(root, '--git-dir', w.bare, 'rev-parse', 'main:skills/foo/a.md')).toBe(a);
    expect(fileAt(w.bare, 'main', 'skills/foo/b.md').toString()).toBe('B2\n');
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v2, lastErrorCode: null });
  });

  test("a file that became a folder is gone: next to the folder's files, and when the folder is empty", async () => {
    const w = await workspace([{}, { ...BASE, 'skills/foo': 'a file\n', 'tools/run': '#!/bin/sh\n' }], { indexed: true });
    await runConfigGitExportTick(at(0));
    expect(filesAt(w.bare, 'main')).toContain('tools/run');

    const v2 = fake.land(w.volumeId, { 'skills/foo/SKILL.md': '# Foo\n' }, ['skills/foo', 'tools/run']);
    // Platinum's answer: `skills/foo` is a folder with a new file now; `tools/run` an empty folder (the fake keeps no empty folder).
    fake.diffs.set(v2, [
      { status: 'modified', path: 'skills/foo', type: 'dir' },
      { status: 'added', path: 'skills/foo/SKILL.md', type: 'file' },
      { status: 'modified', path: 'tools/run', type: 'dir' },
    ]);
    fake.inject(/^content \/tools\/run$/, 409, 'not_a_file');
    await setHead(w.projectId, v2);
    await runConfigGitExportTick(at(1));

    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v2);
    expect(under(w.bare, 'skills')).toEqual(['skills/foo/SKILL.md']);
    expect(filesAt(w.bare, 'main')).not.toContain('tools/run');
    expect(fake.calls).toContain('content /tools/run');
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v2, lastErrorCode: null });
  });

  test('a read under a file answers 409 not_a_directory (a folder that became a file): the version exports, the file under the folder goes', async () => {
    const w = await workspace([{}, { ...BASE, 'skills/foo/SKILL.md': '# Foo\n' }], { indexed: true });
    await runConfigGitExportTick(at(0));
    expect(under(w.bare, 'skills')).toEqual(['skills/foo/SKILL.md']);

    const v2 = fake.land(w.volumeId, { 'skills/foo': 'a file now\n' }, ['skills/foo/SKILL.md']);
    // Platinum's file-system answer for a path under a file.
    fake.inject(/^content \/skills\/foo\/SKILL\.md$/, 409, 'not_a_directory');
    await setHead(w.projectId, v2);
    const seen = fake.calls.length;
    await runConfigGitExportTick(at(1));

    expect(fake.calls.slice(seen)).toContain('content /skills/foo/SKILL.md');
    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v2);
    expect(filesAt(w.bare, 'main').filter((path) => path.startsWith('skills/'))).toEqual(['skills/foo']);
    expect(fileAt(w.bare, 'main', 'skills/foo').toString()).toBe('a file now\n');
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v2, lastErrorCode: null });
  });

  test('the diff names a removed folder once: every file under it goes from the branch', async () => {
    const w = await workspace([{}, { ...BASE, 'skills/dir/a.md': 'A\n', 'skills/dir/sub/b.md': 'B\n', 'skills/keep/SKILL.md': '# Keep\n' }], { indexed: true });
    await runConfigGitExportTick(at(0));
    expect(under(w.bare, 'skills')).toEqual(['skills/dir/a.md', 'skills/dir/sub/b.md', 'skills/keep/SKILL.md']);

    const gone = fake.land(w.volumeId, {}, ['skills/dir/a.md', 'skills/dir/sub/b.md']);
    fake.diffs.set(gone, [{ status: 'deleted', path: 'skills/dir', type: 'dir' }]);
    await setHead(w.projectId, gone);
    await runConfigGitExportTick(at(1));
    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(gone);
    expect(under(w.bare, 'skills')).toEqual(['skills/keep/SKILL.md']);
  });
});
