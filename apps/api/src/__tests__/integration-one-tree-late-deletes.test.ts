/**
 * Integration test (real Postgres, a real local git repository, Platinum
 * faked at `fetch`): a file deleted in `/Project` while
 * the switch to one tree runs (projects/one-tree/settle.ts).
 */
import { describe, expect, spyOn, test } from 'bun:test';
import * as rows from '../projects/one-tree/audiences';
import * as settle from '../projects/one-tree/settle';
import { putFakeFile, removeFakeFile } from './helpers/config-import';
import { FOLDER } from './helpers/one-tree-interrupted';
import { CONFIG, driveFiles, folderWorkspace, installOneTreeSuite, type OneTreeWorkspace, switchOn } from './helpers/one-tree-switch';
import { configFiles, saveConfig } from './helpers/repo-sync';

installOneTreeSuite('integration-one-tree-late-deletes');

describe('a file deleted in /Project after the switch read it', () => {
  const deletesLate = (ws: OneTreeWorkspace, also: () => Promise<unknown> = async () => undefined) => {
    const write = spyOn(rows, 'writeAccess').mockImplementation(async () => {
      write.mockRestore();
      for (const path of Object.keys(FOLDER)) removeFakeFile(ws.volumeName, `/Project/${path}`);
      await also();
    });
  };

  test('goes at its new place too, on the volume and in /Memory', async () => {
    const ws = await folderWorkspace(FOLDER);
    deletesLate(ws);
    await switchOn(ws);
    expect(await configFiles(ws.projectId)).toEqual(CONFIG);
    expect(driveFiles(ws, '/Memory')).toEqual({});
  });

  test('stays where the new place changed it, or held it before the switch', async () => {
    const ws = await folderWorkspace({ ...FOLDER, 'workflows/daily.md': CONFIG['workflows/daily.md']! });
    deletesLate(ws, async () => {
      removeFakeFile(ws.volumeName, '/Project/workflows/daily.md');
      putFakeFile(ws.volumeName, '/Memory/notes.md', Buffer.from('# Edited in the new place\n'));
    });
    const landed = spyOn(settle, 'settleLateEdits');
    const real = settle.settleLateEdits;
    landed.mockImplementationOnce(async (...args) => {
      await saveConfig(ws.projectId, { 'README.md': '# Edited in the new place\n' });
      landed.mockRestore();
      return real(...args);
    });
    await switchOn(ws);
    expect(await configFiles(ws.projectId)).toEqual({ ...CONFIG, 'README.md': '# Edited in the new place\n' });
    expect(driveFiles(ws, '/Memory')).toEqual({ '/Memory/notes.md': '# Edited in the new place\n' });
  });
});
