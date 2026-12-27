/**
 * Integration test (real Postgres, a real local git repository, Platinum
 * faked at `fetch`): turning `config_one_tree` on moves the workspace (One
 * Tree Plan P5, projects/one-tree/move.ts). The files of `/Project` are on
 * the config volume at their repository paths, memory is `/Memory`, and
 * `/Project` stays in storage as it was. A refusal, and a failure at any
 * step, leaves the flag off and everything as it was. The flag never goes
 * off again.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { projects } from '@kortix/db';
import { listFolderGrants, findProjectDrive, setFolderGrant } from '../drives/service';
import { writeProjectFeatureFlag } from '../feature-flags/write';
import { listConfigRows } from '../iam/path-access';
import * as configVolume from '../projects/config-volume';
import { listVersionsOfPath } from '../projects/config-volume/paths';
import { dryRunOneTree } from '../projects/one-tree/move';
import * as rows from '../projects/one-tree/audiences';
import { db } from '../shared/db';
import { platinum, putFakeFile, refusalOf } from './helpers/config-import';
import { CONFIG, driveFiles, flagsOf, folderWorkspace, installOneTreeSuite, type OneTreeWorkspace, switchOn } from './helpers/one-tree-switch';
import { configFiles, saveConfig } from './helpers/repo-sync';

installOneTreeSuite('integration-one-tree-switch');

const FOLDER: Record<string, string> = {
  'Apps/site/index.html': '<h1>Site</h1>\n',
  'apps/README.md': '# Apps\n',
  'scripts/sync.py': 'print("sync")\n',
  'README.md': '# Synthetic\n',
  'Memory/notes.md': '# Notes\n',
  'Memory/deals/open.md': '# Open\n',
};
const MOVED = { 'apps/site/index.html': FOLDER['Apps/site/index.html'], 'apps/README.md': FOLDER['apps/README.md'], 'scripts/sync.py': FOLDER['scripts/sync.py'], 'README.md': FOLDER['README.md'] };

/** Everything a refusal must leave alone. */
async function stateOf(ws: OneTreeWorkspace) {
  const { grants, general, listed } = await listConfigRows(ws.projectId);
  const [row] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, ws.projectId));
  return {
    config: await configFiles(ws.projectId),
    project: driveFiles(ws, '/Project'),
    memory: driveFiles(ws, '/Memory'),
    metadata: row!.metadata,
    access: [...grants, ...general, ...listed].map((r) => `${JSON.stringify([r.path, r.level])}`).sort(),
    folder: (await listFolderGrants((await findProjectDrive(ws.projectId))!, { people: true })).map((g) => `${g.path} ${g.level}`).sort(),
  };
}

async function refusesAndChangesNothing(ws: OneTreeWorkspace, expected: Record<string, unknown>, opts?: Parameters<typeof switchOn>[1]) {
  const before = await stateOf(ws);
  expect(await refusalOf(switchOn(ws, opts))).toMatchObject(expected);
  expect(await stateOf(ws)).toEqual(before);
}

describe('the switch', () => {
  test('moves every file to its repository path and memory to /Memory, in one version; /Project stays as it was', async () => {
    const ws = await folderWorkspace(FOLDER);
    const before = await configVolume.findConfigVolume(ws.projectId);
    const project = driveFiles(ws, '/Project');
    await switchOn(ws);
    expect((await flagsOf(ws.projectId)).config_one_tree).toBe(true);
    expect(await configFiles(ws.projectId)).toEqual({ ...CONFIG, ...MOVED } as Record<string, string>);
    expect(driveFiles(ws, '/Memory')).toEqual({ '/Memory/notes.md': '# Notes\n', '/Memory/deals/open.md': '# Open\n' });
    expect(driveFiles(ws, '/Project')).toEqual(project);
    const [version] = await listVersionsOfPath(ws.projectId, 'scripts/sync.py', { limit: 1 });
    expect(version).toMatchObject({ versionId: (await configVolume.findConfigVolume(ws.projectId))!.head!, author: { label: 'Kortix' } });
    expect(version!.versionId).not.toBe(before!.head!);
  });

  test('a workspace with an empty /Project switches too, and gets an empty /Memory', async () => {
    const ws = await folderWorkspace({});
    await switchOn(ws);
    expect((await flagsOf(ws.projectId)).config_one_tree).toBe(true);
    expect(await configFiles(ws.projectId)).toEqual(CONFIG);
    expect(platinum.volumes.get(ws.volumeName)!.commits.at(-1)!.files.has('/Memory/.keep')).toBe(true);
  });

  test('two files of one path with the same bytes are one file', async () => {
    const ws = await folderWorkspace({ 'Apps/site/a.txt': 'same\n', 'apps/site/a.txt': 'same\n', 'workflows/daily.md': CONFIG['workflows/daily.md']! });
    expect(await dryRunOneTree(ws.projectId)).toMatchObject({ status: 'would_move', config: { files: 1 }, same: 2, collisions: [] });
    await switchOn(ws);
    expect(await configFiles(ws.projectId)).toEqual({ ...CONFIG, 'apps/site/a.txt': 'same\n' });
  });
});

