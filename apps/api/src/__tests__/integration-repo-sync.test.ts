/**
 * GitHub sync, both directions (projects/repo-sync): a push reaches the config
 * volume and `/Project`, a change in Kortix reaches the default branch, and a
 * change that crossed over never travels back.
 */
import { describe, expect, test } from 'bun:test';
import { configVersionPaths } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { disableSyncLink } from '../projects/repo-sync/store';
import { db } from '../shared/db';
import { platinum } from './helpers/config-import';
import { branchFiles, commitsSince, configFiles, editFolder, folderFiles, installRepoSyncSuite, linkOf, REPO, saveConfig, settle, syncedWorkspace, tick, tip } from './helpers/repo-sync';

installRepoSyncSuite('integration-repo-sync.test.ts');

const CONFIG = { 'agents/writer.md': 'You write.\n', 'kortix.yaml': REPO['kortix.yaml']! };
const FOLDER = { 'Apps/site/index.html': '<h1>Site</h1>\n', 'Memory/notes.md': '# Notes\n', 'README.md': '# Synthetic\n' };

describe('GitHub sync', () => {
  test('the first pass copies the content files to /Project and pushes nothing', async () => {
    const ws = await syncedWorkspace();
    const before = tip(ws);
    const passes = await settle();
    expect(await folderFiles(ws.projectId)).toEqual(FOLDER);
    expect(await configFiles(ws.projectId)).toEqual(CONFIG);
    expect(tip(ws)).toBe(before);
    expect(passes).toBeLessThanOrEqual(2);
    expect(await linkOf(ws.projectId)).toMatchObject({ status: 'ok', commitSha: before, seenCommitSha: before, pending: false, lastErrorCode: null });
  });

  test('a push reaches the config as one version and /Project as files, with GitHub as the author', async () => {
    const ws = await syncedWorkspace();
    await settle();
    const commit = await ws.repo.push({ 'agents/writer.md': 'You write well.\n', 'apps/site/index.html': '<h1>New</h1>\n', 'apps/site/new.css': 'h1 {}\n', 'memory/notes.md': null }, 'Improve the writer');
    await settle();
    expect(await configFiles(ws.projectId)).toEqual({ ...CONFIG, 'agents/writer.md': 'You write well.\n' });
    expect(await folderFiles(ws.projectId)).toEqual({ 'Apps/site/index.html': '<h1>New</h1>\n', 'Apps/site/new.css': 'h1 {}\n', 'README.md': '# Synthetic\n' });
    // No bounce: the branch still ends at the push.
    expect(tip(ws)).toBe(commit);
    const [row] = await db
      .select()
      .from(configVersionPaths)
      .where(and(eq(configVersionPaths.projectId, ws.projectId), eq(configVersionPaths.path, 'agents/writer.md'), eq(configVersionPaths.versionId, (await linkOf(ws.projectId)).configVersionId!)));
    expect(row).toMatchObject({ authorKind: 'system', authorId: 'github', authorLabel: 'GitHub', message: `Improve the writer (${commit.slice(0, 7)})` });
  });

  test('a change in Kortix reaches main: one commit per config version, one for /Project', async () => {
    const ws = await syncedWorkspace();
    await settle();
    const before = tip(ws);
    const version = await saveConfig(ws.projectId, { 'agents/writer.md': 'You write briefly.\n' }, [], 'Shorter answers');
    await editFolder(ws.projectId, 'Apps/site/index.html', '<h1>From Kortix</h1>\n');
    await editFolder(ws.projectId, 'docs/plan.md', '# Plan\n');
    await editFolder(ws.projectId, 'Memory/notes.md', null);
    await settle();
    expect(branchFiles(ws.repo)).toEqual({
      'README.md': '# Synthetic\n',
      'agents/writer.md': 'You write briefly.\n',
      'apps/site/index.html': '<h1>From Kortix</h1>\n',
      'docs/plan.md': '# Plan\n',
      'kortix.yaml': REPO['kortix.yaml']!,
    });
    const commits = commitsSince(ws.repo, before);
    expect(commits.map(({ author, subject, files }) => ({ author, subject, files }))).toEqual([
      { author: 'Kortix', subject: 'Update 3 files from Kortix', files: ['apps/site/index.html', 'docs/plan.md', 'memory/notes.md'] },
      { author: 'Ana', subject: 'Shorter answers', files: ['agents/writer.md'] },
    ]);
    expect(commits[1]!.body).toContain(version);
    // No bounce: the config volume still ends at the person's version.
    expect((await linkOf(ws.projectId)).configVersionId).toBe(version);
  });

  test('nothing moved: a tick reads no file and runs no pass', async () => {
    const ws = await syncedWorkspace();
    await settle();
    platinum.requests = [];
    expect(await tick()).toBe(0);
    expect(platinum.requests.length).toBe(1);
    expect(platinum.writes()).toEqual([]);
    expect((await linkOf(ws.projectId)).status).toBe('ok');
  });

  test('with the sync off, a push and a Kortix edit stay where they are', async () => {
    const ws = await syncedWorkspace();
    await settle();
    expect(await disableSyncLink(ws.projectId)).toBe(true);
    const commit = await ws.repo.push({ 'apps/site/index.html': '<h1>Off</h1>\n' });
    await editFolder(ws.projectId, 'README.md', '# Off\n');
    expect(await tick()).toBe(0);
    expect(tip(ws)).toBe(commit);
    expect((await folderFiles(ws.projectId))['Apps/site/index.html']).toBe('<h1>Site</h1>\n');
  });
});
