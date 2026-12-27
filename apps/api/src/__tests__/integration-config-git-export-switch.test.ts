/**
 * Integration test (real Postgres, local bare git repositories as the
 * remotes, Platinum faked at `fetch`): the `config_volume` switch and the
 * first export to a branch (Config Volume Plan P7, found by the P7.5 dev
 * check).
 *
 * - On: a workspace whose export skipped with `flag_off` (its next look up to
 *   an hour away) is due at once, and the next tick exports.
 * - The first export to a branch starts after the volume's newest import:
 *   the versions before it, an older import included, never reach the branch.
 * - Off: the switch sends the versions git lacks itself, so main holds every
 *   version made while on. A workspace with no repository switches at once,
 *   and a repository that cannot take them refuses the switch.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { join } from 'node:path';

const { eq } = await import('drizzle-orm');
const { projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { runConfigGitExportTick } = await import('../projects/config-git-export/export');
const { writeProjectFeatureFlag } = await import('../feature-flags/write');
const { toggleEffectsSettled } = await import('../feature-flags/toggle-effects');
const { resolveFeatureFlag } = await import('../feature-flags/registry');
const { BASE, THREE, fake, fileAt, filesAt, install, log, out, remove, root, setHead, statusOf, tipOf, trailerOf, v, workspace } = await import('./helpers/config-git-export');

// The kill switch of Drive-style access: config_volume on would switch it too (the fold, A8.5) and move every
// agent into its own file, saved as the account owner, whom this suite's account lacks.
// integration-path-access-fold.test.ts runs that switch.
const savedPathAccess = config.KORTIX_PATH_ACCESS;
beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-git-export-switch');
  config.KORTIX_PATH_ACCESS = 'off';
  install();
});
afterAll(() => {
  config.KORTIX_PATH_ACCESS = savedPathAccess;
  remove();
});

const IMPORT = { kind: 'system', id: 'import', label: 'Import' };

async function flagOf(projectId: string): Promise<boolean> {
  const [row] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, projectId));
  return resolveFeatureFlag(row?.metadata, 'config_volume');
}

describe('the config_volume switch', () => {
  test('on: a workspace whose export skipped with flag_off is due at once, and the next tick exports', async () => {
    const w = await workspace([{}, { ...BASE }], { flag: false, gitFiles: BASE });
    fake.onBehalfOf.set(v(1), IMPORT);
    const seed = tipOf(w.bare);
    await runConfigGitExportTick(new Date());
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'skipped', lastErrorCode: 'flag_off' });
    await writeProjectFeatureFlag(w.projectId, 'config_volume', true, { operatorChecked: true });
    await toggleEffectsSettled();
    const latest = fake.land(w.volumeId, { ...BASE, 'agents/writer.md': 'You write well.\n' });
    await setHead(w.projectId, latest);
    // The skip's wait (10 minutes) has not passed: only the switch makes the workspace due.
    await runConfigGitExportTick(new Date());
    expect(log(w.bare, 'main', 4).map((c) => trailerOf(c.body))).toEqual([latest, undefined]);
    expect(log(w.bare, 'main', 4)[1]!.sha).toBe(seed);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: latest });
  });

  test('off: the switch exports what git lacks; main then holds every version made while on', async () => {
    const w = await workspace(THREE);
    await runConfigGitExportTick(new Date());
    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(v(3));
    // A version made while on, which no tick has exported yet.
    const latest = fake.land(w.volumeId, { ...BASE, 'agents/writer.md': 'You write best.\n' });
    await setHead(w.projectId, latest);
    await writeProjectFeatureFlag(w.projectId, 'config_volume', false, { operatorChecked: true });
    expect(await flagOf(w.projectId)).toBe(false);
    expect(trailerOf(log(w.bare, 'main', 1)[0]!.body)).toBe(latest);
    expect(fileAt(w.bare, 'main', 'agents/writer.md').toString()).toBe('You write best.\n');
  });

  test('off: a workspace with no repository switches at once', async () => {
    const w = await workspace(THREE, { repo: false });
    const started = Date.now();
    await writeProjectFeatureFlag(w.projectId, 'config_volume', false, { operatorChecked: true });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(await flagOf(w.projectId)).toBe(false);
  });

  test('off: a repository that cannot take the versions refuses the switch, unless the operator leaves them behind', async () => {
    const w = await workspace(THREE);
    await db.update(projects).set({ repoUrl: join(root, 'missing.git') }).where(eq(projects.projectId, w.projectId));
    const refused = await writeProjectFeatureFlag(w.projectId, 'config_volume', false, { operatorChecked: true }).then(() => null, (err: unknown) => err);
    expect(refused).toMatchObject({ code: 'config_off_not_in_git', status: 409 });
    expect(await flagOf(w.projectId)).toBe(true);
    await writeProjectFeatureFlag(w.projectId, 'config_volume', false, { operatorChecked: true, configOff: { leaveBehind: true } });
    expect(await flagOf(w.projectId)).toBe(false);
  });
});

describe('the first export to a branch', () => {
  test("starts after the volume's newest import: the versions before it, an older import included, never reach the branch", async () => {
    const OLD = { ...BASE, 'agents/writer.md': 'An old prompt.\n' };
    const w = await workspace([
      {},
      OLD,
      { ...BASE },
      { ...OLD, 'skills/old/SKILL.md': '# Old\n' },
      { ...BASE },
      { ...BASE, 'skills/notes/SKILL.md': '# Notes\n' },
      { ...BASE, 'skills/notes/SKILL.md': '# Notes\n', 'agents/writer.md': 'You write well.\n' },
    ]);
    fake.onBehalfOf.set(v(2), IMPORT);
    fake.onBehalfOf.set(v(4), IMPORT);
    const seed = tipOf(w.bare);
    await runConfigGitExportTick(new Date());
    const commits = log(w.bare, 'main', 3);
    expect(commits.map((c) => trailerOf(c.body))).toEqual([v(6), v(5), undefined]);
    expect(commits[2]!.sha).toBe(seed);
    // No commit of main ever held the older copies.
    const bodies = out(root, '--git-dir', w.bare, 'log', '--format=%B', 'main');
    for (const old of [v(1), v(2), v(3), v(4)]) expect(bodies).not.toContain(old);
    expect(out(root, '--git-dir', w.bare, 'log', '--format=%H', 'main', '--', 'skills/old')).toBe('');
    expect(filesAt(w.bare, commits[1]!.sha)).toContain('skills/notes/SKILL.md');
    expect(fileAt(w.bare, 'main', 'agents/writer.md').toString()).toBe('You write well.\n');
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(6) });
  });

  test('a volume whose newest version is the import: nothing is exported, and the status covers the head', async () => {
    const w = await workspace([{}, { ...BASE, 'agents/writer.md': 'An old prompt.\n' }, { ...BASE }]);
    fake.onBehalfOf.set(v(2), IMPORT);
    const seed = tipOf(w.bare);
    await runConfigGitExportTick(new Date());
    expect(tipOf(w.bare)).toBe(seed);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(2) });
  });
});
