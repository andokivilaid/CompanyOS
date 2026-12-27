/**
 * Integration test (real Postgres, local bare git repositories as the
 * remotes, Platinum faked at `fetch`): the config git export (Config Volume
 * Plan P7.1) on a branch, or after a push, too large to list in one captured
 * git call. Such a call stops at 10 MiB (10,485,760 bytes) of output and
 * fails the export with `git_failed` on every retry. Each test builds a branch
 * folder or a push past that cap with git's plumbing (one blob, one index).
 *
 * - A whole tree (the first export onto an own repository): the paths to
 *   remove come from the path index and are looked up at the parent one by
 *   one. The branch is never listed whole.
 * - A push since the last export: the drift check reads the comparison as a
 *   stream and stops at the first config path. A push of more than 10,000
 *   changed paths: `integration-config-git-export-drift.test.ts`.
 * - A file of the version at the path of a large branch folder: the folder is
 *   looked up by its own path, and its files are read only up to the first
 *   one the commit keeps.
 * - A folder the version removes over a large branch folder: the held paths
 *   under it are looked up one by one, never the folder's files.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

const { runConfigGitExportTick } = await import('../projects/config-git-export/export');
const {
  BASE,
  MANIFEST,
  at,
  blobOf,
  fake,
  fileAt,
  install,
  landSaved,
  log,
  longPaths,
  out,
  pushBlobs,
  recordSaved,
  remove,
  retireAll,
  root,
  setHead,
  statusOf,
  trailerOf,
  v,
  workspace,
} = await import('./helpers/config-git-export');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-git-export-big-branch');
  install();
});
afterAll(remove);

/**
 * A branch folder past the cap: 9,000 files of 1,140-byte paths. Listing it
 * whole prints 10.7 MB. The push names fewer paths than the drift check
 * reads (10,000), so the version after it exports from its changed paths.
 */
const WIDE = { files: 9_000, bytes: 1_140 };
/** A push past the cap: 9,000 files of 1,250-byte paths. The comparison with the last export prints 11.3 MB. */
const LONG = { files: 9_000, bytes: 1_250 };

/** `shape.files` files of one blob under `folder`, pushed by a person onto `main`. Answers the new tip. */
function pushFolder(bare: string, folder: string, shape: { files: number; bytes: number }, extra: Array<readonly [string, string]> = []): string {
  const row = blobOf(bare, 'row\n');
  return pushBlobs(bare, [...longPaths(folder, shape.files, shape.bytes).map((path) => [path, row] as const), ...extra], `a person adds ${shape.files} files under ${folder}`);
}

/** The listings of `version` read after read number `from`: `['']` when the version was read as one whole tree. */
const listedAt = (version: string, from: number) =>
  fake.reads
    .slice(from)
    .filter((r) => r.route === 'list' && r.at === version)
    .map((r) => r.path.replace(/^\//, ''));

/** Each path where `to` differs from `from` in the remote, with git's status. */
const changesBetween = (bare: string, from: string, to: string) => out(root, '--git-dir', bare, 'diff-tree', '-r', '--name-status', from, to);

/** A workspace whose version 1 (`files`) is exported; the remote's branch is `main`. */
async function exported(files: Record<string, string>) {
  const w = await workspace([{}, files], { indexed: true });
  expect(await runConfigGitExportTick(at(0))).toBe(1);
  expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(1), lastErrorCode: null });
  return w;
}

