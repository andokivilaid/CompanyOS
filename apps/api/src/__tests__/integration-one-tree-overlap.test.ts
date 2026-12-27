/**
 * Integration test (real Postgres, a real local git repository, Platinum
 * faked at `fetch`): somebody else works on the workspace while a switch to
 * one tree runs (projects/one-tree/): another switch, the job that thinks the
 * first one stopped, a person in `/Memory`, GitHub sync, a flag write.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { oneTreeSwitches } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { writeProjectFeatureFlag } from '../feature-flags/write';
import * as volume from '../projects/config-volume';
import { loadProjectRow } from '../projects/lib/project-access';
import * as intent from '../projects/one-tree/intent';
import { switchToOneTree } from '../projects/one-tree/move';
import * as off from '../projects/one-tree/off';
import { runOneTreeSwitchTick } from '../projects/one-tree/recover';
import { undoSwitch } from '../projects/one-tree/undo';
import { claimSyncLink } from '../projects/repo-sync/store';
import { db } from '../shared/db';
import { putFakeFile, refusalOf } from './helpers/config-import';
import { expectUndone, failing, FOLDER, leaseRanOut, MOVED, stoppedBeforeTheFlag, switchRow } from './helpers/one-tree-interrupted';
import { CONFIG, driveFiles, flagsOf, folderWorkspace, installOneTreeSuite, type OneTreeWorkspace, switchOn } from './helpers/one-tree-switch';
import { configFiles, linkOf, settle, turnOn } from './helpers/repo-sync';

installOneTreeSuite('integration-one-tree-overlap');

const MEMORY = { '/Memory/deals/open.md': '# Open\n', '/Memory/notes.md': '# Notes\n' };
const put = (ws: OneTreeWorkspace, path: string, text: string) => putFakeFile(ws.volumeName, path, Buffer.from(text));

/** `meanwhile` runs once, after the next switch made its plan and before it is on record. */
function betweenPlanAndRecord(meanwhile: () => Promise<unknown>): void {
  const real = intent.beginSwitch;
  const spy = spyOn(intent, 'beginSwitch').mockImplementation(async (...args) => {
    spy.mockRestore();
    await meanwhile();
    return real(...args);
  });
}

/** `meanwhile` runs once, after the next switch copied memory and before its version lands. */
function beforeTheVersion(meanwhile: () => Promise<unknown>): void {
  const real = volume.stageConfigVersionBytes;
  const spy = spyOn(volume, 'stageConfigVersionBytes').mockImplementation(async (...args) => {
    spy.mockRestore();
    await meanwhile();
    return real(...args);
  });
}

async function expectSwitched(ws: OneTreeWorkspace): Promise<void> {
  expect((await flagsOf(ws.projectId)).config_one_tree).toBe(true);
  expect(await configFiles(ws.projectId)).toEqual({ ...CONFIG, ...MOVED });
  expect(driveFiles(ws, '/Memory')).toEqual(MEMORY);
  expect(await switchRow(ws)).toBeNull();
}

