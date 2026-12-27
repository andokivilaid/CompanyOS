/**
 * Integration test (real Postgres, local bare git repositories as the
 * remotes, Platinum faked at `fetch`): the config git export (Config Volume
 * Plan P7.1) and the default branch's workspace validator.
 *
 * - The default branch declares `config_validator` (or the version adds
 *   one): nothing is pushed, `failed` / `validator_present`, until a new head
 *   lands after a person's git change removed it. An own repository's
 *   `kortix` branch is not checked.
 * - Every file a reader could take as the manifest counts: a `manifest_path`
 *   that names a missing file, or a custom file without the key, does not
 *   hide a root `kortix.yaml` / `kortix.yml` that declares one.
 *
 * A manifest that does not parse, and a manifest read that fails:
 * `integration-config-git-export-manifest.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

const { runConfigGitExportTick } = await import('../projects/config-git-export/export');
const { BASE, GIT_FILES, MANIFEST, THREE, at, fake, install, log, out, rawPush, remove, root, setHead, statusOf, tipOf, trailerOf, v, workspace } =
  await import('./helpers/config-git-export');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-git-export-validator');
  install();
});
afterAll(remove);

const VALIDATED = `${MANIFEST}config_validator: "true"\n`;
/** The trailers of `ref`'s newest `n` commits, newest first. */
const trailers = (bare: string, n: number) => log(bare, 'main', n).map((c) => trailerOf(c.body) ?? null);
const REFUSED = { status: 'failed', lastErrorCode: 'validator_present', nextAttemptAt: null };

describe('the config git export and the workspace validator', () => {
  test('the default branch declares a workspace validator: nothing is pushed until a new head lands after git removed it', async () => {
    const w = await workspace(THREE, { gitFiles: { ...GIT_FILES, 'kortix.yaml': VALIDATED } });
    const seed = tipOf(w.bare);
    await runConfigGitExportTick(at(0));
    expect(tipOf(w.bare)).toBe(seed);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'failed', lastErrorCode: 'validator_present', failedHeadVersionId: v(3), nextAttemptAt: null });

    // Failed: no retry for the same head.
    await runConfigGitExportTick(at(120));
    expect(tipOf(w.bare)).toBe(seed);

    // A person's reviewed change removes the validator from git; then a new version lands.
    const reviewed = rawPush(w.bare, { 'kortix.yaml': MANIFEST }, 'Remove the config validator');
    const v4 = fake.land(w.volumeId, { 'prompts/a.md': 'A.\n' });
    await setHead(w.projectId, v4);
    await runConfigGitExportTick(at(121));
    expect(trailers(w.bare, 5)).toEqual([v4, v(3), v(2), v(1), null]);
    expect(out(root, '--git-dir', w.bare, 'rev-parse', 'main~4')).toBe(reviewed);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v4, lastErrorCode: null });
  });

  test("a version that adds a validator pushes nothing; an own repository's kortix branch is not checked", async () => {
    const adds = await workspace([{}, { ...BASE, 'kortix.yaml': VALIDATED }]);
    const seed = tipOf(adds.bare);
    await runConfigGitExportTick(at(0));
    expect(tipOf(adds.bare)).toBe(seed);
    expect(await statusOf(adds.projectId)).toMatchObject({ status: 'failed', lastErrorCode: 'validator_present', failedHeadVersionId: v(1) });

    const own = await workspace([{}, { ...BASE, 'kortix.yaml': VALIDATED }], { managed: false, gitFiles: { ...GIT_FILES, 'kortix.yaml': VALIDATED } });
    await runConfigGitExportTick(at(1));
    expect(trailerOf(log(own.bare, 'kortix', 1)[0]!.body)).toBe(v(1));
    expect(await statusOf(own.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(1) });
  });

  test('manifest_path names a missing file: the root kortix.yaml with a validator still refuses the push', async () => {
    const w = await workspace(THREE, { manifestPath: 'config/missing.yaml', gitFiles: { ...GIT_FILES, 'kortix.yaml': VALIDATED } });
    const seed = tipOf(w.bare);
    await runConfigGitExportTick(at(0));
    expect(tipOf(w.bare)).toBe(seed);
    expect(await statusOf(w.projectId)).toMatchObject({ ...REFUSED, failedHeadVersionId: v(3) });
  });

  test('manifest_path names a custom file without a validator: a root kortix.yml with one still refuses the push', async () => {
    const custom = { ...GIT_FILES, 'config/kortix.yaml': MANIFEST, 'kortix.yml': VALIDATED };
    delete (custom as Record<string, string>)['kortix.yaml'];
    const w = await workspace(THREE, { manifestPath: 'config/kortix.yaml', gitFiles: custom });
    const seed = tipOf(w.bare);
    await runConfigGitExportTick(at(0));
    expect(tipOf(w.bare)).toBe(seed);
    expect(await statusOf(w.projectId)).toMatchObject({ ...REFUSED, failedHeadVersionId: v(3) });
  });
});