describe('the config git export on a branch or a push too large to list in one git call', () => {
  test('the first export onto an own repository whose default branch holds 9,000 files of 1,140-byte paths: one whole tree, the held path the version lacks removed, every other branch file kept', async () => {
    await retireAll();
    const w = await workspace([{}, BASE], { managed: false, gitFiles: { ...BASE, 'prompts/old.md': 'the volume held this\n', 'notes/plan.txt': 'a person wrote this\n' } });
    // The import replaced prompts/old.md: the path index names it for version 1, which does not hold it.
    await recordSaved(w.projectId, v(1), ['prompts/old.md']);
    const pushed = pushFolder(w.bare, 'data/big', WIDE);
    expect(await runConfigGitExportTick(at(0))).toBe(1);

    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(1), lastErrorCode: null });
    expect(trailerOf(log(w.bare, 'kortix', 1)[0]!.body)).toBe(v(1));
    // Against the default branch, the export removed the held path and changed nothing else.
    expect(changesBetween(w.bare, pushed, 'kortix')).toBe('D\tprompts/old.md');
  });

  test('a push of 9,000 files of 1,250-byte paths since the last export, none of them config: the next version exports from its changed paths', async () => {
    await retireAll();
    const w = await exported(BASE);
    const pushed = pushFolder(w.bare, 'data/long', LONG);
    const v2 = fake.land(w.volumeId, { 'prompts/hello.md': 'Hello.\n' });
    await setHead(w.projectId, v2);
    const seen = fake.reads.length;
    expect(await runConfigGitExportTick(at(1))).toBe(1);

    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v2, lastErrorCode: null });
    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v2);
    expect(listedAt(v2, seen)).toEqual([]);
    expect(changesBetween(w.bare, pushed, 'main')).toBe('A\tprompts/hello.md');
  });

  test('the same push with the manifest changed after the 9,000 paths: the drift check reads on to it, and the next version restores the whole tree', async () => {
    await retireAll();
    const w = await exported(BASE);
    // Git compares paths in byte order: every data/ path comes before kortix.yaml.
    const pushed = pushFolder(w.bare, 'data/long', LONG, [['kortix.yaml', blobOf(w.bare, `${MANIFEST}# a person's note\n`)]]);
    const v2 = fake.land(w.volumeId, { 'prompts/hello.md': 'Hello.\n' });
    await setHead(w.projectId, v2);
    const seen = fake.reads.length;
    expect(await runConfigGitExportTick(at(1))).toBe(1);

    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v2, lastErrorCode: null });
    expect(listedAt(v2, seen)).toEqual(['']);
    expect(fileAt(w.bare, 'main', 'kortix.yaml').toString()).toBe(MANIFEST);
    expect(changesBetween(w.bare, pushed, 'main')).toBe('M\tkortix.yaml\nA\tprompts/hello.md');
  });

  test("a file of the version at the path of a branch folder of 9,000 files of 1,140-byte paths: the version's own file under it goes, the write is left out, ok with path_skipped", async () => {
    await retireAll();
    const w = await exported({ ...BASE, 'data/big/a.md': 'A\n' });
    const pushed = pushFolder(w.bare, 'data/big', WIDE);
    // The version turns the folder into a file: its file data/big/a.md goes, and sorts before every file the person pushed.
    const v2 = await landSaved(w, { 'data/big': 'a file\n' }, ['data/big/a.md']);
    await setHead(w.projectId, v2);
    expect(await runConfigGitExportTick(at(1))).toBe(1);

    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v2, lastErrorCode: 'path_skipped' });
    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v2);
    expect(changesBetween(w.bare, pushed, 'main')).toBe('D\tdata/big/a.md');
  });

  test('a folder the version removes, where the branch holds 9,000 files of 1,140-byte paths a person pushed under it: the held file goes, every pushed file stays', async () => {
    await retireAll();
    const w = await exported({ ...BASE, 'data/big/held.md': 'held\n' });
    const pushed = pushFolder(w.bare, 'data/big', WIDE);
    // Platinum's answer: the folder data is gone, named once. The held paths under it are looked up, never the folder's files.
    const v2 = await landSaved(w, {}, ['data/big/held.md']);
    fake.diffs.set(v2, [{ status: 'deleted', path: 'data', type: 'dir' }]);
    await setHead(w.projectId, v2);
    expect(await runConfigGitExportTick(at(1))).toBe(1);

    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v2, lastErrorCode: null });
    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v2);
    expect(changesBetween(w.bare, pushed, 'main')).toBe('D\tdata/big/held.md');
  });
});
