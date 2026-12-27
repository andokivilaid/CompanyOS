/**
 * Integration test (real Postgres, a local git repository, Platinum faked at
 * `fetch`): turning `config_volume` off gives git every change made while it
 * was on, config and `/Project` alike, before git serves the workspace again
 * (projects/config-switch/off.ts); and on again brings git's changes back.
 */
import { describe, expect, test } from 'bun:test';

const { installOneTreeSuite, CONFIG } = await import('./helpers/one-tree-switch');
const { gitWorkspace, IN_PROJECT, isOn, OTHER, writeConfigVolume } = await import('./helpers/config-switch');
const { branchFiles, configFiles, editFolder, folderFiles, saveConfig, tip } = await import('./helpers/repo-sync');
const { refusalOf } = await import('./helpers/config-import');

installOneTreeSuite('integration-config-switch-off');

describe('turning config_volume off', () => {
  for (const managed of [true, false]) {
    test(`${managed ? "a repository Kortix manages" : "the customer's own repository"}: the default branch gets every change made while on`, async () => {
      const ws = await gitWorkspace(undefined, { managed });
      await writeConfigVolume(ws.projectId, true);
      await saveConfig(ws.projectId, { 'workflows/daily.md': '# Daily, saved\n', 'skills/new/SKILL.md': '# New\n' });
      await editFolder(ws.projectId, 'docs/guide.md', '# Guide, edited\n');
      await editFolder(ws.projectId, 'Apps/site/app.js', 'run()\n');
      await editFolder(ws.projectId, 'Memory/notes.md', '# Notes, more\n');
      await editFolder(ws.projectId, 'scripts/report.sh', null);
      await writeConfigVolume(ws.projectId, false);
      expect(await isOn(ws.projectId)).toBe(false);
      const { 'scripts/report.sh': _gone, ...other } = OTHER;
      expect(branchFiles(ws.repo)).toEqual({
        ...(await configFiles(ws.projectId)),
        ...other,
        'docs/guide.md': '# Guide, edited\n',
        'apps/site/app.js': 'run()\n',
        'memory/notes.md': '# Notes, more\n',
      });
    });
  }

  test('on again: git is the truth, so what git changed, added and removed while off is what the workspace has', async () => {
    const ws = await gitWorkspace();
    await writeConfigVolume(ws.projectId, true);
    await editFolder(ws.projectId, 'docs/guide.md', '# Guide, edited\n');
    await writeConfigVolume(ws.projectId, false);
    await ws.repo.push({ ...pulled(ws), 'docs/guide.md': '# Guide, from git\n', 'README.md': null, 'docs/more.md': '# More\n', 'workflows/daily.md': null, 'workflows/weekly.md': '# Weekly\n' });
    await writeConfigVolume(ws.projectId, true);
    const { 'README.md': _gone, ...rest } = IN_PROJECT;
    expect(await folderFiles(ws.projectId)).toEqual({ ...rest, 'docs/guide.md': '# Guide, from git\n', 'docs/more.md': '# More\n' });
    const config = await configFiles(ws.projectId);
    expect(config['workflows/weekly.md']).toBe('# Weekly\n');
    expect(Object.keys(config)).not.toContain('workflows/daily.md');
  });

  test('a change git cannot take refuses, names the path and leaves the flag on; the operator can leave it behind', async () => {
    const ws = await gitWorkspace({ ...CONFIG, ...OTHER });
    await writeConfigVolume(ws.projectId, true);
    await editFolder(ws.projectId, 'memory/lost.md', '# Lost\n');
    const refused = await refusalOf(writeConfigVolume(ws.projectId, false));
    expect(refused).toMatchObject({ code: 'config_off_not_in_git', status: 409 });
    expect(JSON.stringify(refused!.detail)).toContain('memory/lost.md');
    expect(await isOn(ws.projectId)).toBe(true);
    await writeConfigVolume(ws.projectId, false, { configOff: { leaveBehind: true } });
    expect(await isOn(ws.projectId)).toBe(false);
    expect(await folderFiles(ws.projectId)).toHaveProperty(['memory/lost.md']);
  });

  test('nothing changed while on: git gets only the agents in their own files', async () => {
    const ws = await gitWorkspace();
    await writeConfigVolume(ws.projectId, true);
    await writeConfigVolume(ws.projectId, false);
    const once = tip(ws);
    expect(branchFiles(ws.repo)).toMatchObject(OTHER);
    await writeConfigVolume(ws.projectId, true);
    await writeConfigVolume(ws.projectId, false);
    expect(tip(ws)).toBe(once);
  });
});

/** A push from a laptop starts from the branch: Kortix's commits first. */
function pulled(ws: Awaited<ReturnType<typeof gitWorkspace>>): Record<string, never> {
  Bun.spawnSync(['git', 'pull', '--quiet', '--ff-only', 'origin', 'main'], { cwd: `${ws.repo.root}/seed` });
  return {};
}
