/**
 * A person saves a `/Project` file in Files while an agent writes it through
 * its `/drives/project` mount (cell 6 of the matrix in
 * `.agents/skills/learnings/work/config-volume/concurrent-edits.md`): the
 * save names the version the person opened (`If-Match`), so a mount write in
 * between refuses it with 409 `file_changed` and the agent's text stays.
 *
 * A mount write reaches storage without the API: the fake Platinum models it
 * as a write straight to the project drive's shared volume, with a new file
 * version. Real Platinum does the same for a mount write and answers a stale
 * `If-Match` with 412 (probed 2026-12-23; the doc above has the run).
 */
import { describe, expect, test } from 'bun:test';
import { findProjectDrive } from '../drives/service';
import { ownerOf, request } from './helpers/concurrent-edits';
import { platinum, putFakeFile } from './helpers/config-import';
import { editFolder, folderFiles, installRepoSyncSuite, settle, syncedWorkspace } from './helpers/repo-sync';

installRepoSyncSuite('integration-concurrent-edits-project-files.test.ts');

const PATH = 'README.md';

describe('cell 6: a person saves a /Project file in Files while an agent writes it through its mount', () => {
  async function opened() {
    const ws = await syncedWorkspace();
    await settle();
    const person = await ownerOf(ws);
    const drive = (await findProjectDrive(ws.projectId))!;
    const content = `/v1/drives/${drive.driveId}/files/content?path=${encodeURIComponent(`/Project/${PATH}`)}`;
    const read = await request(person, 'GET', content);
    expect(read.status).toBe(200);
    const etag = read.headers.get('etag');
    expect(etag).toMatch(/^"fv_\d+"$/);
    const saveOn = (version: string, text: string) => request(person, 'PUT', content, text, { 'if-match': version });
    return { ws, etag: etag!, saveOn, content, person };
  }

  test('the agent wrote after the person opened the file: their save answers 409 file_changed, the agent text stays, and a save on the new version lands', async () => {
    const { ws, etag, saveOn, content, person } = await opened();
    await editFolder(ws.projectId, PATH, '# Agent\n');
    expect(await saveOn(etag, '# Person\n')).toMatchObject({ status: 409, body: { code: 'file_changed' } });
    expect((await folderFiles(ws.projectId))[PATH]).toBe('# Agent\n');

    const again = await request(person, 'GET', content);
    expect(again.body).toEqual({ text: '# Agent\n' });
    expect(await saveOn(again.headers.get('etag')!, '# Person\n')).toMatchObject({ status: 200 });
    expect((await folderFiles(ws.projectId))[PATH]).toBe('# Person\n');
  });

  test("the agent writes between the API's check and storage's write: storage refuses on If-Match, 409 file_changed, the agent text stays", async () => {
    const { ws, etag, saveOn } = await opened();
    const volume = (await findProjectDrive(ws.projectId))!.platinumVolumeName;
    let wrote = false;
    platinum.onWrite = (method, path) => {
      if (wrote || method !== 'PUT' || path !== `/Project/${PATH}`) return;
      wrote = true;
      // The mount write lands first, straight on the volume, before storage checks the person's If-Match.
      putFakeFile(volume, path, Buffer.from('# Agent\n'));
    };
    expect(await saveOn(etag, '# Person\n')).toMatchObject({ status: 409, body: { code: 'file_changed' } });
    expect(wrote).toBe(true);
    expect((await folderFiles(ws.projectId))[PATH]).toBe('# Agent\n');
  });
});
