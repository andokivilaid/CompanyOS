import * as timers from 'node:timers/promises';
import { afterAll, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { logger } from '../lib/logger';
import { resetLogWindowsForTests } from '../shared/log-window';

let status = 503;
let body = '';
let calls = 0;
let recover = false;
const paths: string[] = [];
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(request) {
    calls++;
    paths.push(new URL(request.url).pathname);
    if (recover && calls > 1) return Response.json({ size: 12, version: 'synthetic-etag' });
    return new Response(body, { status });
  },
});
// Only configuration is replaced: the volume adapter and its HTTP transport are real.
mock.module('../config', () => ({ config: {
  PLATINUM_API_KEY: 'synthetic-key',
  PLATINUM_API_URL: `http://127.0.0.1:${server.port}`,
} }));
const { DriveStorageError, deleteDriveVolume, getDriveVolume, statVolumeFile } = await import('./volumes');
const volume = { name: 'synthetic-private-volume', region: null };
const warn = spyOn(logger, 'warn').mockImplementation(() => {});
const sleep = spyOn(timers, 'setTimeout').mockResolvedValue(undefined);
beforeEach(() => {
  status = 503; body = ''; calls = 0; recover = false; paths.length = 0;
  warn.mockClear(); sleep.mockClear(); resetLogWindowsForTests();
});
afterAll(() => { server.stop(true); warn.mockRestore(); sleep.mockRestore(); });

for (const upstreamStatus of [502, 503, 504]) {
  test(`HTTP ${upstreamStatus} records a safe route, status, code, elapsed time and attempts`, async () => {
    status = upstreamStatus;
    body = JSON.stringify({ code: 'unavailable', error: 'synthetic private provider detail' });
    const result = await statVolumeFile(volume, '/Private/budget.txt').catch((error: unknown) => error);
    expect(result).toBeInstanceOf(DriveStorageError);
    if (!(result instanceof DriveStorageError)) throw new Error('Expected typed storage refusal');
    expect(result.status).toBe(503);
    expect(result.code).toBe('unavailable');
    const attempts = upstreamStatus === 503 ? 3 : 1;
    expect(calls).toBe(attempts);
    expect(paths).toEqual(Array(attempts).fill('/v1/volumes/synthetic-private-volume/files/stat'));
    expect(warn.mock.calls).toEqual([['[drives] Platinum storage unavailable', {
      route: 'GET /v1/volumes/:id/files/stat', upstream_status: upstreamStatus,
      upstream_code: 'unavailable', upstream_ms: expect.any(Number), attempts, suppressed: 0,
    }]]);
    expect(warn.mock.calls[0]?.[1]?.upstream_ms).toBeGreaterThanOrEqual(0);
    const logged = JSON.stringify(warn.mock.calls);
    for (const privateValue of [volume.name, 'budget.txt', 'synthetic-key', 'synthetic private provider detail']) {
      expect(logged).not.toContain(privateValue);
    }
  });
}

test('an empty 503 body still records the refusal, once per route shape and status', async () => {
  for (const name of [volume.name, 'second-private-volume']) {
    await expect(statVolumeFile({ ...volume, name }, '/Private/other.txt')).rejects.toBeInstanceOf(DriveStorageError);
  }
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0]?.[1]).toMatchObject({ upstream_code: null, attempts: 3 });
  await expect(getDriveVolume(volume)).rejects.toBeInstanceOf(DriveStorageError);
  expect(warn).toHaveBeenCalledTimes(2);
  expect(warn.mock.calls[1]?.[1]?.route).toBe('GET /v1/volumes/:id');
});

test('an opaque failed write is still sent once, with its own diagnostic route', async () => {
  await expect(deleteDriveVolume({ ...volume, unfenced: true })).rejects.toMatchObject({ status: 503 });
  expect(calls).toBe(1);
  expect(warn.mock.calls[0]?.[1]).toMatchObject({ route: 'DELETE /v1/volumes/:id', attempts: 1 });
});

test('the next log window reports suppressed refusals and total retry elapsed time', async () => {
  let now = 0;
  const clock = spyOn(Date, 'now').mockImplementation(() => now);
  sleep.mockImplementation(new Proxy(timers.setTimeout, {
    apply(_target, _self, args) { now += Number(args[0]); return Promise.resolve(); },
  }));
  try {
    await expect(statVolumeFile(volume, '/Private/one.txt')).rejects.toMatchObject({ status: 503 });
    await expect(statVolumeFile(volume, '/Private/two.txt')).rejects.toMatchObject({ status: 503 });
    now += 10 * 60_000;
    await expect(statVolumeFile(volume, '/Private/three.txt')).rejects.toMatchObject({ status: 503 });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[1]?.[1]).toMatchObject({ suppressed: 1, upstream_ms: 5_000, attempts: 3 });
  } finally {
    clock.mockRestore();
    sleep.mockResolvedValue(undefined);
  }
});

test('a recovered GET keeps its result and emits no terminal failure diagnostic', async () => {
  recover = true;
  expect(await statVolumeFile(volume, '/Private/budget.txt')).toMatchObject({ size: 12, version: 'synthetic-etag' });
  expect(calls).toBe(2);
  expect(warn).not.toHaveBeenCalled();
});

test('a missing file keeps its typed 404 and emits no outage diagnostic', async () => {
  status = 404;
  await expect(statVolumeFile(volume, '/Private/missing.txt')).rejects.toMatchObject({ status: 404 });
  expect(calls).toBe(1);
  expect(warn).not.toHaveBeenCalled();
});
