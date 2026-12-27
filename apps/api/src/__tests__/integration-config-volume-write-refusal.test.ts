/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): a workspace served from its config
 * volume (flag `config_volume` on and a volume head) refuses a config write
 * to its default branch in git, with 409 `served_from_config_volume`, for
 * every writer that does not save to the volume yet. Every reader serves the
 * volume, so a write that landed in git would change nothing the workspace
 * runs: a deleted trigger would keep firing.
 *
 * The refusal sits where every config write passes: the commit writer
 * (`commitMultipleFilesToBranch`). Since P4.2 every API writer saves to the
 * volume (`integration-config-volume-writers-*.test.ts`, the trigger writer
 * in `integration-config-volume-writers-triggers.test.ts`), so this file
 * covers a manifest write that names no writer (`commitManifest` without
 * one: the refusal is its safety net), trigger delete and disable (on the
 * volume, never git), and a skill removal that reads the volume, never git.
 * The merge and the git proxy have their own files:
 * `integration-config-volume-merge-refusal.test.ts` and
 * `integration-config-volume-push-refusal.test.ts`.
 *
 * With the flag off every write lands as before.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { MANIFEST, SERVED, call, writeRefusalFixtures } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { loadRow } = await import('../connectors/manifest-mutation');
const { commitManifest, loadManifestForEdit, removeTriggerFromManifest } = await import('../projects/lib/trigger-manifest');

const fake = fakePlatinum();
// Points the API's mirror cache into a temporary directory for the whole file.
const cache = createLocalGitUpstream('config-volume-write-refusal');
const { tipOf, fileAt, workspace, remove } = writeRefusalFixtures(fake, { prefix: 'kortix-cv-write-refusal-' });
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-volume-write-refusal');
  fake.install();
  // The commit writer pushes to a local bare repository without a token.
  process.env.KORTIX_LOCAL_DEV = '1';
});
afterAll(() => {
  if (previousLocalDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = previousLocalDev;
  fake.uninstall();
  cache.remove();
  remove();
});

/** The trigger writes: on the volume since the trigger writer moved (P4.2 follow-up), each through its route. */
const WRITES: Array<{ name: string; run: (w: Workspace) => ReturnType<typeof call> }> = [
  { name: 'trigger delete', run: (w) => call(w, 'DELETE', `/v1/projects/${w.projectId}/triggers/side-hook`) },
  { name: 'trigger disable', run: (w) => call(w, 'PATCH', `/v1/projects/${w.projectId}/triggers/side-cron`, { enabled: false }) },
];

describe('the commit writer: config writes to the default branch', () => {
  test(`a manifest write that names no writer: flag on throws 409 ${SERVED} and git is unchanged; flag off commits`, async () => {
    const write = async (w: Workspace) => {
      const row = (await loadRow(w.projectId))!;
      const manifest = removeTriggerFromManifest(await loadManifestForEdit(row), 'side-hook');
      return commitManifest(row, manifest, 'chore: delete trigger side-hook');
    };
    const on = await workspace('on');
    const before = tipOf(on.bare);
    await expect(write(on)).rejects.toMatchObject({ code: SERVED });
    expect(tipOf(on.bare)).toBe(before);

    const off = await workspace('off');
    const offBefore = tipOf(off.bare);
    expect(await write(off)).toEqual({ ok: true });
    expect(tipOf(off.bare)).not.toBe(offBefore);
  });

  for (const write of WRITES) {
    test(`${write.name}: flag on saves on the volume and git is unchanged; flag off commits`, async () => {
      const on = await workspace('on');
      const before = tipOf(on.bare);
      const saved = await write.run(on);
      expect(saved.status).toBe(200);
      expect(tipOf(on.bare)).toBe(before);

      const off = await workspace('off');
      const offBefore = tipOf(off.bare);
      const landed = await write.run(off);
      expect(landed.status).toBe(200);
      expect(tipOf(off.bare)).not.toBe(offBefore);
    });
  }

  /**
   * Git gained a skill after the import (a write before the flag turned on),
   * its registry in an imported file. The served manifest, the volume's,
   * imports nothing and registers no such skill: the removal reads the
   * volume, answers that the folder is no project skill, and git is
   * unchanged. With the flag off it removes the files from git.
   */
  const SKILL_IN_IMPORT = {
    'kortix.yaml': `${MANIFEST}imports:\n  - config/skills.yaml\n`,
    'config/skills.yaml': 'skills:\n  side-skill: skills/side-skill\n',
    'skills/side-skill/SKILL.md': '---\nname: side-skill\ndescription: synthetic\n---\n\n# side-skill\n',
  };
  const removeSkill = (w: Workspace) =>
    call(w, 'POST', `/v1/projects/${w.projectId}/skills/remove`, { folder: 'skills/side-skill', confirm: true });

  test('skill removal of a skill only git holds: flag on reads the volume, 400 and git is unchanged; flag off removes the files', async () => {
    const on = await workspace('on', { main: SKILL_IN_IMPORT });
    const before = tipOf(on.bare);
    const refused = await removeSkill(on);
    expect(refused.status).toBe(400);
    expect(tipOf(on.bare)).toBe(before);

    const off = await workspace('off', { main: SKILL_IN_IMPORT });
    const landed = await removeSkill(off);
    expect(landed).toMatchObject({ status: 200, body: { removed: ['skills/side-skill/SKILL.md'] } });
    expect(() => fileAt(off.bare, 'skills/side-skill/SKILL.md')).toThrow();
  });
});
