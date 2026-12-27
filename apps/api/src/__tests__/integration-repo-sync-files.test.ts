/** GitHub sync: which files cross over, and how (projects/repo-sync): an own repository, many files, files left out, modes. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { describe, expect, test } from 'bun:test';
import { accountMembers } from '@kortix/db';
import { sql } from 'drizzle-orm';
import { findProjectDrive, listFolderGrants, setFolderGrant } from '../drives/service';
import { listConfigRows, setConfigGrant } from '../iam/path-access';
import { runConfigGitExportTick } from '../projects/config-git-export/export';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';
import { pushRaw } from './helpers/config-import';
import { branchFiles, commitsSince, configFiles, editFolder, folderFiles, heldOf, installRepoSyncSuite, REPO, saveConfig, settle, type SyncedWorkspace, syncedWorkspace, tip } from './helpers/repo-sync';

installRepoSyncSuite('integration-repo-sync-files.test.ts');

async function member(ws: SyncedWorkspace, accountRole: 'owner' | 'member' = 'member'): Promise<string> {
  const userId = crypto.randomUUID();
  await db.execute(sql`insert into auth.users (id, email, instance_id, aud, role) values (${userId}::uuid, ${`${userId}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, { accountId: ws.accountId, userId, accountRole, isSuperAdmin: accountRole === 'owner' });
  return userId;
}

describe('GitHub sync: files', () => {
  test('an own repository (not managed by Kortix) gets the commits on its default branch, not on `kortix`', async () => {
    const ws = await syncedWorkspace(REPO, { managed: false });
    await settle();
    await saveConfig(ws.projectId, { 'agents/writer.md': 'Own repository.\n' });
    await settle();
    expect(branchFiles(ws.repo)['agents/writer.md']).toBe('Own repository.\n');
    await runConfigGitExportTick();
    expect(() => commitsSince(ws.repo, 'kortix')).toThrow();
  });

  test('a push of 600 files arrives whole', async () => {
    const ws = await syncedWorkspace();
    await settle();
    await ws.repo.push(Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`docs/page-${i}.md`, `# Page ${i}\n`])));
    await settle();
    const docs = Object.keys(await folderFiles(ws.projectId)).filter((path) => path.startsWith('docs/'));
    expect(docs.length).toBe(600);
  });

  test('what does not belong in the repository stays in Kortix: ignored files, secrets, config paths, workflows', async () => {
    const ws = await syncedWorkspace({ ...REPO, '.gitignore': 'dist/\n*.log\n' });
    await settle();
    const before = tip(ws);
    await editFolder(ws.projectId, 'Apps/site/dist/app.js', 'built\n');
    await editFolder(ws.projectId, 'Apps/site/node_modules/x/index.js', 'x\n');
    await editFolder(ws.projectId, 'debug.log', 'log\n');
    await editFolder(ws.projectId, 'Apps/site/key.txt', `token = "ghp_${'a1B2c3D4e5F6'.repeat(3)}"\n`);
    await editFolder(ws.projectId, 'agents/other.md', 'An agent file in /Project.\n');
    await editFolder(ws.projectId, 'Apps/site/export.bin', `\0 token = "ghp_${'a1B2c3D4e5F6'.repeat(3)}"\n`);
    await editFolder(ws.projectId, '.github/workflows/run.yml', 'on: push\n');
    await editFolder(ws.projectId, '.github/actions/setup/action.yml', 'runs: {}\n');
    await editFolder(ws.projectId, 'Apps/site/ok.txt', 'fine\n');
    await settle();
    expect(commitsSince(ws.repo, before).map((c) => c.files)).toEqual([['apps/site/ok.txt']]);
    expect(await heldOf(ws.projectId)).toEqual({
      '.github/actions/setup/action.yml': 'workflow',
      '.github/workflows/run.yml': 'workflow',
      '/Project/agents/other.md': 'config_path',
      'apps/site/export.bin': 'secret',
      'apps/site/key.txt': 'secret',
    });
  });

  test('config_one_tree: every file but memory/ syncs with the config volume, both ways; none lands in /Project', async () => {
    const ws = await syncedWorkspace({ ...REPO, 'docs/guide.md': '# Guide\n', 'memory/notes.md': 'Notes.\n' }, { flags: { path_access: true, config_one_tree: true } });
    await settle();
    await ws.repo.push({ 'docs/guide.md': '# Guide 2\n', 'apps/shop/index.ts': 'export {};\n', 'scripts/run.sh': 'echo 1\n' });
    await settle();
    expect(await configFiles(ws.projectId)).toMatchObject({ 'docs/guide.md': '# Guide 2\n', 'apps/shop/index.ts': 'export {};\n', 'scripts/run.sh': 'echo 1\n' });
    expect(Object.keys(await configFiles(ws.projectId))).not.toContain('memory/notes.md');
    expect(Object.keys(await folderFiles(ws.projectId)).filter((path) => !path.startsWith('Memory/'))).toEqual([]);
    await saveConfig(ws.projectId, { 'apps/shop/index.ts': 'export const v = 2;\n' });
    await settle();
    expect(branchFiles(ws.repo)['apps/shop/index.ts']).toBe('export const v = 2;\n');
    await saveConfig(ws.projectId, {}, ['scripts/run.sh']);
    await settle();
    expect(Object.keys(branchFiles(ws.repo))).not.toContain('scripts/run.sh');
  });

  test('with per-folder access on: both directions work, and a share on a folder stays', async () => {
    const ws = await syncedWorkspace({ ...REPO, 'docs/guide.md': '# Guide\n' }, { flags: { path_access: true } });
    await settle();
    const drive = (await findProjectDrive(ws.projectId))!;
    const person = await member(ws);
    await setFolderGrant({ drive, path: '/Project/docs', principal: { type: 'user', id: person }, level: 'read', grantedBy: null, source: 'manual' });
    await ws.repo.push({ 'agents/writer.md': 'You write well.\n', 'docs/guide.md': '# Guide 2\n', 'docs/new.md': '# New\n' });
    await settle();
    expect((await configFiles(ws.projectId))['agents/writer.md']).toBe('You write well.\n');
    expect(await folderFiles(ws.projectId)).toMatchObject({ 'docs/guide.md': '# Guide 2\n', 'docs/new.md': '# New\n' });
    const before = tip(ws);
    await saveConfig(ws.projectId, { 'agents/writer.md': 'You write in Kortix.\n' });
    await editFolder(ws.projectId, 'docs/new.md', '# New in Kortix\n');
    await settle();
    expect(branchFiles(ws.repo)).toMatchObject({ 'agents/writer.md': 'You write in Kortix.\n', 'docs/new.md': '# New in Kortix\n' });
    expect(commitsSince(ws.repo, before).length).toBeGreaterThan(0);
    expect((await listFolderGrants(drive, { people: true })).filter((g) => g.path === '/Project/docs')).toEqual([expect.objectContaining({ level: 'read' })]);
  });

  test('with per-folder access on: a push that deletes a shared config file ends no share, and they hold again when a push brings it back', async () => {
    const ws = await syncedWorkspace({ ...REPO, 'skills/notes/SKILL.md': '---\nname: notes\ndescription: Takes notes.\n---\nTake notes.\n' }, { flags: { path_access: true } });
    await settle();
    // Kortix keeps the shares in line as an owner of the account.
    await member(ws, 'owner');
    const person = await member(ws);
    const share = (principal: { type: 'user' | 'project'; id: string }, level: 'write' | 'read') =>
      setConfigGrant({ accountId: ws.accountId, projectId: ws.projectId, path: '/Config/skills/notes', principal, level, source: 'manual', grantedBy: null });
    await share({ type: 'user', id: person }, 'write');
    await share({ type: 'project', id: ws.projectId }, 'read');
    const shares = async () => {
      const { grants, general } = await listConfigRows(ws.projectId);
      return { people: grants.map((g) => [g.path, g.principalId, g.level]), everyone: general.map((g) => [g.path, g.level]) };
    };
    const before = await shares();
    expect(before).toEqual({ people: [['/Config/skills/notes', person, 'write']], everyone: [['/Config/skills/notes', 'read']] });

    await ws.repo.push({ 'skills/notes/SKILL.md': null });
    await settle();
    expect(Object.keys(await configFiles(ws.projectId))).not.toContain('skills/notes/SKILL.md');
    expect(await shares()).toEqual(before);
    await ws.repo.push({ 'skills/notes/SKILL.md': '---\nname: notes\ndescription: Back again.\n---\nTake notes.\n' });
    await settle();
    expect(Object.keys(await configFiles(ws.projectId))).toContain('skills/notes/SKILL.md');
    expect(await shares()).toEqual(before);
  });

  test('an executable file keeps its bit both ways', async () => {
    const ws = await syncedWorkspace();
    mkdirSync(`${ws.repo.root}/seed/apps/site`, { recursive: true });
    writeFileSync(`${ws.repo.root}/seed/apps/site/run.sh`, '#!/bin/sh\n');
    const pushed = pushRaw(ws.repo, [['chmod', '+x', 'apps/site/run.sh']]);
    await settle();
    expect(tip(ws)).toBe(pushed);
    await editFolder(ws.projectId, 'README.md', '# Other\n');
    await settle();
    expect(execFileSync('git', ['ls-tree', 'main', 'apps/site/run.sh'], { cwd: ws.repo.upstream }).toString()).toStartWith('100755');
  });
});
