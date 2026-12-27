import { afterAll, beforeAll, expect } from 'bun:test';
import { findProjectDrive } from '../drives/service';
// eslint-disable-next-line kortix-api/projects-surface -- The fixture checks the persisted config-volume head.
import { findConfigVolume } from '../projects/config-volume';
// eslint-disable-next-line kortix-api/projects-surface -- Seed a config-volume head before previewing the project folder.
import { importWorkspaceConfigFromGit } from '../projects/config-volume/import';
import { expectAdminMfaRefusals, expectOrdinaryAdminRefusal, seedMatrixOperator, type MatrixOperator } from './helpers/authorization-admin-fixture';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { cleanupFixtures, installFakePlatinum, platinum, removeFakePlatinum, workspace } from './helpers/config-import';
import { localTestDatabaseUrl, removeSeeded, seedProject, type SeededProject } from './helpers/integration-fixtures';

let target: SeededProject;
let operator: MatrixOperator;
let removeIdentity: (() => Promise<void>) | undefined;
let configWorkspace: Awaited<ReturnType<typeof workspace>>;
let folderWorkspace: Awaited<ReturnType<typeof workspace>>;

beforeAll(async () => {
  localTestDatabaseUrl();
  target = await seedProject('admin-import-operator');
  operator = await seedMatrixOperator(target.account_id, cleanup => { removeIdentity = cleanup; });
  installFakePlatinum();
  const files = { 'kortix.yaml': 'kortix_version: 3\n', 'agents/helper.md': 'You help.\n', 'docs/guide.md': 'Synthetic guide.\n' };
  configWorkspace = await workspace('admin-config-preview', files);
  folderWorkspace = await workspace('admin-folder-preview', files);
  await importWorkspaceConfigFromGit(folderWorkspace.projectId);
});

afterAll(async () => {
  try {
    await cleanupFixtures();
    const projects = [configWorkspace, folderWorkspace].filter(Boolean).map(p => ({ account_id: p.accountId, project_id: p.projectId }));
    if (target) projects.push(target);
    await removeSeeded(projects);
  } finally {
    removeFakePlatinum();
    await removeIdentity?.();
  }
});

registerAuthorizationMatrix('admin-imports', {
  'admin.projects.config_volume.import': async cell => {
    const id = 'admin.projects.config_volume.import';
    const input = { params: { id: configWorkspace.projectId }, query: { dry_run: '1' } };
    platinum.reset();
    await expectOrdinaryAdminRefusal(cell, id, input);
    expect(platinum.requests).toEqual([]);
    expect(await findConfigVolume(configWorkspace.projectId)).toBeNull();
    if (cell.caller !== 'person' || cell.role !== 'owner' || cell.policy !== 'allow') return;
    await expectAdminMfaRefusals(cell, operator, id, input, async () => {
      expect(platinum.requests).toEqual([]);
      expect(await findProjectDrive(input.params.id)).toBeNull();
      expect(await findConfigVolume(configWorkspace.projectId)).toBeNull();
    });
    const allowed = await cell.request(id, { ...input, credential: operator.aal2 });
    expect(allowed.status, id).toBe(200);
    expect(await allowed.json()).toMatchObject({ status: 'would_import', project_id: configWorkspace.projectId, version_id: null, files: 2 });
    expect(platinum.requests).toEqual([]);
    expect(await findConfigVolume(configWorkspace.projectId)).toBeNull();
  },
  'admin.projects.project_folder.import': async cell => {
    const id = 'admin.projects.project_folder.import';
    const input = { params: { id: folderWorkspace.projectId }, query: { dry_run: '1' } };
    const volume = await findConfigVolume(folderWorkspace.projectId);
    platinum.reset();
    await expectOrdinaryAdminRefusal(cell, id, input);
    expect(platinum.requests).toEqual([]);
    expect(await findProjectDrive(folderWorkspace.projectId)).toBeNull();
    expect(await findConfigVolume(folderWorkspace.projectId)).toEqual(volume);
    if (cell.caller !== 'person' || cell.role !== 'owner' || cell.policy !== 'allow') return;
    await expectAdminMfaRefusals(cell, operator, id, input, async () => {
      expect(platinum.requests).toEqual([]);
      expect(await findProjectDrive(input.params.id)).toBeNull();
      expect(await findConfigVolume(folderWorkspace.projectId)).toEqual(volume);
    });
    const allowed = await cell.request(id, { ...input, credential: operator.aal2 });
    expect(allowed.status, id).toBe(200);
    expect(await allowed.json()).toMatchObject({ status: 'would_copy', project_id: folderWorkspace.projectId, drive_id: null, copied: { files: 1, paths: ['docs/guide.md'] } });
    expect(platinum.writes()).toEqual([]);
    expect(await findProjectDrive(folderWorkspace.projectId)).toBeNull();
    expect(await findConfigVolume(folderWorkspace.projectId)).toEqual(volume);
  },
}, { browserAuth: true });
