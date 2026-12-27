/**
 * Integration test (real Postgres, local bare git repositories as the
 * remotes, Platinum faked at `fetch`): the config git export (Config Volume
 * Plan P7.1) of a version that holds more files than one whole tree may
 * export (`CONFIG_EXPORT_MAX_FILES`, 5,000), after a push of more changed
 * paths than the drift check reads (`CONFIG_DRIFT_SCAN_PATHS`, 10,000).
 *
 * The version grows by two exports of its changed paths, 2,600 files each,
 * under a folder outside the fixed config folders: the path index holds them,
 * so the drift check past 10,000 paths compares each of them at both
 * commits. A push of 10,001 app files changes no config path and no held
 * path: the next version exports from its changed paths and is `ok`, where a
 * whole tree would be over the cap. The next push of 10,001 app files also
 * adds a manifest name, which git compares after them: the drift check still
 * finds it, the version goes to one whole tree, over the cap, and fails with
 * `version_too_large`. Nothing is pushed.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';

const { CONFIG_DRIFT_SCAN_PATHS, CONFIG_EXPORT_MAX_FILES, runConfigGitExportTick } = await import('../projects/config-git-export/export');
const { BASE, at, blobOf, fake, install, landSaved, out, pushBlobs, remove, retireAll, root, setHead, statusOf, tipOf, workspace } = await import(
  './helpers/config-git-export'
);

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-git-export-drift-cap');
  install();
});
afterAll(remove);

/** `n` small files under `folder`. */
const many = (folder: string, n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${folder}/p${String(i).padStart(5, '0')}.md`, `Page ${i}.\n`]));

/** `n` app files of one blob under `folder`. */
function appFiles(bare: string, folder: string, n: number): Array<readonly [string, string]> {
  const row = blobOf(bare, 'row\n');
  return Array.from({ length: n }, (_, i) => [`${folder}/f${String(i).padStart(5, '0')}.js`, row] as const);
}

test(`a version of more than ${CONFIG_EXPORT_MAX_FILES} files after a push of ${CONFIG_DRIFT_SCAN_PATHS + 1} app files exports from its changed paths; a manifest change in the next such push is still found`, async () => {
  await retireAll();
  const w = await workspace([{}, BASE], { indexed: true });
  expect(await runConfigGitExportTick(at(0))).toBe(1);
  for (const [i, folder] of ['library/a', 'library/b'].entries()) {
    const next = await landSaved(w, many(folder, 2_600));
    await setHead(w.projectId, next);
    expect(await runConfigGitExportTick(at(i + 1))).toBe(1);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: next, lastErrorCode: null });
  }

  const pushed = pushBlobs(w.bare, appFiles(w.bare, 'apps/site', CONFIG_DRIFT_SCAN_PATHS + 1), 'a person adds 10,001 app files');
  // 5,203 files: more than one whole tree may export.
  const big = await landSaved(w, { 'prompts/hello.md': 'Hello.\n' });
  await setHead(w.projectId, big);
  const seen = fake.reads.length;
  expect(await runConfigGitExportTick(at(3))).toBe(1);

  expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: big, lastErrorCode: null });
  expect(fake.reads.slice(seen).filter((r) => r.route === 'list' && r.at === big)).toEqual([]);
  expect(out(root, '--git-dir', w.bare, 'diff-tree', '-r', '--name-status', pushed, 'main')).toBe('A\tprompts/hello.md');

  const tip = pushBlobs(
    w.bare,
    [...appFiles(w.bare, 'apps/docs', CONFIG_DRIFT_SCAN_PATHS + 1), ['kortix.yml', blobOf(w.bare, 'kortix_version: 3\n')]],
    'a person adds 10,001 more app files and a second manifest',
  );
  const bigger = await landSaved(w, { 'prompts/bye.md': 'Bye.\n' });
  await setHead(w.projectId, bigger);
  await runConfigGitExportTick(at(4));

  expect(await statusOf(w.projectId)).toMatchObject({ status: 'failed', lastErrorCode: 'version_too_large', lastVersionId: big, failedHeadVersionId: bigger });
  expect(tipOf(w.bare)).toBe(tip);
}, 120_000);
