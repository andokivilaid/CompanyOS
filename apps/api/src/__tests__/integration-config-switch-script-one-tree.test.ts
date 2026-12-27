/**
 * Integration test (real Postgres, a local git repository, Platinum faked at
 * `fetch`): `config-volume-import.ts --switch --one-tree`. The workspace goes
 * from git to one tree in one run, and nothing starts when either part would
 * refuse: the dry run names what the second part answers before the first
 * one ran.
 */
import { describe, expect, test } from 'bun:test';

const { eq } = await import('drizzle-orm');
const { projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { installOneTreeSuite, CONFIG, driveFiles } = await import('./helpers/one-tree-switch');
const { gitWorkspace, isOn, metadataOf, OTHER } = await import('./helpers/config-switch');
const { batch, dryThenReal, inFiles } = await import('./helpers/config-switch-batch');
const { configFiles, folderFiles } = await import('./helpers/repo-sync');
const { findProjectDrive } = await import('../drives/service');

installOneTreeSuite('integration-config-switch-script-one-tree');

const ALL = { ...CONFIG, ...OTHER };
const ONE_TREE = { oneTree: true };
const codesOf = (record: Record<string, any>) => record.refusals.map((r: { code: string }) => r.code);

describe('--switch --one-tree: the dry run answers what the run does', () => {
  test('from git to one tree: every file at its repository path, memory in /Memory', async () => {
    const ws = await gitWorkspace(ALL);
    const done = await dryThenReal(ws, ONE_TREE);
    expect(done).toMatchObject({ state: 'switched', step: 'switch_one_tree', one_tree: { config: { files: 4 }, memory: { files: 1 }, left_out: [] } });
    expect(await isOn(ws.projectId, 'config_one_tree')).toBe(true);
    const tree = await configFiles(ws.projectId);
    for (const [path, text] of Object.entries(OTHER)) if (!path.startsWith('memory/')) expect([path, tree[path]]).toEqual([path, text]);
    const drive = await findProjectDrive(ws.projectId);
    expect(driveFiles({ volumeName: drive!.platinumVolumeName }, '/Memory')).toMatchObject({ '/Memory/notes.md': '# Notes\n' });
    expect((await batch([ws.projectId], ONE_TREE)).records[0]).toMatchObject({ state: 'already_switched' });
  });

  test('a folder named like /Memory stops it before anything is written', async () => {
    const ws = await gitWorkspace(ALL);
    await inFiles(ws, { '/memory/mine.md': 'mine\n' });
    expect(codesOf(await dryThenReal(ws, ONE_TREE))).toEqual(['files_reserved_name_taken']);
    expect(await isOn(ws.projectId)).toBe(false);
    expect(await folderFiles(ws.projectId)).toEqual({});
  });

  test('a file over the limit of one config file: refused, and accepted on request', async () => {
    const ws = await gitWorkspace({ ...ALL, 'data/big.bin': 'x'.repeat(5 * 1024 * 1024 + 1) });
    expect((await dryThenReal(ws, ONE_TREE)).refusals).toMatchObject([{ code: 'one_tree_files_left_out', count: 1 }]);
    expect(await dryThenReal(ws, { ...ONE_TREE, acceptLeftOut: true })).toMatchObject({ state: 'switched', one_tree: { left_out: [{ reason: 'too_large' }] } });
  }, 60_000);

  test('path_access stored off: config_volume alone would switch, one tree cannot', async () => {
    const ws = await gitWorkspace(ALL);
    const metadata = await metadataOf(ws.projectId);
    await db.update(projects).set({ metadata: { ...metadata, experimental: { ...(metadata.experimental as object), path_access: false } } }).where(eq(projects.projectId, ws.projectId));
    expect(codesOf(await dryThenReal(ws, ONE_TREE))).toEqual(['one_tree_not_ready']);
    expect((await dryThenReal(ws)).state).toBe('switched');
    expect(await isOn(ws.projectId, 'path_access')).toBe(false);
  });

  test('a workspace switched before gets the second part alone', async () => {
    const ws = await gitWorkspace(ALL);
    expect((await batch([ws.projectId])).records[0]!.state).toBe('switched');
    expect(await dryThenReal(ws, ONE_TREE)).toMatchObject({ state: 'switched', one_tree: { config: { files: 4 } } });
    expect(await isOn(ws.projectId, 'config_one_tree')).toBe(true);
  });
});