describe('a dry run', () => {
  test('counts files and sizes, names every collision and every file that cannot move, and writes nothing', async () => {
    const ws = await folderWorkspace({ ...FOLDER, 'Apps/x/a.txt': 'one\n', 'apps/x/a.txt': 'two\n', 'agents/new.yaml': 'x: 1\n', 'memory/lost.md': 'x\n' });
    const before = await stateOf(ws);
    platinum.requests = [];
    const report = await dryRunOneTree(ws.projectId);
    expect(platinum.writes()).toEqual([]);
    expect(await stateOf(ws)).toEqual(before);
    expect(report).toMatchObject({
      status: 'refused',
      config: { files: 4, bytes: Object.values(MOVED).join('').length },
      memory: { files: 2, bytes: 15 },
      collisions: ['apps/x/a.txt'],
      left_out: [{ path: '/Project/agents/new.yaml', reason: 'config_path' }, { path: '/Project/memory/lost.md', reason: 'memory_path' }],
    });
    expect(report.refusals.map((r) => [r.code, r.count])).toEqual([['one_tree_path_collision', 1], ['one_tree_files_left_out', 2]]);
  });
});

describe('a refusal leaves the flag off and everything as it was', () => {
  test('two different files claim one path', async () => {
    const ws = await folderWorkspace({ ...FOLDER, 'Apps/site/a.txt': 'one\n', 'apps/site/a.txt': 'two\n' });
    await refusesAndChangesNothing(ws, { code: 'one_tree_path_collision', status: 409, detail: { paths: ['apps/site/a.txt'], count: 1 } });
  });

  test('the config volume holds another file at the path', async () => {
    const ws = await folderWorkspace({ 'workflows/daily.md': 'Another daily.\n' });
    await refusesAndChangesNothing(ws, { code: 'one_tree_path_collision', detail: { paths: ['workflows/daily.md'] } });
  });

  test('a file the volume cannot hold; accepted, it stays in the backup only', async () => {
    const ws = await folderWorkspace({ ...FOLDER, 'data/big.bin': 'x'.repeat(5 * 1024 * 1024 + 1) });
    await refusesAndChangesNothing(ws, { code: 'one_tree_files_left_out', detail: { paths: ['/Project/data/big.bin'], reasons: { too_large: 1 } } });
    await switchOn(ws, { acceptLeftOut: true });
    expect(await configFiles(ws.projectId)).toEqual({ ...CONFIG, ...MOVED } as Record<string, string>);
    expect(Object.keys(driveFiles(ws, '/Project'))).toContain('/Project/data/big.bin');
  });

  test('a folder a person made as /Memory, or named like it', async () => {
    for (const name of ['Memory', 'mеmory']) {
      const ws = await folderWorkspace(FOLDER);
      putFakeFile(ws.volumeName, `/${name}/mine.md`, Buffer.from('mine\n'));
      await refusesAndChangesNothing(ws, { code: 'files_reserved_name_taken', status: 409, folders: [`/${name}`] });
      expect((await dryRunOneTree(ws.projectId)).refusals).toMatchObject([{ code: 'files_reserved_name_taken', paths: [`/${name}`] }]);
    }
  });

  test('more files than one request moves: 413 names the script', async () => {
    const ws = await folderWorkspace(FOLDER);
    await refusesAndChangesNothing(ws, { code: 'one_tree_use_script', status: 413, detail: { script: 'apps/api/src/scripts/config-volume-import.ts --one-tree' } }, { limits: { files: 3, bytes: 1_000_000 } });
  });

  test('a repository whose other files were never copied to /Project', async () => {
    const ws = await folderWorkspace({});
    await db.update(projects).set({ metadata: { ...((await db.select({ m: projects.metadata }).from(projects).where(eq(projects.projectId, ws.projectId)))[0]!.m as object), project_folder: null } }).where(eq(projects.projectId, ws.projectId));
    await refusesAndChangesNothing(ws, { code: 'one_tree_project_folder_missing', status: 409 });
  });
});

