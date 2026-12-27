/**
 * Integration test (real Postgres, a real local git repository, Platinum
 * faked at `fetch`): a switch to one tree that fails after its version
 * landed, or whose process stopped after the flag (projects/one-tree/). What
 * it put on the config volume and in `/Memory` goes again, and nobody else's
 * save does; after the flag, the job finishes it.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { toggleEffectsSettled } from '../feature-flags/toggle-effects';
import { switchToOneTree } from '../projects/one-tree/move';
import { runOneTreeSwitchTick } from '../projects/one-tree/recover';
import * as settle from '../projects/one-tree/settle';
import { platinum, putFakeFile, refusalOf, removeFakeFile } from './helpers/config-import';
import { expectUndone, failing, FOLDER, leaseRanOut, MOVED, switchRow } from './helpers/one-tree-interrupted';
import { CONFIG, driveFiles, flagsOf, folderWorkspace, installOneTreeSuite, switchOn } from './helpers/one-tree-switch';
import { configFiles, saveConfig } from './helpers/repo-sync';

installOneTreeSuite('integration-one-tree-interrupted');

const switchAnswers = (what: 'landed' | 'not_landed') => (plan: { files: Array<{ path: string }> }) => (plan.files.some((file) => file.path.endsWith('README.md')) ? what : null);

describe('a switch that fails after its version landed', () => {
  test('takes back its own files only: a save made meanwhile stays, also one on a file it moved', async () => {
    const ws = await folderWorkspace(FOLDER);
    await refusalOf(switchToOneTree(ws.projectId, failing(() => saveConfig(ws.projectId, { 'workflows/daily.md': '# Daily, changed\n', 'README.md': '# Edited by a person\n' }))));
    await expectUndone(ws, { ...CONFIG, 'workflows/daily.md': '# Daily, changed\n', 'README.md': '# Edited by a person\n' });
  });

  test('storage never says whether the version landed: it did, and it goes', async () => {
    const ws = await folderWorkspace(FOLDER);
    platinum.loseCommitAnswer = switchAnswers('landed');
    expect(await refusalOf(switchOn(ws))).toMatchObject({ code: 'config_save_unknown' });
    platinum.loseCommitAnswer = null;
    await expectUndone(ws);
    await switchOn(ws);
    expect(await configFiles(ws.projectId)).toEqual({ ...CONFIG, ...MOVED });
  });

  test('storage never says whether the version landed, and it is not there: the job looks once more', async () => {
    const ws = await folderWorkspace(FOLDER);
    platinum.loseCommitAnswer = switchAnswers('not_landed');
    expect(await refusalOf(switchOn(ws))).toMatchObject({ code: 'config_save_unknown' });
    platinum.loseCommitAnswer = null;
    expect(await configFiles(ws.projectId)).toEqual(CONFIG);
    expect(await switchRow(ws)).toMatchObject({ phase: 'undoing' });
    await leaseRanOut(ws);
    await runOneTreeSwitchTick();
    await expectUndone(ws);
  });
});

describe('a switch whose process stopped after the flag', () => {
  test('the job brings the late edits over', async () => {
    const ws = await folderWorkspace(FOLDER);
    // The process stops before it reads `/Project` again: neither pass of its own runs.
    const died = spyOn(settle, 'settleLateEdits').mockImplementation(() => Promise.reject(new Error('the process stopped')));
    await switchOn(ws);
    died.mockRestore();
    putFakeFile(ws.volumeName, '/Project/README.md', Buffer.from('# Late\n'));
    putFakeFile(ws.volumeName, '/Project/docs/late.md', Buffer.from('# New and late\n'));
    putFakeFile(ws.volumeName, '/Project/Memory/notes.md', Buffer.from('# Late notes\n'));
    removeFakeFile(ws.volumeName, '/Project/Memory/deals/open.md');
    expect(await switchRow(ws)).toMatchObject({ phase: 'settling' });
    await leaseRanOut(ws);
    await runOneTreeSwitchTick();
    await toggleEffectsSettled();
    expect(await configFiles(ws.projectId)).toEqual({ ...CONFIG, ...MOVED, 'README.md': '# Late\n', 'docs/late.md': '# New and late\n' });
    expect(driveFiles(ws, '/Memory')).toEqual({ '/Memory/notes.md': '# Late notes\n' });
    expect((await flagsOf(ws.projectId)).config_one_tree).toBe(true);
    expect(await switchRow(ws)).toBeNull();
  });
});
