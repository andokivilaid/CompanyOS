/**
 * Integration test (real Postgres, a real local git repository, Platinum
 * faked at `fetch`, which keeps no author and no message of a version): the
 * one-way export after switches to one tree that were taken back
 * (projects/config-git-export/undone-moves.ts). It never sends what a
 * switch added and took back, whatever came next.
 */
import { beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { makeConfigExportDue, runConfigGitExportTick } from '../projects/config-git-export/export';
import * as volume from '../projects/config-volume';
import * as paths from '../projects/config-volume/paths';
import { switchToOneTree } from '../projects/one-tree/move';
import { runOneTreeSwitchTick } from '../projects/one-tree/recover';
import { platinum, refusalOf } from './helpers/config-import';
import { expectUndone, failing, FOLDER, leaseRanOut, stoppedBeforeTheFlag, switchRow } from './helpers/one-tree-interrupted';
import { folderWorkspace, installOneTreeSuite, type OneTreeWorkspace, switchOn } from './helpers/one-tree-switch';
import { branchFiles, commitsSince, saveConfig, tip } from './helpers/repo-sync';

installOneTreeSuite('integration-one-tree-undone-export');
beforeEach(() => {
  platinum.anonymous = true;
});

// Put together here, so no file of the repository holds one.
const KEY = `aws_access_key_id = "${'AKIA'}${'Q7RZ3NPX5TLW8VKD'}"\n`;
const REPO = { 'README.md': FOLDER['README.md']!, 'scripts/key.py': KEY };
const WITH_KEY = { ...FOLDER, 'scripts/key.py': KEY };

async function exportNow(ws: OneTreeWorkspace): Promise<void> {
  await makeConfigExportDue(ws.projectId);
  await runConfigGitExportTick();
}

describe('a failed switch, then a good one, before the next export', () => {
  test.each([
    ['the first took its files back itself', (ws: OneTreeWorkspace) => refusalOf(switchToOneTree(ws.projectId, failing()))],
    ['the first stopped, and the second took them back', async (ws: OneTreeWorkspace) => {
      await stoppedBeforeTheFlag(ws, { ...FOLDER, 'scripts/key.py': KEY });
      await leaseRanOut(ws);
    }],
  ])('%s: the repository keeps every file, also one that looks like it holds a secret', async (_, first) => {
    const ws = await folderWorkspace(WITH_KEY, { repo: REPO });
    await exportNow(ws);
    const [before, sha] = [branchFiles(ws.repo), tip(ws)];
    await first(ws);
    await switchOn(ws);
    await exportNow(ws);
    expect(branchFiles(ws.repo)).toEqual({ ...before, 'scripts/sync.py': FOLDER['scripts/sync.py']! });
    // The move of the switch that counted is sent; no commit removes a file.
    expect(commitsSince(ws.repo, sha).length).toBeGreaterThan(0);
    await saveConfig(ws.projectId, { 'README.md': '# Edited after\n' });
    await exportNow(ws);
    expect(branchFiles(ws.repo)).toEqual({ ...before, 'scripts/sync.py': FOLDER['scripts/sync.py']!, 'README.md': '# Edited after\n' });
  });
});

describe('an undo that stops between its version and the record of it', () => {
  test('the retry finds the version, and the repository keeps its files', async () => {
    const ws = await folderWorkspace(FOLDER, { repo: REPO });
    await exportNow(ws);
    const before = branchFiles(ws.repo);
    const real = paths.recordVersionPaths;
    const record = spyOn(paths, 'recordVersionPaths').mockImplementation(async (...args) => {
      if (args[4].endsWith(': taken back')) throw new Error('the process stopped');
      return real(...args);
    });
    await refusalOf(switchToOneTree(ws.projectId, failing()));
    record.mockRestore();
    expect(await switchRow(ws)).toMatchObject({ phase: 'undoing' });
    await exportNow(ws);
    expect(branchFiles(ws.repo)).toEqual(before);
    await leaseRanOut(ws);
    await runOneTreeSwitchTick();
    await expectUndone(ws);
    await exportNow(ws);
    expect(branchFiles(ws.repo)).toEqual(before);
  });

  test('storage never says whether that version landed: the same, whether it did or not', async () => {
    for (const what of ['landed', 'not_landed'] as const) {
      const ws = await folderWorkspace(FOLDER, { repo: REPO });
      await exportNow(ws);
      const before = branchFiles(ws.repo);
      platinum.loseCommitAnswer = (plan) => (plan.removes?.length ? what : null);
      await refusalOf(switchToOneTree(ws.projectId, failing()));
      platinum.loseCommitAnswer = null;
      expect(await switchRow(ws)).toMatchObject({ phase: 'undoing' });
      await leaseRanOut(ws);
      await runOneTreeSwitchTick();
      await expectUndone(ws);
      await exportNow(ws);
      expect(branchFiles(ws.repo)).toEqual(before);
    }
  });
});

describe('an export that started before the switch', () => {
  test('stops at the version of a switch that is not decided, and sends nothing of it', async () => {
    const ws = await folderWorkspace(FOLDER, { repo: REPO });
    await exportNow(ws);
    const before = branchFiles(ws.repo);
    await saveConfig(ws.projectId, { 'workflows/daily.md': '# Daily, changed\n' });
    // The run chose the workspace, and reads its versions after the switch put its own there.
    const real = volume.findConfigVolume;
    const slow = spyOn(volume, 'findConfigVolume').mockImplementationOnce(async (projectId) => {
      slow.mockRestore();
      await stoppedBeforeTheFlag(ws, FOLDER, { 'workflows/daily.md': '# Daily, changed\n' });
      return real(projectId);
    });
    await exportNow(ws);
    expect(branchFiles(ws.repo)).toEqual({ ...before, 'workflows/daily.md': '# Daily, changed\n' });
    await leaseRanOut(ws);
    await runOneTreeSwitchTick();
    await exportNow(ws);
    expect(branchFiles(ws.repo)).toEqual({ ...before, 'workflows/daily.md': '# Daily, changed\n' });
  });
});
