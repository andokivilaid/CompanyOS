/**
 * GitHub sync: storage that refuses a `/Project` write (projects/repo-sync/folder-side.ts).
 *
 * A busy volume (a moving head, every writer slot taken, a code this API does
 * not know) answers a write that can land later: the file waits, and nobody
 * has to copy it by hand. A path something is in the way of is named as that.
 * Only a file storage does not take at all (400) stays out until it changes.
 */
import { describe, expect, test } from 'bun:test';
import { noteTurnedAway } from '../projects/repo-sync/folder-side';
import { platinum } from './helpers/config-import';
import { folderFiles, heldOf, installRepoSyncSuite, settle, syncedWorkspace, tick } from './helpers/repo-sync';

installRepoSyncSuite('integration-repo-sync-storage-refusals.test.ts');

const PAGE = 'docs/new-folder/page.md';

describe('GitHub sync: a refused /Project write', () => {
  for (const code of ['head_moved', 'sharedfs_writers_full', 'volume_busy', 'a_code_storage_added_later']) {
    test(`a write that storage refuses once with 409 ${code} lands on a later pass`, async () => {
      const ws = await syncedWorkspace();
      await settle();
      platinum.refusedWrites.set(`/Project/${PAGE}`, { status: 409, code, times: 1 });
      await ws.repo.push({ [PAGE]: '# New page\n' });
      await settle();
      expect(platinum.refusedWrites.get(`/Project/${PAGE}`)!.times).toBe(0);
      expect((await folderFiles(ws.projectId))[PAGE]).toBe('# New page\n');
      expect(await heldOf(ws.projectId)).toEqual({});
    });
  }

  for (const { reason, ...refusal } of [
    { status: 409, code: 'is_a_directory', reason: 'path_blocked' },
    { status: 409, code: 'not_a_directory', reason: 'path_blocked' },
    { status: 400, code: 'invalid_path', reason: 'storage_refused' },
  ]) {
    test(`a write that storage refuses with ${refusal.status} ${refusal.code} stays out, named, and other files land`, async () => {
      const ws = await syncedWorkspace();
      await settle();
      platinum.refusedWrites.set(`/Project/${PAGE}`, { ...refusal, times: 99 });
      await ws.repo.push({ [PAGE]: '# New page\n', 'docs/other.md': '# Other\n' });
      await settle();
      const files = await folderFiles(ws.projectId);
      expect(files[PAGE]).toBeUndefined();
      expect(files['docs/other.md']).toBe('# Other\n');
      expect(await heldOf(ws.projectId)).toEqual({ [PAGE]: reason });
    });
  }
  test('a create that meets a moved head lands in the same pass', async () => {
    const ws = await syncedWorkspace();
    await settle();
    platinum.refusedWrites.set(`/Project/${PAGE}`, { status: 409, code: 'head_moved', times: 2 });
    await ws.repo.push({ [PAGE]: '# New page\n' });
    await tick();
    expect((await folderFiles(ws.projectId))[PAGE]).toBe('# New page\n');
  });

  test('on a block volume the new files of one push do not refuse each other', async () => {
    const ws = await syncedWorkspace();
    platinum.sharedDrives = false;
    await settle();
    platinum.createsNeedTheirHead = true;
    const pages = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`docs/many/page-${i}.md`, `# Page ${i}\n`]));
    await ws.repo.push(pages);
    const before = platinum.requests.length;
    await tick();
    expect(await folderFiles(ws.projectId)).toMatchObject(pages);
    expect(platinum.requests.slice(before).filter((r) => r.startsWith('PUT ') && r.endsWith('/files/content'))).toHaveLength(12);
  });

  test('writes turned away are a warning only once they waited 15 minutes with no break', () => {
    const drive = crypto.randomUUID();
    const minute = 60_000;
    const busy = { head_moved: 1 };
    expect(noteTurnedAway(drive, busy, 0)).toBe('waiting');
    for (let at = 1; at < 15; at++) expect(noteTurnedAway(drive, busy, at * minute)).toBe('waiting');
    expect(noteTurnedAway(drive, busy, 15 * minute)).toBe('starved');
    expect(noteTurnedAway(drive, {}, 16 * minute)).toBe('none');
    expect(noteTurnedAway(drive, busy, 17 * minute)).toBe('waiting');
    // Nothing for a while, then a new busy moment: the wait starts again.
    expect(noteTurnedAway(drive, busy, 40 * minute)).toBe('waiting');
  });
});
