/** GitHub sync when something waits or moves (projects/repo-sync): mass deletes, refused pushes, writers in between, a busy folder. */
import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import { describe, expect, test } from 'bun:test';
import { setConfigExportBeforePush } from '../projects/config-git-export/writer';
import { confirmSyncDeletes, makeRepoSyncDue } from '../projects/repo-sync/store';
import { platinum } from './helpers/config-import';
import { branchFiles, editFolder, folderFiles, installRepoSyncSuite, linkOf, REPO, settle, syncedWorkspace, tick, tip } from './helpers/repo-sync';

installRepoSyncSuite('integration-repo-sync-races.test.ts');

const PAGES = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`docs/page-${i}.md`, `# Page ${i}\n`]));

describe('GitHub sync: waits and races', () => {
  test('a push that deletes most files waits for a person; the confirmed delete goes through', async () => {
    const ws = await syncedWorkspace({ ...REPO, ...PAGES });
    await settle();
    await ws.repo.push({ ...Object.fromEntries(Object.keys(PAGES).map((path) => [path, null])), 'README.md': '# Still synced\n' });
    await settle();
    const link = await linkOf(ws.projectId);
    expect(link).toMatchObject({ status: 'blocked', lastErrorCode: 'large_delete', deletes: { from: 'github', count: 20 } });
    expect(Object.keys(await folderFiles(ws.projectId)).length).toBe(23);
    expect((await folderFiles(ws.projectId))['README.md']).toBe('# Still synced\n');
    expect(await confirmSyncDeletes(ws.projectId, 'another digest')).toBe(false);
    expect(await confirmSyncDeletes(ws.projectId, link.deletes!.digest)).toBe(true);
    await settle();
    expect(Object.keys(await folderFiles(ws.projectId)).sort()).toEqual(['Apps/site/index.html', 'Memory/notes.md', 'README.md']);
    expect(await linkOf(ws.projectId)).toMatchObject({ status: 'ok', deletes: null, deletesConfirmed: null });
  });

  test('a folder emptied in Kortix does not empty the repository', async () => {
    const ws = await syncedWorkspace({ ...REPO, ...PAGES });
    await settle();
    const before = tip(ws);
    for (const path of Object.keys(PAGES)) await editFolder(ws.projectId, path, null);
    await settle();
    expect(tip(ws)).toBe(before);
    expect(await linkOf(ws.projectId)).toMatchObject({ status: 'blocked', deletes: { from: 'kortix', count: 20 } });
  });

  test('a branch that takes no push: GitHub changes still arrive, Kortix changes wait and the status says so', async () => {
    const ws = await syncedWorkspace();
    await settle();
    const hook = `${ws.repo.upstream}/hooks/pre-receive`;
    await ws.repo.push({ 'apps/site/index.html': '<h1>In</h1>\n' });
    writeFileSync(hook, '#!/bin/sh\necho "protected branch" >&2\nexit 1\n');
    chmodSync(hook, 0o755);
    await editFolder(ws.projectId, 'README.md', '# Out\n');
    await settle();
    expect((await folderFiles(ws.projectId))['Apps/site/index.html']).toBe('<h1>In</h1>\n');
    expect(await linkOf(ws.projectId)).toMatchObject({ status: 'blocked', lastErrorCode: 'push_rejected', lastErrorPaths: ['README.md'] });
    rmSync(hook);
    await makeRepoSyncDue(ws.projectId);
    await settle();
    expect(branchFiles(ws.repo)['README.md']).toBe('# Out\n');
    expect((await linkOf(ws.projectId)).status).toBe('ok');
  });

  test('somebody pushes while the sync pushes: nothing is lost, the next pass starts from their commit', async () => {
    const ws = await syncedWorkspace();
    await settle();
    await editFolder(ws.projectId, 'README.md', '# Kortix\n');
    let pushed = false;
    setConfigExportBeforePush(async () => {
      if (pushed) return;
      pushed = true;
      await ws.repo.push({ 'apps/site/index.html': '<h1>Meanwhile</h1>\n' });
    });
    await settle();
    expect(branchFiles(ws.repo)).toMatchObject({ 'README.md': '# Kortix\n', 'apps/site/index.html': '<h1>Meanwhile</h1>\n' });
    expect((await folderFiles(ws.projectId))['Apps/site/index.html']).toBe('<h1>Meanwhile</h1>\n');
    expect((await linkOf(ws.projectId)).attempts).toBe(0);
  });

  test('a person saves a /Project file while the sync writes it: their copy is never overwritten', async () => {
    const ws = await syncedWorkspace();
    await settle();
    await ws.repo.push({ 'README.md': '# GitHub\n' });
    let edited = false;
    platinum.onWrite = (_, path) => {
      if (edited || path !== '/Project/README.md') return;
      edited = true;
      platinum.now = () => Date.now() + 3_600_000;
      void editFolder(ws.projectId, 'README.md', '# A person\n');
    };
    await tick();
    platinum.onWrite = null;
    await settle();
    const kept = [(await folderFiles(ws.projectId))['README.md'], branchFiles(ws.repo)['README.md']];
    expect(kept).toEqual(['# A person\n', '# A person\n']);
  });

  test('/Project changes wait until the folder is quiet', async () => {
    const ws = await syncedWorkspace();
    await settle();
    const before = tip(ws);
    const start = Date.now();
    const at = (seconds: number) => () => new Date(start + seconds * 1000);
    const quiet = { quietMs: 60_000, maxMs: 600_000 };
    await editFolder(ws.projectId, 'README.md', '# One\n');
    await tick(quiet, at(0));
    await tick(quiet, at(30));
    await editFolder(ws.projectId, 'README.md', '# Two\n');
    await tick(quiet, at(59));
    await tick(quiet, at(90));
    expect(tip(ws)).toBe(before);
    expect((await linkOf(ws.projectId)).pending).toBe(true);
    await tick(quiet, at(125));
    expect(branchFiles(ws.repo)['README.md']).toBe('# Two\n');
  });
});
