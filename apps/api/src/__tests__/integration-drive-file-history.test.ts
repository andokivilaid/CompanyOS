/**
 * Integration test (real Postgres, the real Drive routes, Platinum faked at
 * `fetch`): `GET /v1/drives/:id/files/history` and `GET …/files/content?at=`.
 * Two sessions that write one file of a live folder through their mounts
 * replace each other with no copy; both writes are in the file's history and
 * read back, though storage lists neither. Who may write the file reads it.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { ADMIN, as, codeOf, installProjectFolderAccessSuite, MEMBER, OWNER, READER, remove, setProject, volumeName, WRITER } from './helpers/project-folder-access';

const { platinum, putFakeFile } = await import('./helpers/config-import');

installProjectFolderAccessSuite('drive-file-history');

const NOTE = '/Project/Memory/shared.md';
let drive = '';
const url = (what: string, path: string, more = '') => `/v1/drives/${drive}/files/${what}?path=${encodeURIComponent(path)}${more}`;
interface History { versions: Array<{ id: string; deleted: boolean; size: number }>; complete: boolean }
const history = (who: string, path = NOTE, more = '') => as(who, url('history', path, more));
const shell = (path: string, text: string) => putFakeFile(volumeName, path, Buffer.from(text));

beforeAll(async () => {
  drive = (await import('./helpers/project-folder-access')).driveId;
  platinum.sharedDrives = true;
  platinum.stamps = true;
  shell(NOTE, 'base\n');
  shell('/Project/docs/other.md', 'x\n');
  shell(NOTE, 'base\nfrom session A\n');
  shell(NOTE, 'base\nfrom session B\n');
  shell('/Project/docs/other.md', 'y\n');
});

describe('the versions of a file of a live folder', () => {
  test('a write another session replaced is listed and reads back', async () => {
    const res = await history(WRITER);
    expect(res.status).toBe(200);
    const body = (await res.json()) as History;
    expect(body.complete).toBe(true);
    const texts = await Promise.all(body.versions.map(async (v) => (await as(WRITER, url('content', NOTE, `&at=${v.id}`))).text()));
    expect(texts).toEqual(['base\nfrom session B\n', 'base\nfrom session A\n', 'base\n']);
  });

  test('pages with limit and before', async () => {
    const first = (await (await history(WRITER, NOTE, '&limit=2')).json()) as History;
    expect(first).toMatchObject({ complete: false, versions: [{ deleted: false }, { deleted: false }] });
    const next = (await (await history(WRITER, NOTE, `&before=${first.versions[1]!.id}`)).json()) as History;
    expect(next.versions.map((v) => v.size)).toEqual([20, 5]);
  });

  test('a deleted file still has its versions', async () => {
    shell('/Project/docs/gone.md', 'keep me\n');
    expect((await remove(WRITER, '/Project/docs/gone.md')).status).toBe(204);
    const body = (await (await history(WRITER, '/Project/docs/gone.md')).json()) as History;
    expect(body.versions.map((v) => v.deleted)).toEqual([true, false]);
    expect(await (await as(WRITER, url('content', '/Project/docs/gone.md', `&at=${body.versions[1]!.id}`))).text()).toBe('keep me\n');
  });

  test('who may not write the file does not read its history, nor an earlier version', async () => {
    const at = `&at=${((await (await history(WRITER)).json()) as History).versions[1]!.id}`;
    expect((await history(READER)).status).toBe(403);
    expect((await as(READER, url('content', NOTE, at))).status).toBe(403);
    expect((await as(READER, url('content', NOTE))).status).toBe(200);
    for (const who of [MEMBER, ADMIN]) {
      expect((await history(who)).status).toBe(404);
      expect((await as(who, url('content', NOTE, at))).status).toBe(404);
    }
  });

  test('outside /Project and memory it takes manage', async () => {
    shell('/Shared/Reports/plan.md', 'plan 1\n');
    shell('/Shared/Reports/plan.md', 'plan 2\n');
    expect((await history(MEMBER, '/Shared/Reports/plan.md')).status).toBeOneOf([403, 404]);
    expect(((await (await history(ADMIN, '/Shared/Reports/plan.md')).json()) as History).versions).toHaveLength(2);
  });

  test('a config file, an unknown file, a bad version and a version storage dropped', async () => {
    const config = await history(OWNER, '/Config/kortix.yaml');
    expect([config.status, await codeOf(config)]).toEqual([400, 'config_tree_file_history']);
    expect((await history(WRITER, '/Project/docs/never.md')).status).toBe(404);
    expect((await as(WRITER, url('content', NOTE, '&at=head'))).status).toBe(400);
    const versions = ((await (await history(WRITER)).json()) as History).versions;
    platinum.oldestPoint = versions[1]!.id;
    expect((await as(WRITER, url('content', NOTE, `&at=${versions[2]!.id}`))).status).toBe(404);
    expect(((await (await history(WRITER)).json()) as History)).toMatchObject({ complete: true, versions: [{}, {}] });
    platinum.oldestPoint = '';
  });

  test('files that are not live answer 409 file_history_not_kept', async () => {
    platinum.sharedDrives = false;
    const res = await history(WRITER);
    expect([res.status, await codeOf(res)]).toEqual([409, 'file_history_not_kept']);
    platinum.sharedDrives = true;
  });

  test('with one tree, workspace memory is /Memory', async () => {
    await setProject({ configVolume: true, made: true, oneTree: true });
    shell('/Memory/team.md', 'one\n');
    shell('/Memory/team.md', 'two\n');
    expect(((await (await history(WRITER, '/Memory/team.md')).json()) as History).versions.map((v) => v.size)).toEqual([4, 4]);
    expect((await history(WRITER, NOTE)).status).toBe(404);
    await setProject({ configVolume: true, made: true });
  });
});
