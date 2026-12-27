/**
 * Integration test (real Postgres, a real local git repository, Platinum
 * faked at `fetch`): the database stored a switch to one tree, and the
 * process never heard so (projects/one-tree/). The switch counts: it is
 * finished, never taken back.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { oneTreeSwitches } from '@kortix/db';
import { toggleEffectsSettled } from '../feature-flags/toggle-effects';
import { makeConfigExportDue, runConfigGitExportTick } from '../projects/config-git-export/export';
import { switchToOneTree } from '../projects/one-tree/move';
import { runOneTreeSwitchTick } from '../projects/one-tree/recover';
import { undoSwitch } from '../projects/one-tree/undo';
import * as intent from '../projects/one-tree/intent';
import * as settle from '../projects/one-tree/settle';
import * as database from '../shared/db';
import { putFakeFile, refusalOf } from './helpers/config-import';
import { FOLDER, leaseRanOut, MOVED, switchRow } from './helpers/one-tree-interrupted';
import { CONFIG, driveFiles, flagsOf, folderWorkspace, installOneTreeSuite, type OneTreeWorkspace, switchOn } from './helpers/one-tree-switch';
import { branchFiles, configFiles } from './helpers/repo-sync';

installOneTreeSuite('integration-one-tree-commit-reply');

const REPO = { 'README.md': FOLDER['README.md']! };

/** The next transaction commits, and its caller gets an error. */
function loseCommitReply(): void {
  const real = database.withDbTransaction;
  const spy = spyOn(database, 'withDbTransaction').mockImplementation(async (action) => {
    spy.mockRestore();
    await real(action);
    throw new Error('the connection closed before the reply');
  });
}

async function expectSwitched(ws: OneTreeWorkspace): Promise<void> {
  expect((await flagsOf(ws.projectId)).config_one_tree).toBe(true);
  expect(await configFiles(ws.projectId)).toEqual({ ...CONFIG, ...MOVED });
  expect(driveFiles(ws, '/Memory')).toEqual({ '/Memory/notes.md': '# Notes\n', '/Memory/deals/open.md': '# Open\n' });
  expect(await switchRow(ws)).toBeNull();
  await makeConfigExportDue(ws.projectId);
  await runConfigGitExportTick();
  expect(branchFiles(ws.repo)['README.md']).toBe(FOLDER['README.md']!);
}

describe('a switch the database stored', () => {
  test('its commit reply is lost: the switch answers as done, and the repository keeps its files', async () => {
    const ws = await folderWorkspace(FOLDER, { repo: REPO });
    loseCommitReply();
    expect(await switchOn(ws)).toMatchObject({ projectId: ws.projectId });
    await expectSwitched(ws);
  });

  test('something that waited for the commit throws: the same', async () => {
    const ws = await folderWorkspace(FOLDER, { repo: REPO });
    const done = await switchToOneTree(ws.projectId, async () => {
      await database.db.execute(`update kortix.projects set metadata = jsonb_set(metadata, '{experimental,config_one_tree}', 'true') where project_id = '${ws.projectId}'`);
      database.afterDbCommit(() => {
        throw new Error('a callback failed');
      });
      return 'stored';
    });
    expect(done.written).toBe('stored');
    await done.finish();
    await expectSwitched(ws);
  });

  test('the database stays away after it: the job finishes the switch, late edits included', async () => {
    const ws = await folderWorkspace(FOLDER, { repo: REPO });
    const away = (['undoingSwitch', 'releaseSwitch'] as const).map((asks) => spyOn(intent, asks).mockRejectedValue(new Error('the database is away')));
    loseCommitReply();
    expect(await refusalOf(switchOn(ws))).toMatchObject({ message: 'the connection closed before the reply' });
    for (const spy of away) spy.mockRestore();
    expect(await switchRow(ws)).toMatchObject({ phase: 'settling' });
    putFakeFile(ws.volumeName, '/Project/docs/late.md', Buffer.from('# Late\n'));
    await leaseRanOut(ws);
    await runOneTreeSwitchTick();
    await toggleEffectsSettled();
    expect(await configFiles(ws.projectId)).toEqual({ ...CONFIG, ...MOVED, 'docs/late.md': '# Late\n' });
    expect(await switchRow(ws)).toBeNull();
  });

  test('nobody can take it back: an undo that comes late changes nothing', async () => {
    const ws = await folderWorkspace(FOLDER);
    const died = spyOn(settle, 'settleLateEdits').mockRejectedValue(new Error('the process stopped'));
    await switchOn(ws);
    died.mockRestore();
    const [row] = await database.db.select().from(oneTreeSwitches).where(eq(oneTreeSwitches.projectId, ws.projectId));
    await undoSwitch({ projectId: ws.projectId, leaseId: row!.leaseId, phase: 'switching', base: row!.baseVersionId, files: row!.files, attempts: 0 });
    expect(await configFiles(ws.projectId)).toEqual({ ...CONFIG, ...MOVED });
    expect(await switchRow(ws)).toMatchObject({ phase: 'settling' });
    // An operator who asks again finds it on, and finished.
    await leaseRanOut(ws);
    expect(await refusalOf(switchToOneTree(ws.projectId, async () => null))).toMatchObject({ code: 'one_tree_already_on' });
    expect(await switchRow(ws)).toBeNull();
    expect(await configFiles(ws.projectId)).toEqual({ ...CONFIG, ...MOVED });
  });
});
