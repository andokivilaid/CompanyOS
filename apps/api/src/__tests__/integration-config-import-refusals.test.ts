/**
 * Integration test (real Postgres, a real local git repository, Platinum
 * faked at `fetch`): the refusals of the config import's volume half (Config
 * Volume Plan P3.2). Each writes nothing:
 * - a config file deleted in git since the first import (removals arrive
 *   with Platinum task P2.3);
 * - the flag `config_volume` stored on (also under the kill switch
 *   `KORTIX_CONFIG_VOLUMES=off`, where the flag resolves off) while the volume
 *   head is a version git does not have yet (`config_volume_unexported`).
 *   With no volume, an import at the head, or a head the git export
 *   delivered, the import runs, also when the platform switch resolves the
 *   flag on with no value stored; with the flag off, git is the truth and
 *   the import runs over such a head;
 * - a tree over the caller's limits (the route's bound), naming the script;
 * - a repository whose default branch has no commit;
 * - an unknown project;
 * - a direct save of a file over 5 MB (`ConfigFileTooLargeError`), before any Platinum call.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';

const { config } = await import('../config');
const { db } = await import('../shared/db');
const { eq } = await import('drizzle-orm');
const { configGitExports, projects } = await import('@kortix/db');
const { findConfigVolume, openConfigVolume, saveConfigVersionBytes, ConfigFileTooLargeError, CONFIG_FILE_MAX_BYTES } = await import('../projects/config-volume');
const { importWorkspaceConfigFromGit, CONFIG_IMPORT_SCRIPT } = await import('../projects/config-volume/import');
const { cleanupFixtures, installFakePlatinum, platinum, refusalOf, removeFakePlatinum, workspace } = await import('./helpers/config-import');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only config-import-refusals');
  installFakePlatinum();
});
afterAll(removeFakePlatinum);
afterEach(cleanupFixtures);

const CONFIG_FILES: Record<string, string> = {
  'kortix.yaml': 'kortix_version: 3\n',
  'workflows/nightly.yaml': 'steps: []\n',
  ...Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`agents/agent-${i}.md`, `Agent ${i}.\n`])),
};

describe('config import refusals', () => {
  test('a repository whose default branch has no commit is refused by name, and a store that does not answer is not that refusal', async () => {
    const { projectId, repo } = await workspace('config-import-empty', { 'kortix.yaml': 'kortix_version: 3\n' });
    execFileSync('git', ['update-ref', '-d', 'refs/heads/main'], { cwd: repo.upstream });
    platinum.reset();
    const refusal = await refusalOf(importWorkspaceConfigFromGit(projectId, { dryRun: true }));
    expect(refusal).toMatchObject({ code: 'config_import_no_commits', status: 409 });
    rmSync(repo.upstream, { recursive: true, force: true });
    const gone = await importWorkspaceConfigFromGit(projectId, { dryRun: true }).then(() => null, (err: { code?: string }) => err);
    expect(gone).not.toBeNull();
    expect(gone!.code).not.toBe('config_import_no_commits');
  });

  test('a config file deleted in git is refused, naming it: the import cannot remove files yet', async () => {
    const { projectId, repo } = await workspace('config-import-delete', { ...CONFIG_FILES });
    await importWorkspaceConfigFromGit(projectId);
    await repo.push({ 'workflows/nightly.yaml': null, 'agents/agent-0.md': 'Agent 0, changed.\n' });
    platinum.reset();
    const refused = await refusalOf(importWorkspaceConfigFromGit(projectId));
    expect(refused).toMatchObject({ code: 'config_import_removes_unsupported', status: 409, detail: { paths: ['workflows/nightly.yaml'] } });
    expect(refused!.message).toContain('The import cannot remove files from the config volume yet');
    expect(refused!.message).not.toContain('P2.3');
    expect(platinum.writes()).toEqual([]);
  });

  test('the flag stored on with no volume yet imports, also under the kill switch: nothing could be written over', async () => {
    const switchBefore = config.KORTIX_CONFIG_VOLUMES;
    try {
      for (const value of ['', 'off']) {
        config.KORTIX_CONFIG_VOLUMES = value;
        const { projectId } = await workspace(`config-import-flag-${value || 'default'}`, { ...CONFIG_FILES }, { metadata: { experimental: { config_volume: true } } });
        expect(await importWorkspaceConfigFromGit(projectId)).toMatchObject({ status: 'imported', files: Object.keys(CONFIG_FILES).length });
        expect((await findConfigVolume(projectId))?.head).toMatch(/^vc_/);
      }
    } finally {
      config.KORTIX_CONFIG_VOLUMES = switchBefore;
    }
  });

  test('the flag resolved on by the platform switch, with no value stored and no volume, imports', async () => {
    const { projectId } = await workspace('config-import-flag-platform', { ...CONFIG_FILES });
    const switchBefore = config.KORTIX_CONFIG_VOLUMES;
    try {
      config.KORTIX_CONFIG_VOLUMES = 'on';
      expect(await importWorkspaceConfigFromGit(projectId)).toMatchObject({ status: 'imported' });
    } finally {
      config.KORTIX_CONFIG_VOLUMES = switchBefore;
    }
  });

  test('the flag on and a head git lacks (a person saved it, the export has not delivered it) is refused with 409 before any write, also under the kill switch; the flag off, the import writes git over it; delivered, it imports', async () => {
    const { projectId } = await workspace('config-import-unexported', { ...CONFIG_FILES }, { metadata: { experimental: { config_volume: true } } });
    await importWorkspaceConfigFromGit(projectId);
    // An import at the head: git holds it, so the import runs again.
    expect(await importWorkspaceConfigFromGit(projectId)).toMatchObject({ status: 'already_imported' });
    const cv = (await findConfigVolume(projectId))!;
    const saved = await saveConfigVersionBytes(cv, {
      files: [{ path: 'agents/agent-1.md', bytes: new TextEncoder().encode('Agent 1, changed by a person.\n') }],
      base: cv.head!,
      author: { kind: 'person', id: 'user-1', label: 'Example Person' },
      message: 'a person edits agent 1',
    });
    const head = saved.status === 'applied' ? saved.version.id : null;
    expect(head).toMatch(/^vc_/);
    const switchBefore = config.KORTIX_CONFIG_VOLUMES;
    platinum.reset();
    try {
      for (const value of ['', 'off']) {
        config.KORTIX_CONFIG_VOLUMES = value;
        const refused = await refusalOf(importWorkspaceConfigFromGit(projectId));
        expect(refused).toMatchObject({ code: 'config_volume_unexported', status: 409, detail: { version_id: head } });
        expect(refused!.message).toContain('git does not have yet');
      }
    } finally {
      config.KORTIX_CONFIG_VOLUMES = switchBefore;
    }
    expect(platinum.writes()).toEqual([]);
    // The git export delivered it: git holds every version, and the import runs.
    await db.insert(configGitExports).values({ projectId, lastVersionId: head, status: 'ok' });
    expect(await importWorkspaceConfigFromGit(projectId)).toMatchObject({ status: 'imported' });
  });

  test('the flag off and a head git lacks: git is the truth, and the import writes git over it; the head it replaced stays in the history', async () => {
    const { projectId } = await workspace('config-import-unexported-off', { ...CONFIG_FILES }, { metadata: { experimental: { config_volume: true } } });
    await importWorkspaceConfigFromGit(projectId);
    const cv = (await findConfigVolume(projectId))!;
    const saved = await saveConfigVersionBytes(cv, {
      files: [{ path: 'agents/agent-1.md', bytes: new TextEncoder().encode('Agent 1, changed by a person.\n') }],
      base: cv.head!,
      author: { kind: 'person', id: 'user-1', label: 'Example Person' },
      message: 'a person edits agent 1',
    });
    const personHead = saved.status === 'applied' ? saved.version.id : '';
    expect(personHead).toMatch(/^vc_/);
    // The switch to off ended before the export delivered the person's version.
    await db.update(projects).set({ metadata: {} }).where(eq(projects.projectId, projectId));
    const result = await importWorkspaceConfigFromGit(projectId);
    expect(result).toMatchObject({ status: 'imported', changed_files: 1 });
    expect((await findConfigVolume(projectId))!.head).toBe(result.version_id);
    const volume = [...platinum.volumes.values()].find((v) => v.id === cv.volume.name)!;
    expect(volume.commits.map((c) => c.id)).toContain(personHead);
  });

  test('a tree over the limits is refused with 413 naming the batch script, before any Platinum call; at the limits it imports', async () => {
    const { projectId } = await workspace('config-import-limit', { ...CONFIG_FILES });
    const files = Object.keys(CONFIG_FILES).length;
    const bytes = Object.values(CONFIG_FILES).reduce((n, c) => n + Buffer.byteLength(c), 0);
    platinum.reset();
    for (const limits of [{ files: files - 1, bytes }, { files, bytes: bytes - 1 }]) {
      const refused = await refusalOf(importWorkspaceConfigFromGit(projectId, { limits }));
      expect(refused).toMatchObject({ code: 'config_import_use_script', status: 413 });
      expect(refused!.message).toContain(`bun run ${CONFIG_IMPORT_SCRIPT} ${projectId}`);
    }
    expect(platinum.requests).toEqual([]);
    expect((await importWorkspaceConfigFromGit(projectId, { limits: { files, bytes } })).status).toBe('imported');
  });

  test('an unknown project is refused with 404', async () => {
    expect(await refusalOf(importWorkspaceConfigFromGit(crypto.randomUUID()))).toMatchObject({ code: 'project_not_found', status: 404 });
  });
  test('a direct save of a file over 5 MB throws ConfigFileTooLargeError naming it, before any write', async () => {
    const cv = await openConfigVolume('kc-config-import-cap-test');
    platinum.reset();
    const err = await saveConfigVersionBytes(cv, {
      files: [
        { path: 'agents/small.md', bytes: new TextEncoder().encode('S.\n') },
        { path: 'skills/big/data.bin', bytes: new Uint8Array(CONFIG_FILE_MAX_BYTES + 1) },
      ],
      author: { kind: 'system', id: 'import', label: 'Import' },
      message: 'over the cap',
    }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigFileTooLargeError);
    expect((err as InstanceType<typeof ConfigFileTooLargeError>).paths).toEqual(['skills/big/data.bin']);
    expect(platinum.requests).toEqual([]);
  });
});
