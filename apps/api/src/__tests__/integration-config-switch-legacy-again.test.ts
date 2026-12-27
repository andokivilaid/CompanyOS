/**
 * Integration test (real Postgres, a local git repository, Platinum faked at
 * `fetch`): the switch of a workspace whose manifest is in an old format
 * (projects/config-switch/convert.ts) stops half way, runs again, meets a
 * commit, heals a workspace that is on, and goes off again.
 */
import { describe, expect, spyOn, test } from 'bun:test';

const { eq } = await import('drizzle-orm');
const { projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { CONFIG_CONVERSION_MESSAGE } = await import('../projects/agent-split-plan');
const { importWorkspaceConfigFromGit } = await import('../projects/config-volume/import');
const switching = await import('../projects/config-switch/switch');
const { platinum } = await import('./helpers/config-import');
const { gitWorkspace, isOn, metadataOf, OTHER, pushNow, writeConfigVolume } = await import('./helpers/config-switch');
const { batch, dryThenReal } = await import('./helpers/config-switch-batch');
const { LEGACY_WORKSPACES, V1, V2, whatSessionsGet } = await import('./helpers/legacy-config');
const { installOneTreeSuite } = await import('./helpers/one-tree-switch');
const { branchFiles, configFiles } = await import('./helpers/repo-sync');

installOneTreeSuite('integration-config-switch-legacy-again');

describe('off again', () => {
  for (const [name, files] of LEGACY_WORKSPACES) {
    test(`${name}: git holds the converted config, and a session gets the same from it`, async () => {
      const ws = await gitWorkspace({ ...files, ...OTHER });
      const before = await whatSessionsGet(ws.projectId);
      await writeConfigVolume(ws.projectId, true);
      expect(await whatSessionsGet(ws.projectId)).toEqual(before);
      const config = await configFiles(ws.projectId);
      await writeConfigVolume(ws.projectId, false);
      expect(await isOn(ws.projectId)).toBe(false);
      const machine = files['.kortix/Dockerfile'];
      expect(branchFiles(ws.repo)).toEqual({ ...config, ...OTHER, ...(machine ? { '.kortix/Dockerfile': machine } : {}) });
      expect(await whatSessionsGet(ws.projectId)).toEqual(before);
    });
  }
});

describe('stopped at the conversion', () => {
  for (const when of ['before', 'after'] as const) {
    test(`${when} its version lands: git serves, and the next run converts git's tree`, async () => {
      const ws = await gitWorkspace({ ...V2, ...OTHER });
      platinum.goOn();
      // Storage names no author, as production does.
      platinum.anonymous = true;
      platinum.stopAt = () => (platinum.plans.at(-1)?.message === CONFIG_CONVERSION_MESSAGE ? when : null);
      const ran = writeConfigVolume(ws.projectId, true).then(() => 'ran' as const);
      expect(await Promise.race([ran, platinum.stopped.promise.then(() => 'stopped' as const)])).toBe('stopped');
      platinum.goOn();
      expect(await isOn(ws.projectId)).toBe(false);
      pushNow(ws, { 'agents/lead.md': '---\ndescription: Leads, later.\nmode: primary\npermission: { edit: ask }\n---\nYou lead, later.\n' });
      const before = await whatSessionsGet(ws.projectId);
      expect(JSON.stringify(before)).toContain('You lead, later.');
      expect(await dryThenReal(ws)).toMatchObject({ state: 'switched', converted_from: 2 });
      expect(await whatSessionsGet(ws.projectId)).toEqual(before);
    });
  }
});

describe('a commit during the switch', () => {
  test('of the old manifest, after the last look at git: no agent gets more, and the switch says so', async () => {
    const ws = await gitWorkspace({ ...V2, ...OTHER });
    const before = await whatSessionsGet(ws.projectId);
    const real = switching.gitMovedSince;
    let looks = 0;
    const look = spyOn(switching, 'gitMovedSince').mockImplementation(async (projectId, sha) => {
      const moved = await real(projectId, sha);
      if (looks++ === 0) pushNow(ws, { 'kortix.yaml': V2['kortix.yaml']!.replace('connectors: []', 'connectors: all') });
      return moved;
    });
    try {
      await writeConfigVolume(ws.projectId, true);
    } finally {
      look.mockRestore();
    }
    expect(await isOn(ws.projectId)).toBe(true);
    expect(await whatSessionsGet(ws.projectId)).toEqual(before);
  });
});

describe('on already, with an old manifest on the config volume', () => {
  /** What an import before the switch converted left. `path_access` stored as given. */
  async function onUnconverted(files: Record<string, string>, access: boolean | null) {
    const ws = await gitWorkspace({ ...files, ...OTHER });
    await importWorkspaceConfigFromGit(ws.projectId);
    const metadata = await metadataOf(ws.projectId);
    const experimental = { ...(metadata.experimental as object), config_volume: true, ...(access === null ? {} : { path_access: access }) };
    await db.update(projects).set({ metadata: { ...metadata, experimental } }).where(eq(projects.projectId, ws.projectId));
    return ws;
  }

  for (const [access, files] of [[null, V2], [false, V1], [true, V2]] as const) {
    test(`path_access ${access === null ? 'never written' : access ? 'on' : 'stored off'}: converted, and once`, async () => {
      const ws = await onUnconverted(files, access);
      const before = await whatSessionsGet(ws.projectId);
      expect(await dryThenReal(ws)).toMatchObject({ state: 'healed', converted_from: files === V1 ? 1 : 2 });
      expect(await whatSessionsGet(ws.projectId)).toEqual(before);
      expect((await configFiles(ws.projectId))['kortix.yaml']).not.toContain('kortix_version');
      expect((await batch([ws.projectId])).records[0]).toMatchObject({ state: 'already_switched', converted_from: null });
    });
  }
});
