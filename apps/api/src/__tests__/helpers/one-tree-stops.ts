/**
 * A switch to one tree whose process stops at each of its writes to storage,
 * one after another (projects/one-tree/intent.ts), and the process that goes
 * on from it. `side`: whether that write still landed. One suite per step and
 * side runs its sweep.
 */
import { expect, spyOn, test } from 'bun:test';
import { toggleEffectsSettled } from '../../feature-flags/toggle-effects';
import { makeConfigExportDue, runConfigGitExportTick } from '../../projects/config-git-export/export';
import { runOneTreeSwitchTick } from '../../projects/one-tree/recover';
import * as settle from '../../projects/one-tree/settle';
import { platinum, putFakeFile, removeFakeFile } from './config-import';
import { expectUndone, FOLDER, leaseRanOut, MOVED, stoppedBeforeTheFlag, stopsAtWrite, switchRow } from './one-tree-interrupted';
import { CONFIG, driveFiles, flagsOf, folderWorkspace, type OneTreeWorkspace, switchOn } from './one-tree-switch';
import { branchFiles, configFiles } from './repo-sync';

const REPO = { 'README.md': FOLDER['README.md']! };
const MEMORY = { '/Memory/deals/open.md': '# Open\n', '/Memory/notes.md': '# Notes\n' };

async function exportNow(ws: OneTreeWorkspace): Promise<void> {
  await makeConfigExportDue(ws.projectId);
  await runConfigGitExportTick();
}

async function start(): Promise<{ ws: OneTreeWorkspace; before: Record<string, string> }> {
  platinum.anonymous = true;
  const ws = await folderWorkspace(FOLDER, { repo: REPO });
  await exportNow(ws);
  return { ws, before: branchFiles(ws.repo) };
}

/** The job, once the lease of the stopped process ran out. */
async function goOn(ws: OneTreeWorkspace): Promise<void> {
  await leaseRanOut(ws);
  await runOneTreeSwitchTick();
  await toggleEffectsSettled();
}

/** Stop at write 0, 1, … until the work ends before the next one; answers how many times it stopped. */
async function sweep(at: (nth: number) => Promise<boolean>): Promise<number> {
  for (let nth = 0; ; nth++) if (!(await at(nth))) return nth;
}

export type Side = 'before' | 'after';

export const sweepSwitch = (side: Side) =>
  test(`a switch that stops ${side} each write: everything is as it was, the repository too, and the next switch works`, async () => {
    const stops = await sweep(async (nth) => {
      const { ws, before } = await start();
      if (!(await stopsAtWrite(nth, side, () => switchOn(ws)))) return false;
      expect((await flagsOf(ws.projectId)).config_one_tree).toBeUndefined();
      expect(await switchRow(ws)).toMatchObject({ phase: 'switching' });
      await exportNow(ws);
      expect(branchFiles(ws.repo)).toEqual(before);
      await goOn(ws);
      await expectUndone(ws);
      await exportNow(ws);
      expect(branchFiles(ws.repo)).toEqual(before);
      await switchOn(ws);
      expect(await configFiles(ws.projectId)).toEqual({ ...CONFIG, ...MOVED });
      expect(driveFiles(ws, '/Memory')).toEqual(MEMORY);
      expect(await switchRow(ws)).toBeNull();
      await exportNow(ws);
      expect(branchFiles(ws.repo)).toEqual({ ...before, ...MOVED });
      return true;
    });
    // Three files of /Memory, one upload, its commit.
    expect(stops).toBeGreaterThanOrEqual(5);
  }, 120_000);

export const sweepUndo = (side: Side) =>
  test(`an undo that stops ${side} each write: the next run ends it, and the repository keeps its files`, async () => {
    const stops = await sweep(async (nth) => {
      const { ws, before } = await start();
      await stoppedBeforeTheFlag(ws);
      await leaseRanOut(ws);
      const stopped = await stopsAtWrite(nth, side, runOneTreeSwitchTick);
      if (!stopped) return false;
      expect(await switchRow(ws)).toMatchObject({ phase: 'undoing' });
      await exportNow(ws);
      expect(branchFiles(ws.repo)).toEqual(before);
      await goOn(ws);
      await expectUndone(ws);
      await exportNow(ws);
      expect(branchFiles(ws.repo)).toEqual(before);
      return true;
    });
    // The version that removes the files, and each file of /Memory.
    expect(stops).toBeGreaterThanOrEqual(5);
  }, 120_000);

export const sweepSettle = (side: Side) =>
  test(`a settle that stops ${side} each write: a second edit of the same files still comes over`, async () => {
    const stops = await sweep(async (nth) => {
      const { ws } = await start();
      const died = spyOn(settle, 'settleLateEdits').mockRejectedValue(new Error('the process stopped'));
      await switchOn(ws);
      died.mockRestore();
      const edit = (path: string, text: string) => putFakeFile(ws.volumeName, `/Project/${path}`, Buffer.from(text));
      edit('README.md', '# Late\n');
      edit('docs/late.md', '# New\n');
      edit('Memory/notes.md', '# Late note\n');
      for (const path of ['scripts/sync.py', 'Memory/deals/open.md']) removeFakeFile(ws.volumeName, `/Project/${path}`);
      await leaseRanOut(ws);
      if (!(await stopsAtWrite(nth, side, runOneTreeSwitchTick))) return false;
      expect(await switchRow(ws)).toMatchObject({ phase: 'settling' });
      edit('README.md', '# Later\n');
      edit('Memory/notes.md', '# Later note\n');
      removeFakeFile(ws.volumeName, '/Project/docs/late.md');
      await goOn(ws);
      expect(await configFiles(ws.projectId)).toEqual({ ...CONFIG, 'README.md': '# Later\n' });
      expect(driveFiles(ws, '/Memory')).toEqual({ '/Memory/notes.md': '# Later note\n' });
      expect((await flagsOf(ws.projectId)).config_one_tree).toBe(true);
      expect(await switchRow(ws)).toBeNull();
      await exportNow(ws);
      expect(branchFiles(ws.repo)['README.md']).toBe('# Later\n');
      expect(branchFiles(ws.repo)['scripts/sync.py']).toBeUndefined();
      return true;
    });
    expect(stops).toBeGreaterThanOrEqual(5);
  }, 120_000);
