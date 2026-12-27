/**
 * Integration test (real Postgres, a real local git repository, Platinum
 * faked at `fetch`): the GitHub sync and the git
 * export around a switch to one tree that is taken back (projects/one-tree/):
 * the repository keeps its own files.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { makeConfigExportDue, runConfigGitExportTick } from '../projects/config-git-export/export';
import { switchToOneTree } from '../projects/one-tree/move';
import { runOneTreeSwitchTick } from '../projects/one-tree/recover';
import * as undo from '../projects/one-tree/undo';
import { pullAndPush } from './helpers/concurrent-edits';
import { refusalOf } from './helpers/config-import';
import { failing, FOLDER, leaseRanOut } from './helpers/one-tree-interrupted';
import { driveFiles, folderWorkspace, installOneTreeSuite } from './helpers/one-tree-switch';
import { branchFiles, commitsSince, saveConfig, settle as syncSettled, tick as syncTick, tip } from './helpers/repo-sync';

installOneTreeSuite('integration-one-tree-stopped-repo');

describe('a switch that is taken back, and the repository', () => {
  test('GitHub sync and the git export wait for the clean-up, and the repository and /Project stay as they were', async () => {
    const ws = await folderWorkspace({}, { repo: { 'README.md': '# Synthetic\n', 'scripts/run.sh': 'echo 1\n' }, sync: true });
    await syncSettled();
    const [sha, project] = [tip(ws), driveFiles(ws, '/Project')];
    const died = spyOn(undo, 'undoSwitch').mockRejectedValue(new Error('the process stopped'));
    await refusalOf(switchToOneTree(ws.projectId, failing()));
    died.mockRestore();
    expect(await syncTick()).toBe(0);
    await leaseRanOut(ws);
    await runOneTreeSwitchTick();
    await syncSettled();
    expect(commitsSince(ws.repo, sha)).toEqual([]);
    expect(driveFiles(ws, '/Project')).toEqual(project);
  });

  test('the one-way export removes no file of the repository for a version that was taken back', async () => {
    const ws = await folderWorkspace(FOLDER, { repo: { 'README.md': '# Of the repository\n' } });
    await runConfigGitExportTick();
    const files = branchFiles(ws.repo);
    expect(files['README.md']).toBe('# Of the repository\n');
    await refusalOf(switchToOneTree(ws.projectId, failing(() => saveConfig(ws.projectId, { 'workflows/daily.md': '# Daily, changed\n' }))));
    await makeConfigExportDue(ws.projectId);
    await runConfigGitExportTick();
    expect(branchFiles(ws.repo)).toEqual({ ...files, 'workflows/daily.md': '# Daily, changed\n' });
    // Later too, when a push makes the export send a whole version.
    await pullAndPush(ws.repo, { 'workflows/daily.md': '# From git\n' });
    await saveConfig(ws.projectId, { 'workflows/weekly.md': '# Weekly\n' });
    await makeConfigExportDue(ws.projectId);
    await runConfigGitExportTick();
    expect(branchFiles(ws.repo)).toEqual({ ...files, 'workflows/daily.md': '# Daily, changed\n', 'workflows/weekly.md': '# Weekly\n' });
  });
});