describe('nothing is lost on the way', () => {
  test('the version is taken back and the copies go when the last step fails; the next run switches', async () => {
    const ws = await folderWorkspace(FOLDER);
    const before = await stateOf(ws);
    const { switchToOneTree } = await import('../projects/one-tree/move');
    expect(await refusalOf(switchToOneTree(ws.projectId, async () => Promise.reject(new Error('the database went away'))))).toMatchObject({ message: 'the database went away' });
    expect(await stateOf(ws)).toEqual(before);
    await switchOn(ws);
    expect(await configFiles(ws.projectId)).toEqual({ ...CONFIG, ...MOVED } as Record<string, string>);
  });

  test('a file edited after it was read is read again before the flag is on', async () => {
    const ws = await folderWorkspace(FOLDER);
    // The first copy to /Memory happens after /Project was read.
    let once = true;
    platinum.onWrite = (method, path) => {
      if (method !== 'PUT' || path !== '/Memory/notes.md' || !once) return;
      once = false;
      putFakeFile(ws.volumeName, '/Project/scripts/sync.py', Buffer.from('print("edited")\n'));
      putFakeFile(ws.volumeName, '/Project/scripts/new.py', Buffer.from('print("new")\n'));
    };
    await switchOn(ws);
    expect(once).toBe(false);
    expect(await configFiles(ws.projectId)).toMatchObject({ 'scripts/sync.py': 'print("edited")\n', 'scripts/new.py': 'print("new")\n' });
  });

  test('an edit that lands with the flag write is brought over; where both places changed, the new one wins and the backup keeps the other', async () => {
    const ws = await folderWorkspace(FOLDER);
    const write = spyOn(rows, 'writeAccess').mockImplementation(async () => {
      putFakeFile(ws.volumeName, '/Project/README.md', Buffer.from('# Late\n'));
      putFakeFile(ws.volumeName, '/Project/docs/late.md', Buffer.from('# New and late\n'));
      putFakeFile(ws.volumeName, '/Project/Memory/notes.md', Buffer.from('# Late notes\n'));
      putFakeFile(ws.volumeName, '/Project/Memory/deals/open.md', Buffer.from('# Late deal\n'));
      putFakeFile(ws.volumeName, '/Memory/deals/open.md', Buffer.from('# Edited in the new place\n'));
      write.mockRestore();
    });
    await switchOn(ws);
    expect(await configFiles(ws.projectId)).toMatchObject({ 'README.md': '# Late\n', 'docs/late.md': '# New and late\n' });
    expect(driveFiles(ws, '/Memory')).toEqual({ '/Memory/notes.md': '# Late notes\n', '/Memory/deals/open.md': '# Edited in the new place\n' });
    expect(driveFiles(ws, '/Project')['/Project/Memory/deals/open.md']).toBe('# Late deal\n');
  });

  test('a config save during the switch is kept', async () => {
    const ws = await folderWorkspace(FOLDER);
    let once = true;
    const saves: Promise<unknown>[] = [];
    platinum.onWrite = (method, path) => {
      if (method !== 'PUT' || path !== '/Memory/notes.md' || !once) return;
      once = false;
      saves.push(saveConfig(ws.projectId, { 'workflows/daily.md': '# Daily, changed\n' }));
    };
    await switchOn(ws);
    await Promise.all(saves);
    expect(await configFiles(ws.projectId)).toEqual({ ...CONFIG, ...MOVED, 'workflows/daily.md': '# Daily, changed\n' } as Record<string, string>);
  });

  test('a config save that lands just before the upload is planned is kept: the switch reads again', async () => {
    const ws = await folderWorkspace(FOLDER);
    const stage = configVolume.stageConfigVersionBytes;
    const staged = spyOn(configVolume, 'stageConfigVersionBytes').mockImplementation(async (...args) => {
      staged.mockRestore();
      await saveConfig(ws.projectId, { 'workflows/daily.md': '# Daily, changed\n' });
      return stage(...args);
    });
    await switchOn(ws);
    expect(await configFiles(ws.projectId)).toEqual({ ...CONFIG, ...MOVED, 'workflows/daily.md': '# Daily, changed\n' } as Record<string, string>);
  });
});

describe('the flag does not go off again', () => {
  test('off, a clear, and a flag it needs are refused, and nothing changes', async () => {
    const ws = await folderWorkspace(FOLDER);
    await switchOn(ws);
    const before = await stateOf(ws);
    for (const [flag, value] of [['config_one_tree', false], ['config_one_tree', null], ['path_access', false], ['config_volume', false]] as const) {
      expect([flag, value, await refusalOf(writeProjectFeatureFlag(ws.projectId, flag, value, { operatorChecked: true }))]).toMatchObject([flag, value, { code: 'one_tree_off_refused', status: 409 }]);
    }
    expect(await stateOf(ws)).toEqual(before);
    // On again changes nothing either.
    await switchOn(ws);
    expect(await stateOf(ws)).toEqual(before);
  });
});

test('shares on memory move with it', async () => {
  const ws = await folderWorkspace(FOLDER);
  const drive = (await findProjectDrive(ws.projectId))!;
  const id = crypto.randomUUID();
  const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
  const agent = await ensureAgentServiceAccount({ accountId: ws.accountId, projectId: ws.projectId, agentName: 'blind' });
  await setFolderGrant({ drive, path: '/Project/Memory/deals', principal: { type: 'agent', id: agent }, level: 'write', grantedBy: null });
  await setFolderGrant({ drive, path: '/Project', principal: { type: 'agent', id: agent }, level: 'read', grantedBy: null });
  expect(id).toBeTruthy();
  await switchOn(ws);
  const grants = (await listFolderGrants(drive)).filter((g) => g.path.startsWith('/Memory')).map((g) => [g.path, g.level, g.principalId]);
  expect(grants.sort()).toEqual([['/Memory', 'read', agent], ['/Memory/deals', 'write', agent]]);
});