describe('another switch', () => {
  test('ends while this one made its plan: this one is refused, and takes nothing of the other back', async () => {
    const ws = await folderWorkspace(FOLDER);
    betweenPlanAndRecord(() => switchOn(ws));
    expect(await refusalOf(switchToOneTree(ws.projectId, failing()))).toMatchObject({ code: 'one_tree_already_on', status: 409 });
    await expectSwitched(ws);
  });

  test('takes this one over, because its lease ran out: this one stops and changes nothing more', async () => {
    const ws = await folderWorkspace(FOLDER);
    beforeTheVersion(async () => {
      await leaseRanOut(ws);
      await runOneTreeSwitchTick();
    });
    expect(await refusalOf(switchToOneTree(ws.projectId, failing()))).not.toBeNull();
    await expectUndone(ws);
    await switchOn(ws);
    await expectSwitched(ws);
  });

  test('takes this one over and ends first: the files are the other one’s, and stay', async () => {
    const ws = await folderWorkspace(FOLDER);
    beforeTheVersion(async () => {
      await leaseRanOut(ws);
      await switchOn(ws);
    });
    expect(await refusalOf(switchToOneTree(ws.projectId, failing()))).not.toBeNull();
    await expectSwitched(ws);
  });

  test('an undo that starts while the flag is being stored waits, and then changes nothing', async () => {
    const ws = await folderWorkspace(FOLDER);
    const inside = Promise.withResolvers<void>();
    const goOn = Promise.withResolvers<void>();
    const switching = switchToOneTree(ws.projectId, async () => {
      inside.resolve();
      await goOn.promise;
      await db.execute(`update kortix.projects set metadata = jsonb_set(metadata, '{experimental,config_one_tree}', 'true') where project_id = '${ws.projectId}'`);
    });
    await inside.promise;
    const [row] = await db.select().from(oneTreeSwitches).where(eq(oneTreeSwitches.projectId, ws.projectId));
    const undo = undoSwitch({ projectId: ws.projectId, leaseId: row!.leaseId, phase: 'switching', base: row!.baseVersionId, files: row!.files, attempts: 0 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    goOn.resolve();
    const [done, undone] = await Promise.all([switching, undo]);
    expect(undone).toBe(false);
    await done.finish();
    await expectSwitched(ws);
  });
});

describe('a person in /Memory', () => {
  test('makes it while the switch made its plan: the switch is refused, and their file stays', async () => {
    const ws = await folderWorkspace(FOLDER);
    betweenPlanAndRecord(async () => put(ws, '/Memory/mine.md', '# Mine\n'));
    expect(await refusalOf(switchOn(ws))).toMatchObject({ code: 'files_reserved_name_taken' });
    expect(driveFiles(ws, '/Memory')).toEqual({ '/Memory/mine.md': '# Mine\n' });
    expect(await switchRow(ws)).toBeNull();
  });

  test('edits a copy and adds a file before the switch fails: both stay, only the switch’s own copies go', async () => {
    const ws = await folderWorkspace(FOLDER);
    await refusalOf(switchToOneTree(ws.projectId, failing(async () => {
      put(ws, '/Memory/notes.md', '# Edited here\n');
      put(ws, '/Memory/deals/mine.md', '# Mine\n');
    })));
    expect(driveFiles(ws, '/Memory')).toEqual({ '/Memory/deals/mine.md': '# Mine\n', '/Memory/notes.md': '# Edited here\n' });
    expect(await configFiles(ws.projectId)).toEqual(CONFIG);
    expect(await switchRow(ws)).toBeNull();
  });
});

describe('GitHub sync', () => {
  test('is turned on while the switch runs: the switch starts again and holds the sync', async () => {
    const ws = await folderWorkspace(FOLDER, { repo: { 'README.md': FOLDER['README.md']! } });
    beforeTheVersion(() => turnOn(ws.projectId));
    await switchOn(ws);
    await expectSwitched(ws);
    expect(await linkOf(ws.projectId)).toMatchObject({ enabled: true, pending: true, leaseId: null });
  });

  test('a pass that read the workspace before the switch does not start during it, nor after it', async () => {
    const files = { 'README.md': FOLDER['README.md']!, 'scripts/sync.py': FOLDER['scripts/sync.py']! };
    const ws = await folderWorkspace({}, { repo: { ...files, 'memory/notes.md': '# Notes\n' }, sync: true });
    await settle();
    const before = (await loadProjectRow(ws.projectId))!;
    const { linkId } = await linkOf(ws.projectId);
    await stoppedBeforeTheFlag(ws, files);
    expect(await claimSyncLink(linkId, before)).toBeNull();
    await leaseRanOut(ws);
    await switchOn(ws);
    expect(await claimSyncLink(linkId, before)).toBeNull();
    expect(await claimSyncLink(linkId, (await loadProjectRow(ws.projectId))!)).not.toBeNull();
  });
});

test('a flag write that was checked before the switch stored its flag does not turn one tree off', async () => {
  const ws = await folderWorkspace(FOLDER);
  await switchOn(ws);
  for (const flag of ['config_one_tree', 'path_access'] as const) {
    // The first check saw the workspace as it was before the switch.
    const check = spyOn(off, 'refuseOneTreeOff').mockImplementationOnce(() => undefined);
    expect(await refusalOf(writeProjectFeatureFlag(ws.projectId, flag, false, { operatorChecked: true }))).toMatchObject({ code: 'one_tree_off_refused' });
    expect(check).toHaveBeenCalledTimes(2);
    check.mockRestore();
  }
  await expectSwitched(ws);
});
