import { afterEach, expect, mock, spyOn, test } from 'bun:test';

let finishCommit: () => void = () => {};
let commitCalls = 0;
let fileCalls = 0;
const database = await import('../../shared/db');
mock.module('../../shared/db', () => ({ ...database, db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ status: 'active', metadata: {} }] }) }) }) } }));
const checkpoint = await import('../../platform/services/workspace-checkpoint');
spyOn(checkpoint, 'commitWorkspace').mockImplementation(() => {
  commitCalls++;
  return new Promise<null>((resolve) => { finishCommit = () => resolve(null); });
});
const volumes = await import('../../drives/volumes');
spyOn(volumes, 'readVolumeFile').mockImplementation(async () => { fileCalls++; return new Response('current'); });
const { readWorkspaceFile, setFreshenWaitForTests } = await import('./workspace-volume-files');
afterEach(() => { finishCommit(); setFreshenWaitForTests(null); });

test('a slow shared checkpoint refuses each read within its freshness budget without serving stale files or duplicating the checkpoint', async () => {
  setFreshenWaitForTests(10);
  const session = crypto.randomUUID();
  const metadata = { workspace_volume: { name: `kws-${session}`, location: null } };
  // Both reads may share a commit started after their arrival.
  const requestedAt = performance.now();
  const read = () => readWorkspaceFile(session, metadata, '/workspace/file.txt', requestedAt);
  const expected = { status: 503, code: 'workspace_volume_sync_pending', retryAfterSeconds: 2 };
  const boundedRead = () => Promise.race([
    read(),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Read exceeded its freshness budget')), 100)),
  ]);
  await expect(boundedRead()).rejects.toMatchObject(expected);
  await expect(boundedRead()).rejects.toMatchObject(expected);
  expect(commitCalls).toBe(1);
  expect(fileCalls).toBe(0);
  finishCommit();
});
