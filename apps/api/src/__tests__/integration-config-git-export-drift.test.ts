/**
 * Integration test (real Postgres, local bare git repositories as the
 * remotes, Platinum faked at `fetch`): the drift check of the config git
 * export (Config Volume Plan P7.1) on a push of more changed paths than it
 * reads (`CONFIG_DRIFT_SCAN_PATHS`, 10,000).
 *
 * Up to the bound, the check reads the push's changed paths as a stream and
 * stops at the first config path or held path. Past it, the check reads no
 * more of the push: it compares only the config paths by name (the manifest
 * names, the root files, and each fixed folder as one tree) and the held
 * paths, at the last export commit and at the branch tip. Only a change
 * there sends the next version to one whole tree; after any other push the
 * next version exports from its changed paths. App source and memory are
 * content, never config, even where the volume held them.
 *
 * Each push below adds 10,001 app files (`apps/site/`). Git compares them
 * before every path the test changes after them (`kortix.yml`, `notes/`,
 * `prompts/`, `skills/`), so the stream stops before it reaches those.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

const { CONFIG_DRIFT_SCAN_PATHS, runConfigGitExportTick } = await import('../projects/config-git-export/export');
const { BASE, at, blobOf, fake, fileAt, install, landSaved, out, pushBlobs, remove, retireAll, root, setHead, statusOf, v, workspace } = await import(
  './helpers/config-git-export'
);

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-git-export-drift');
  install();
});
afterAll(remove);

/** The listings of `version` read after read number `from`: `['']` when the version was read as one whole tree. */
const listedAt = (version: string, from: number) =>
  fake.reads
    .slice(from)
    .filter((r) => r.route === 'list' && r.at === version)
    .map((r) => r.path.replace(/^\//, ''));

/** Each path where `to` differs from `from` in the remote, with git's status. */
const changesBetween = (bare: string, from: string, to: string) => out(root, '--git-dir', bare, 'diff-tree', '-r', '--name-status', from, to);

/** `n` files of one blob under `folder`, in git's order. */
function filesUnder(bare: string, folder: string, n: number): Array<readonly [string, string]> {
  const row = blobOf(bare, 'row\n');
  return Array.from({ length: n }, (_, i) => [`${folder}/f${String(i).padStart(5, '0')}`, row] as const);
}

/** A workspace whose version 1 (`files`, in the path index) is exported; the remote's branch is `main`. */
async function exported(files: Record<string, string>) {
  const w = await workspace([{}, files], { indexed: true });
  expect(await runConfigGitExportTick(at(0))).toBe(1);
  expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(1), lastErrorCode: null });
  return w;
}

/** Land a version that adds one prompt and export it at minute `minute`: ok. Answers what the run listed of it. */
async function exportNext(w: { projectId: string; volumeId: string }, minute: number): Promise<string[]> {
  const next = fake.land(w.volumeId, { 'prompts/hello.md': 'Hello.\n' });
  await setHead(w.projectId, next);
  const seen = fake.reads.length;
  expect(await runConfigGitExportTick(at(minute))).toBe(1);
  expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: next, lastErrorCode: null });
  return listedAt(next, seen);
}

/** Version 1: config files, and a held file outside the fixed folders. */
const HELD = { ...BASE, 'prompts/p.md': 'P.\n', 'notes/held.md': 'held\n' };

describe('the drift check of the config git export past 10,000 changed paths', () => {
  test.each([CONFIG_DRIFT_SCAN_PATHS, CONFIG_DRIFT_SCAN_PATHS + 1])(
    'a push of %i files since the last export, none of them config or held: the next version exports from its changed paths',
    async (n) => {
      await retireAll();
      const w = await exported(BASE);
      const pushed = pushBlobs(w.bare, filesUnder(w.bare, 'data', n), `a person adds ${n} files`);

      expect(await exportNext(w, 1)).toEqual([]);
      expect(changesBetween(w.bare, pushed, 'main')).toBe('A\tprompts/hello.md');
    },
  );

  test.each<[string, (bare: string) => Array<readonly [string, string, string?]>]>([
    ['a manifest name the export commit lacks (kortix.yml)', (bare) => [['kortix.yml', blobOf(bare, 'kortix_version: 3\n')]]],
    ['a file under a fixed folder the export commit lacks (skills/)', (bare) => [['skills/new/SKILL.md', blobOf(bare, '# New\n')]]],
    ['a file under a fixed folder both commits hold (prompts/)', (bare) => [['prompts/new.md', blobOf(bare, 'New.\n')]]],
    ['the bytes of a held file outside the fixed folders', (bare) => [['notes/held.md', blobOf(bare, 'a person edits it\n')]]],
    ['the mode of a held file outside the fixed folders, its bytes kept', (bare) => [['notes/held.md', blobOf(bare, 'held\n'), '100755']]],
  ])('a push of 10,001 app files and of %s: the drift check finds the change, and the next version restores the whole tree', async (_, change) => {
    await retireAll();
    const w = await exported(HELD);
    pushBlobs(w.bare, [...filesUnder(w.bare, 'apps/site', CONFIG_DRIFT_SCAN_PATHS + 1), ...change(w.bare)], 'a person adds 10,001 app files and changes config');

    expect(await exportNext(w, 1)).toEqual(['']);
    // The whole tree wrote the held file back, bytes and mode.
    expect(fileAt(w.bare, 'main', 'notes/held.md').toString()).toBe('held\n');
    expect(out(root, '--git-dir', w.bare, 'ls-tree', 'main', '--', 'notes/held.md').split(' ')[0]).toBe('100644');
  });

  test('a held file the last export removed, where the push adds a folder at its path: no held file changed, so the next version exports from its changed paths', async () => {
    await retireAll();
    const w = await exported({ ...BASE, 'notes/old': 'old\n' });
    const removed = await landSaved(w, {}, ['notes/old']);
    await setHead(w.projectId, removed);
    expect(await runConfigGitExportTick(at(1))).toBe(1);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: removed, lastErrorCode: null });
    const pushed = pushBlobs(
      w.bare,
      [...filesUnder(w.bare, 'apps/site', CONFIG_DRIFT_SCAN_PATHS + 1), ['notes/old/x.md', blobOf(w.bare, 'a person writes here\n')]],
      'a person adds 10,001 app files and a folder at an old held path',
    );

    expect(await exportNext(w, 2)).toEqual([]);
    expect(changesBetween(w.bare, pushed, 'main')).toBe('A\tprompts/hello.md');
  });

  test('held app source and memory that the push writes: content is never config, so the next version exports from its changed paths', async () => {
    await retireAll();
    // The path index names the volume's app source and memory; the export never writes them, so git lacks them.
    const w = await exported({ ...BASE, 'apps/site/held.js': 'volume app\n', 'memory/held.md': 'volume memory\n' });
    const pushed = pushBlobs(
      w.bare,
      [
        ...filesUnder(w.bare, 'apps/site', CONFIG_DRIFT_SCAN_PATHS + 1),
        ['apps/site/held.js', blobOf(w.bare, 'a person writes the app\n')],
        ['memory/held.md', blobOf(w.bare, 'a person writes memory\n')],
      ],
      'a person adds 10,001 app files and writes held app source and memory',
    );

    expect(await exportNext(w, 1)).toEqual([]);
    expect(changesBetween(w.bare, pushed, 'main')).toBe('A\tprompts/hello.md');
  });
});
