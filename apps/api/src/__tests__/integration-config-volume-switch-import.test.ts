/**
 * Integration test (real Postgres, a real local git repository, Platinum
 * faked at `fetch`): turning `config_volume` on imports first
 * (feature-flags/write.ts, projects/config-switch/). A change merged into git
 * before the switch is on the volume when the volume becomes the truth; an
 * import that refuses keeps the flag off. A commit that lands while it runs:
 * integration-config-switch-race.test.ts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';

const { db } = await import('../shared/db');
const { configVersionPaths, projects } = await import('@kortix/db');
const { eq } = await import('drizzle-orm');
const { config } = await import('../config');
const { logger } = await import('../lib/logger');
const { explicitOverride, resolveFeatureFlag } = await import('../feature-flags/registry');
const configSwitch = await import('../projects/config-switch/switch');
const { toggleEffectsSettled } = await import('../feature-flags/toggle-effects');
const { writeProjectFeatureFlag } = await import('../feature-flags/write');
const { findConfigVolume, saveConfigVersionBytes } = await import('../projects/config-volume');
const { versionRecords } = await import('../projects/config-volume/paths');
const { importWorkspaceConfigFromGit } = await import('../projects/config-volume/import');
const { cleanupFixtures, installFakePlatinum, platinum, refusalOf, removeFakePlatinum, workspace } = await import('./helpers/config-import');

// The kill switch of Drive-style access: config_volume on would switch it too (the fold, A8.5), and this fake names
// versions `vc_<n>`, which no switch serves. integration-path-access-fold.test.ts runs the switch after the import.
const savedPathAccess = config.KORTIX_PATH_ACCESS;
beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only config-volume-switch-import');
  config.KORTIX_PATH_ACCESS = 'off';
  installFakePlatinum();
});
afterAll(() => {
  config.KORTIX_PATH_ACCESS = savedPathAccess;
  removeFakePlatinum();
});
afterEach(cleanupFixtures);

const CONFIG_FILES: Record<string, string> = {
  'kortix.yaml': 'kortix_version: 3\n',
  'agents/worker.md': 'The worker.\n',
};

/** The message of the volume head's version: an import names the git commit it copied. */
async function headMessage(projectId: string): Promise<string | null> {
  const head = (await findConfigVolume(projectId))?.head ?? null;
  return head ? ((await versionRecords(projectId, [head])).get(head)?.message ?? null) : null;
}

async function flagOn(projectId: string): Promise<boolean> {
  const [row] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, projectId));
  return resolveFeatureFlag(row!.metadata, 'config_volume');
}

