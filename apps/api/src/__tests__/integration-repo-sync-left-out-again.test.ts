/**
 * GitHub sync: a path left out is tried again once its cause is gone
 * (projects/repo-sync/pass.ts `openItems`). What stands in the way can go
 * without the file itself changing, so only a refusal that holds as long as
 * the file is the same may wait for the file.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { writeSyncFiles } from '../projects/repo-sync/store';
import { platinum, pushRaw } from './helpers/config-import';
import { branchFiles, editFolder, folderFiles, heldOf, installRepoSyncSuite, linkOf, REPO, settle, syncedWorkspace, tick } from './helpers/repo-sync';

installRepoSyncSuite('integration-repo-sync-left-out-again.test.ts');

const blobAt = (upstream: string, path: string) => execFileSync('git', ['rev-parse', `main:${path}`], { cwd: upstream }).toString().trim();
const puts = (from: number) => platinum.requests.slice(from).filter((r) => r.startsWith('PUT '));

describe('GitHub sync: a path left out is tried again', () => {
  test('a file an earlier version left out as path_rejected syncs, with no change to it', async () => {
    const ws = await syncedWorkspace();
    await settle();
    platinum.refusedWrites.set('/Project/seo/.gitignore', { status: 409, code: 'volume_busy', times: 1 });
    await ws.repo.push({ 'seo/.gitignore': 'dist\n' });
    await tick();
    // What the sync recorded for any 409 before.
    await writeSyncFiles((await linkOf(ws.projectId)).linkId, [
      { path: 'seo/.gitignore', side: 'folder', copy: null, stamp: null, hold: { reason: 'path_rejected', key: `100644:${blobAt(ws.repo.upstream, 'seo/.gitignore')}|-` } },
    ]);
    await settle();
    expect((await folderFiles(ws.projectId))['seo/.gitignore']).toBe('dist\n');
    expect(await heldOf(ws.projectId)).toEqual({});
  });

  test('a file storage does not take is not sent again until it changes', async () => {
    const ws = await syncedWorkspace();
    await settle();
    const refusal = { status: 400, code: 'invalid_path', times: 99 };
    platinum.refusedWrites.set('/Project/docs/page.md', refusal);
    await ws.repo.push({ 'docs/page.md': '# Page\n' });
    await settle();
    await ws.repo.push({ 'docs/other.md': '# Other\n' });
    await settle();
    expect(refusal.times).toBe(98);
    platinum.refusedWrites.clear();
    await ws.repo.push({ 'docs/page.md': '# Another page\n' });
    await settle();
    expect((await folderFiles(ws.projectId))['docs/page.md']).toBe('# Another page\n');
  });

  test('a file where a folder is: named as blocked, not sent, and synced once the folder is gone', async () => {
    // Only Kortix has the folder: the repository ignores what is in it.
    const ws = await syncedWorkspace({ ...REPO, '.gitignore': 'draft/local.txt\n' });
    await settle();
    await editFolder(ws.projectId, 'draft/local.txt', 'mine');
    await settle();
    await ws.repo.push({ draft: 'a file\n' });
    const before = platinum.requests.length;
    await settle();
    expect(await heldOf(ws.projectId)).toEqual({ draft: 'path_blocked' });
    expect(puts(before)).toEqual([]);
    await editFolder(ws.projectId, 'draft/local.txt', null);
    await settle();
    expect((await folderFiles(ws.projectId)).draft).toBe('a file\n');
    expect(await heldOf(ws.projectId)).toEqual({});
  });

  test('a file under a file: named as blocked, and synced once the file above is gone', async () => {
    const ws = await syncedWorkspace({ ...REPO, '.gitignore': '/vendor\n' });
    await settle();
    await editFolder(ws.projectId, 'vendor', 'a file\n');
    await settle();
    pushRaw(ws.repo, [['mkdir', 'vendor'], ['sh', '-c', "printf 'x' > vendor/xterm.js"], ['git', 'add', '-f', 'vendor/xterm.js']]);
    await settle();
    expect(await heldOf(ws.projectId)).toEqual({ 'vendor/xterm.js': 'path_blocked' });
    await editFolder(ws.projectId, 'vendor', null);
    await settle();
    expect((await folderFiles(ws.projectId))['vendor/xterm.js']).toBe('x');
    expect(await heldOf(ws.projectId)).toEqual({});
  });

  test('a folder that becomes one file in GitHub is replaced in one go', async () => {
    const ws = await syncedWorkspace({ ...REPO, 'pages/one.md': '1\n' });
    await settle();
    pushRaw(ws.repo, [['git', 'rm', '-r', '--quiet', 'pages'], ['sh', '-c', "printf 'a file' > pages"]]);
    await settle();
    expect((await folderFiles(ws.projectId)).pages).toBe('a file');
    expect(await heldOf(ws.projectId)).toEqual({});
  });

  test('a Kortix file at a folder of the repository goes out once that folder is gone', async () => {
    const ws = await syncedWorkspace({ ...REPO, 'pages/one.md': '1\n' });
    await settle();
    await editFolder(ws.projectId, 'pages/one.md', null);
    await editFolder(ws.projectId, 'pages', 'a file\n');
    await ws.repo.push({ 'pages/two.md': '2\n' });
    await settle();
    expect(await heldOf(ws.projectId)).toMatchObject({ pages: 'path_blocked' });
    // The working copy catches up with what the sync pushed first.
    pushRaw(ws.repo, [['git', 'fetch', '--quiet', 'origin', 'main'], ['git', 'reset', '--quiet', '--hard', 'FETCH_HEAD'], ['git', 'rm', '-r', '--quiet', 'pages']]);
    await settle();
    expect(branchFiles(ws.repo).pages).toBe('a file\n');
    expect(await heldOf(ws.projectId)).toEqual({});
  });
});
