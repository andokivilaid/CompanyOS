/**
 * Integration test (real Postgres, a local git repository, Platinum faked at
 * `fetch`): a workspace that has `config_volume` on without the files of its
 * repository in `/Project`, and how the switch finds and heals it
 * (projects/config-switch/). It gets there by a switch from before the copy
 * was part of it, by a copy that stopped, or by the platform default.
 */
import { describe, expect, test } from 'bun:test';

const { projects } = await import('@kortix/db');
const { eq } = await import('drizzle-orm');
const { config } = await import('../config');
const { db } = await import('../shared/db');
const { projectFolderCopyOf } = await import('../drives/project-folder');
const { importWorkspaceConfigFromGit } = await import('../projects/config-volume/import');
const { toggleEffectsSettled } = await import('../feature-flags/toggle-effects');
const { writeProjectFeatureFlag } = await import('../feature-flags/write');
const { platinum, tipSha } = await import('./helpers/config-import');
const { gitWorkspace, IN_PROJECT, isOn, metadataOf, writeConfigVolume } = await import('./helpers/config-switch');
const { installOneTreeSuite } = await import('./helpers/one-tree-switch');
const { editFolder, folderFiles } = await import('./helpers/repo-sync');

installOneTreeSuite('integration-config-switch-heal');

type Workspace = Awaited<ReturnType<typeof gitWorkspace>>;
type Report = { status: string; project_folder: { files: number; kept: string[] } | null };

/** On with its config on the volume and no other file: what a switch before the copy left. */
async function onWithoutFolder(): Promise<Workspace> {
  const ws = await gitWorkspace();
  await importWorkspaceConfigFromGit(ws.projectId);
  await setMetadata(ws, (metadata) => ({ ...metadata, experimental: { ...(metadata.experimental as object), config_volume: true } }));
  return ws;
}

async function setMetadata(ws: Workspace, change: (metadata: Record<string, unknown>) => Record<string, unknown>): Promise<void> {
  await db.update(projects).set({ metadata: change(await metadataOf(ws.projectId)) }).where(eq(projects.projectId, ws.projectId));
}

async function heal(ws: Workspace, flag: 'config_volume' | 'path_access' = 'config_volume'): Promise<Report> {
  let report: unknown;
  await writeProjectFeatureFlag(ws.projectId, flag, true, { operatorChecked: true, configOn: { onReport: (r) => void (report = r) } });
  await toggleEffectsSettled();
  return report as Report;
}

describe('config_volume on without the files', () => {
  test('writing the flag again copies them, and says what it did', async () => {
    const ws = await onWithoutFolder();
    expect(await folderFiles(ws.projectId)).toEqual({});
    expect(await heal(ws)).toMatchObject({ status: 'healed', project_folder: { files: 5, kept: [] } });
    expect(await folderFiles(ws.projectId)).toEqual(IN_PROJECT);
    expect(await heal(ws)).toMatchObject({ status: 'already_switched', project_folder: null });
  });

  test('turning path_access on copies them first: a session of it gets no repository', async () => {
    const ws = await onWithoutFolder();
    expect(await heal(ws, 'path_access')).toMatchObject({ status: 'healed' });
    expect(await isOn(ws.projectId, 'path_access')).toBe(true);
    expect(await folderFiles(ws.projectId)).toEqual(IN_PROJECT);
  });

  test('a copy that stopped is finished; a file changed in Files since stays, and the report names it', async () => {
    const ws = await gitWorkspace();
    await writeConfigVolume(ws.projectId, true);
    await editFolder(ws.projectId, 'docs/guide.md', '# My guide\n');
    await editFolder(ws.projectId, 'scripts/report.sh', null);
    const sha = tipSha(ws.repo);
    await setMetadata(ws, (metadata) => ({ ...metadata, project_folder: { ...(metadata.project_folder as object), copying: [sha] } }));
    expect(await heal(ws)).toMatchObject({ status: 'healed', project_folder: { files: 1, kept: ['/Project/docs/guide.md'] } });
    expect(await folderFiles(ws.projectId)).toEqual({ ...IN_PROJECT, 'docs/guide.md': '# My guide\n' });
    expect(projectFolderCopyOf(await metadataOf(ws.projectId))).toMatchObject({ copying: [] });
  });

  test('a folder the import script made is whole: nothing is read from git or written', async () => {
    const ws = await gitWorkspace();
    await writeConfigVolume(ws.projectId, true);
    await editFolder(ws.projectId, 'docs/guide.md', null);
    platinum.requests = [];
    expect(await heal(ws)).toMatchObject({ status: 'already_switched', git_sha: null });
    expect(platinum.writes()).toEqual([]);
    expect(await folderFiles(ws.projectId)).not.toHaveProperty('docs/guide.md');
  });

  test('on by the platform default, git still serving: the write switches it', async () => {
    const saved = config.KORTIX_CONFIG_VOLUMES;
    config.KORTIX_CONFIG_VOLUMES = 'on';
    try {
      const ws = await gitWorkspace();
      expect(await isOn(ws.projectId)).toBe(true);
      expect(await heal(ws)).toMatchObject({ status: 'switched', project_folder: { files: 5 } });
      expect(await folderFiles(ws.projectId)).toEqual(IN_PROJECT);
    } finally {
      config.KORTIX_CONFIG_VOLUMES = saved;
    }
  });
});
