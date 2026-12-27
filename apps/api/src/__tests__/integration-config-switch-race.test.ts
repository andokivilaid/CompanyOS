/**
 * Integration test (real Postgres, a local git repository, Platinum faked at
 * `fetch`): a commit that lands in git while `config_volume` turns on loses
 * nothing, config and other files (projects/config-switch/switch.ts).
 */
import { describe, expect, spyOn, test } from 'bun:test';

const { installOneTreeSuite } = await import('./helpers/one-tree-switch');
const { gitWorkspace, IN_PROJECT, isOn, pushDuringWrite, pushNow, writeConfigVolume } = await import('./helpers/config-switch');
const { configFiles, folderFiles, branchFiles } = await import('./helpers/repo-sync');
const { refusalOf } = await import('./helpers/config-import');
const switching = await import('../projects/config-switch/switch');

installOneTreeSuite('integration-config-switch-race');

const LATE = { 'workflows/daily.md': '# Daily, changed\n', 'docs/guide.md': '# Guide, changed\n', 'apps/new/index.html': '<h1>New</h1>\n' };

async function servesLate(projectId: string) {
  expect(await isOn(projectId)).toBe(true);
  expect(await folderFiles(projectId)).toEqual({ ...IN_PROJECT, 'docs/guide.md': LATE['docs/guide.md'], 'Apps/new/index.html': LATE['apps/new/index.html'] });
  const config = await configFiles(projectId);
  expect(config['workflows/daily.md']).toBe(LATE['workflows/daily.md']);
  expect(Object.keys(config)).toContain('agents/writer.yaml');
}

describe('a commit that lands while config_volume turns on', () => {
  for (const nth of [0, 3]) {
    test(`during storage write ${nth}: the switch starts again from it`, async () => {
      const ws = await gitWorkspace();
      const push = pushDuringWrite(ws, nth, LATE);
      await writeConfigVolume(ws.projectId, true);
      expect(push.landed()).toBe(true);
      await servesLate(ws.projectId);
    });
  }

  test('after the last look at git: it comes in right after the flag, and git gets nothing back', async () => {
    const ws = await gitWorkspace();
    const real = switching.gitMovedSince;
    let looks = 0;
    const look = spyOn(switching, 'gitMovedSince').mockImplementation(async (projectId, sha) => {
      const moved = await real(projectId, sha);
      if (looks++ === 0) pushNow(ws, LATE);
      return moved;
    });
    try {
      await writeConfigVolume(ws.projectId, true);
    } finally {
      look.mockRestore();
    }
    await servesLate(ws.projectId);
    expect(branchFiles(ws.repo)).toMatchObject(LATE);
  });

  test('a branch that keeps moving refuses the switch; a quiet one switches', async () => {
    const ws = await gitWorkspace();
    let n = 0;
    const look = spyOn(switching, 'gitMovedSince').mockImplementation(async () => {
      pushNow(ws, { 'docs/guide.md': `# Guide ${++n}\n` });
      return true;
    });
    try {
      expect(await refusalOf(writeConfigVolume(ws.projectId, true))).toMatchObject({ code: 'config_switch_git_moving', status: 409 });
    } finally {
      look.mockRestore();
    }
    expect(n).toBe(3);
    expect(await isOn(ws.projectId)).toBe(false);
    await writeConfigVolume(ws.projectId, true);
    expect(await folderFiles(ws.projectId)).toEqual({ ...IN_PROJECT, 'docs/guide.md': '# Guide 3\n' });
  });
});
