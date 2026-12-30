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
const { logger } = await import('../../lib/logger');
const timingLogs = spyOn(logger, 'info');
const { resetLogWindowsForTests } = await import('../../shared/log-window');
const { readWorkspaceFile, setFreshenWaitForTests } = await import('./workspace-volume-files');
afterEach(() => { finishCommit(); commitCalls = 0; fileCalls = 0; setFreshenWaitForTests(null); resetLogWindowsForTests(); timingLogs.mockClear(); });

test('content timing reports numeric stages without logging the path or session identity', async () => {
  const session = crypto.randomUUID();
  const metadata = { workspace_volume: { name: `kws-${session}`, location: null } };
  const pending = readWorkspaceFile(session, metadata, '/workspace/private-name.txt', performance.now());
  await Bun.sleep(0);
  finishCommit();
  const result = await pending;
  expect(await result.response.text()).toBe('current');
  expect(timingLogs).toHaveBeenCalledWith('[workspace-volume] content read stage timings', {
    outcome: 'ok', status: 200, total_ms: expect.any(Number), incomplete_stage_ms: null, identity_ms: expect.any(Number),
    freshness_ms: expect.any(Number), content_headers_ms: expect.any(Number), suppressed: 0,
  });
  expect(JSON.stringify(timingLogs.mock.calls)).not.toContain('private-name');
  expect(JSON.stringify(timingLogs.mock.calls)).not.toContain(session);
});

test('identity failure emits only a fixed stage and no metadata text', async () => {
  const session = crypto.randomUUID();
  await expect(readWorkspaceFile(session, { workspace_volume: { name: 'private-invalid' } }, '/workspace/secret.txt', performance.now())).rejects.toMatchObject({ code: 'workspace_volume_invalid' });
  expect(timingLogs).toHaveBeenCalledWith('[workspace-volume] content read stage timings', {
    outcome: 'identity', status: null, total_ms: expect.any(Number), incomplete_stage_ms: expect.any(Number),
    identity_ms: null, freshness_ms: null, content_headers_ms: null, suppressed: 0,
  });
  expect(JSON.stringify(timingLogs.mock.calls)).not.toContain('private-invalid');
});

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
  expect(timingLogs.mock.calls.filter(([line]) => line === '[workspace-volume] content read stage timings')).toHaveLength(1);
  expect(timingLogs).toHaveBeenCalledWith('[workspace-volume] content read stage timings', {
    outcome: 'freshness', status: null, total_ms: expect.any(Number), incomplete_stage_ms: expect.any(Number),
    identity_ms: expect.any(Number), freshness_ms: null, content_headers_ms: null, suppressed: 0,
  });
  finishCommit();
});