describe('turning config_volume on imports first', () => {
  test('the switch imports git\'s tip, then turns the flag on: the volume head is git\'s config at the tip', async () => {
    const { projectId, repo } = await workspace('switch-import', { ...CONFIG_FILES });
    // A change merged into git before the switch: the volume has it.
    const tip = await repo.push({ 'agents/worker.md': 'The worker, changed in git before the switch.\n' });
    expect(await findConfigVolume(projectId)).toBeNull();
    await writeProjectFeatureFlag(projectId, 'config_volume', true, { operatorChecked: true });
    expect(await flagOn(projectId)).toBe(true);
    expect(await headMessage(projectId)).toBe(`Import from git ${tip}`);
  });

  test('an import that refuses (git has no manifest) throws, and the flag stays off with no volume', async () => {
    const { projectId } = await workspace('switch-refused', { 'agents/worker.md': 'No manifest.\n' }, { manifestPath: 'kortix.yaml' });
    const refused = await refusalOf(writeProjectFeatureFlag(projectId, 'config_volume', true, { operatorChecked: true }));
    expect(refused).toMatchObject({ code: 'config_import_no_manifest', status: 409 });
    expect(await flagOn(projectId)).toBe(false);
    expect(await findConfigVolume(projectId)).toBeNull();
  });

  test('a volume head git does not have yet (the switch to off ended before the export): the switch keeps it, imports nothing, and turns the flag on', async () => {
    const { projectId, repo } = await workspace('switch-unexported', { ...CONFIG_FILES });
    await writeProjectFeatureFlag(projectId, 'config_volume', true, { operatorChecked: true });
    const cv = (await findConfigVolume(projectId))!;
    const saved = await saveConfigVersionBytes(cv, {
      files: [{ path: 'agents/worker.md', bytes: new TextEncoder().encode('The worker, changed by a person.\n') }],
      base: cv.head!,
      author: { kind: 'person', id: 'user-1', label: 'Example Person' },
      message: 'a person edits the worker',
    });
    const personHead = saved.status === 'applied' ? saved.version.id : null;
    expect(personHead).toMatch(/^vc_/);
    await db.update(projects).set({ metadata: {} }).where(eq(projects.projectId, projectId));
    await repo.push({ 'agents/worker.md': 'The worker, changed in git while the flag was off.\n' });
    platinum.reset();
    await writeProjectFeatureFlag(projectId, 'config_volume', true, { operatorChecked: true });
    expect(await flagOn(projectId)).toBe(true);
    expect(platinum.writes()).toEqual([]);
    expect((await findConfigVolume(projectId))!.head).toBe(personHead);
  });

  test('an import head the path index lacks (imported before the index existed): Platinum names the import as its author, so the switch imports git\'s tip', async () => {
    const { projectId, repo } = await workspace('switch-unindexed', { ...CONFIG_FILES });
    await importWorkspaceConfigFromGit(projectId);
    await db.delete(configVersionPaths).where(eq(configVersionPaths.projectId, projectId));
    const tip = await repo.push({ 'agents/worker.md': 'The worker, changed in git after the import.\n' });
    await writeProjectFeatureFlag(projectId, 'config_volume', true, { operatorChecked: true });
    expect(await flagOn(projectId)).toBe(true);
    expect(await headMessage(projectId)).toBe(`Import from git ${tip}`);
  });

  test('after the flag write, a repository that cannot be read is logged and never thrown: the switch stands', async () => {
    const { projectId } = await workspace('switch-settle-fails', { ...CONFIG_FILES });
    const errors: string[] = [];
    const spy = spyOn(logger, 'error').mockImplementation(((message: string) => void errors.push(message)) as typeof logger.error);
    const look = spyOn(configSwitch, 'gitMovedSince').mockImplementationOnce(async () => {
      await db.update(projects).set({ repoUrl: 'file:///missing.git' }).where(eq(projects.projectId, projectId));
      return false;
    });
    try {
      await writeProjectFeatureFlag(projectId, 'config_volume', true, { operatorChecked: true });
      await toggleEffectsSettled();
    } finally {
      look.mockRestore();
      spy.mockRestore();
    }
    expect(errors.filter((message) => message.startsWith('[config-switch]')).length).toBeGreaterThan(0);
    expect(await flagOn(projectId)).toBe(true);
    expect((await findConfigVolume(projectId))?.head).toMatch(/^vc_/);
  });

  test('under the kill switch KORTIX_CONFIG_VOLUMES=off, a write of on is stored and imports nothing: the flag resolves off', async () => {
    const { projectId } = await workspace('switch-kill', { ...CONFIG_FILES });
    const switchBefore = config.KORTIX_CONFIG_VOLUMES;
    try {
      config.KORTIX_CONFIG_VOLUMES = 'off';
      await writeProjectFeatureFlag(projectId, 'config_volume', true, { operatorChecked: true });
      expect(await flagOn(projectId)).toBe(false);
    } finally {
      config.KORTIX_CONFIG_VOLUMES = switchBefore;
    }
    const [row] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, projectId));
    expect(explicitOverride(row!.metadata, 'config_volume')).toBe(true);
    expect(await findConfigVolume(projectId)).toBeNull();
  });

  test('a write that leaves the flag on with a volume imports nothing', async () => {
    const { projectId } = await workspace('switch-noop', { ...CONFIG_FILES });
    await writeProjectFeatureFlag(projectId, 'config_volume', true, { operatorChecked: true });
    platinum.reset();
    await writeProjectFeatureFlag(projectId, 'config_volume', true, { operatorChecked: true });
    expect(platinum.writes()).toEqual([]);
  });
});
