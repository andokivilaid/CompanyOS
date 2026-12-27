/**
 * Integration test (real Postgres, a real local git repository, Platinum
 * faked at `fetch`): a switch to one tree whose process
 * stopped before the flag (projects/one-tree/). The row in `one_tree_switches`
 * says so, and the job `one-tree-switch` or the next switch undoes it.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { runOneTreeSwitchTick } from '../projects/one-tree/recover';
import { withDrivePathLease } from '../drives/path-leases';
import * as undo from '../projects/one-tree/undo';
import { putFakeFile, refusalOf } from './helpers/config-import';
import { expectUndone, FOLDER, leaseRanOut, MOVED, stopsAtWrite, stoppedBeforeTheFlag, switchRow } from './helpers/one-tree-interrupted';
import { CONFIG, driveFiles, folderWorkspace, installOneTreeSuite, switchOn } from './helpers/one-tree-switch';
import { configFiles, saveConfig } from './helpers/repo-sync';

installOneTreeSuite('integration-one-tree-stopped');

describe('a switch whose process stopped before the flag', () => {
  test.each([
    ['nobody saved since', {}],
    ['somebody saved since', { 'workflows/daily.md': '# Daily, changed\n' }],
  ])('%s: the job takes its files back', async (_, saved) => {
    const ws = await folderWorkspace(FOLDER);
    await stoppedBeforeTheFlag(ws);
    if (Object.keys(saved).length) await saveConfig(ws.projectId, saved);
    // Its lease is live: it could still be running.
    await runOneTreeSwitchTick();
    expect((await configFiles(ws.projectId))['README.md']).toBe(FOLDER['README.md']);
    await leaseRanOut(ws);
    await runOneTreeSwitchTick();
    await expectUndone(ws, { ...CONFIG, ...saved });
  });

  test('a new switch before the job runs takes them back first; while the lease is live it is refused', async () => {
    const ws = await folderWorkspace(FOLDER);
    await stoppedBeforeTheFlag(ws);
    await saveConfig(ws.projectId, { 'workflows/daily.md': '# Daily, changed\n' });
    expect(await refusalOf(switchOn(ws))).toMatchObject({ code: 'one_tree_running', status: 409 });
    await leaseRanOut(ws);
    await switchOn(ws);
    expect(await configFiles(ws.projectId)).toEqual({ ...CONFIG, ...MOVED, 'workflows/daily.md': '# Daily, changed\n' });
    expect(driveFiles(ws, '/Memory')).toEqual({ '/Memory/notes.md': '# Notes\n', '/Memory/deals/open.md': '# Open\n' });
    expect(await switchRow(ws)).toBeNull();
  });

  test('it stopped during the memory copy: a new switch starts over', async () => {
    const ws = await folderWorkspace(FOLDER);
    expect(await stopsAtWrite(1, 'after', () => switchOn(ws))).toBe(true);
    await leaseRanOut(ws);
    await switchOn(ws);
    expect(driveFiles(ws, '/Memory')).toEqual({ '/Memory/notes.md': '# Notes\n', '/Memory/deals/open.md': '# Open\n' });
  });

  test('a file of /Memory that somebody changed is not removed', async () => {
    const ws = await folderWorkspace(FOLDER);
    await stoppedBeforeTheFlag(ws);
    putFakeFile(ws.volumeName, '/Memory/notes.md', Buffer.from('# Edited here\n'));
    await leaseRanOut(ws);
    await runOneTreeSwitchTick();
    expect(driveFiles(ws, '/Memory')).toEqual({ '/Memory/notes.md': '# Edited here\n' });
    expect(await configFiles(ws.projectId)).toEqual(CONFIG);
  });

  test('somebody holds a file of /Memory: the clean-up waits for them, and leaves nothing behind', async () => {
    const ws = await folderWorkspace(FOLDER);
    await stoppedBeforeTheFlag(ws);
    await leaseRanOut(ws);
    await withDrivePathLease(ws.driveId, ['/Memory/notes.md'], () => runOneTreeSwitchTick());
    expect(await switchRow(ws)).toMatchObject({ phase: 'undoing', attempts: 2 });
    await leaseRanOut(ws);
    await runOneTreeSwitchTick();
    await expectUndone(ws);
  });

  test('a clean-up that fails waits, and is tried again', async () => {
    const ws = await folderWorkspace(FOLDER);
    await stoppedBeforeTheFlag(ws);
    await leaseRanOut(ws);
    const down = spyOn(undo, 'undoSwitch').mockRejectedValueOnce(new Error('storage is down'));
    await runOneTreeSwitchTick();
    expect(await switchRow(ws)).toMatchObject({ phase: 'switching', attempts: 2 });
    await runOneTreeSwitchTick();
    expect(down).toHaveBeenCalledTimes(1);
    down.mockRestore();
    await leaseRanOut(ws);
    await runOneTreeSwitchTick();
    await expectUndone(ws);
  });
});
