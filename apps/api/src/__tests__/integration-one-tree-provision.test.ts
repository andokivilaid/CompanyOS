/**
 * Integration test (in-process app, real Postgres, Platinum faked at
 * `fetch`): a workspace created with one tree on (One Tree Plan P5). Its first
 * version is the whole starter but `memory/`, which is in `/Memory`; nothing
 * makes `/Project`, also not the project folder import. No deployment turns
 * the flag on by default yet, so the suite does.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { config } from '../config';
import { projectFolderMade } from '../drives/project-folder';
import { findProjectDrive } from '../drives/service';
import { featureFlagDef } from '../feature-flags/registry';
import { app } from '../index';
import { refusalOf } from './helpers/config-import';
import { insertIntoView } from './helpers/compat-views';
import { driveFiles, flagsOf, installOneTreeSuite } from './helpers/one-tree-switch';
import { configFiles } from './helpers/repo-sync';
import { headOf, platinum } from './helpers/config-import';
import { seedAccount } from './helpers/integration-fixtures';
import { accountMembers } from '@kortix/db';
import { sql } from 'drizzle-orm';
import { importProjectFolderFromGit, PROJECT_FOLDER_IMPORT_SCRIPT_LIMITS } from '../projects/config-volume/project-folder-import';
import { loadProjectRow } from '../projects/lib/project-access';
import { createAccountToken } from '../repositories/account-tokens';
import { db } from '../shared/db';

installOneTreeSuite('integration-one-tree-provision');
const flag = featureFlagDef('config_one_tree');
const saved = flag.platformDefault;
beforeAll(() => {
  config.KORTIX_CONFIG_VOLUMES = 'on';
  flag.platformDefault = () => true;
});
afterAll(() => {
  flag.platformDefault = saved;
});

test('the starter is one tree: its files on the config volume, its memory in /Memory, and no /Project', async () => {
  platinum.sharedDrives = true;
  platinum.servableIds = true;
  const accountId = await seedAccount('one-tree-provision');
  const userId = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${userId}::uuid, ${`${userId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, { userId, accountId, accountRole: 'owner', isSuperAdmin: false });
  const { secretKey } = await createAccountToken({ accountId, userId, name: 'synthetic' });
  const get = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, { method, headers: { Authorization: `Bearer ${secretKey}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, text: await res.text() };
  };

  const created = await get('POST', '/v1/projects/provision', { name: 'One tree', seed_starter: true });
  expect(created.status).toBe(201);
  const projectId: string = JSON.parse(created.text).project_id;
  expect(await flagsOf(projectId)).toMatchObject({ config_volume: true, path_access: true, config_one_tree: true });

  const files = await configFiles(projectId);
  expect(Object.keys(files)).toEqual(expect.arrayContaining(['kortix.yaml', '.gitignore', 'README.md', 'agents/worker.yaml']));
  expect(Object.keys(files).filter((path) => path.startsWith('memory'))).toEqual([]);
  const drive = (await findProjectDrive(projectId))!;
  const ws = { volumeName: drive.platinumVolumeName };
  expect(Object.keys(driveFiles(ws, '/Memory'))).toEqual(['/Memory/MEMORY.md']);
  expect([...headOf(platinum.volumes.get(ws.volumeName)!).files.keys()].filter((path) => path.startsWith('/Project'))).toEqual([]);

  // The creator opens both in Files.
  for (const path of ['/Config/README.md', '/Memory/MEMORY.md']) {
    expect((await get('GET', `/v1/drives/${drive.driveId}/files/content?path=${encodeURIComponent(path)}`)).status).toBe(200);
  }
  // No import makes the folder either.
  expect(await refusalOf(importProjectFolderFromGit(projectId, { limits: PROJECT_FOLDER_IMPORT_SCRIPT_LIMITS, dryRun: true, actor: { via: 'script', userId: null } }))).toMatchObject({ code: 'project_folder_one_tree' });
  expect(projectFolderMade((await loadProjectRow(projectId))!.metadata)).toBe(false);
});
