// Real HTTP transport: cancellation must end a started retry delay, not only
// prevent its next request. No hosted provider or database is used.
import * as timers from 'node:timers/promises';
import { afterAll, afterEach, expect, mock, spyOn, test } from 'bun:test';

let calls = 0;
let status = 503;
let code = 'unavailable';
let recover = false;
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch() {
    calls++;
    if (recover && calls > 1) return Response.json({ id: volume.name, logical_bytes: 12 });
    return Response.json({ code }, { status, headers: { 'Retry-After': recover ? '1' : '5' } });
  },
});
mock.module('../config', () => ({ config: {
  PLATINUM_API_KEY: 'synthetic-key',
  PLATINUM_API_URL: `http://127.0.0.1:${server.port}`,
} }));
const { DriveStorageError, getDriveVolume, openDriveVolume } = await import('./volumes');
const volume = { name: 'synthetic-abort-volume', region: null, unfenced: true as const };
const realSleep = timers.setTimeout;
const realBunSleep = Bun.sleep;
let started = Promise.withResolvers<void>();
// Observe either implementation, but preserve its real timer and signal.
const timer = spyOn(timers, 'setTimeout').mockImplementation(new Proxy(realSleep, {
  apply(target, self, args) {
    started.resolve();
    return Reflect.apply(target, self, args);
  },
}));
const bunTimer = spyOn(Bun, 'sleep').mockImplementation(new Proxy(realBunSleep, {
  apply(target, self, args) {
    started.resolve();
    return Reflect.apply(target, self, args);
  },
}));
afterEach(() => { calls = 0; recover = false; started = Promise.withResolvers<void>(); });
afterAll(() => { timer.mockRestore(); bunTimer.mockRestore(); server.stop(true); });

for (const [operation, upstreamStatus, upstreamCode] of [
  ['read', 503, 'unavailable'],
  ['read', 429, 'rate_limited'],
  ['read', 429, 'transfer_limit_exceeded'],
  ['write', 503, 'unavailable'],
] as const) {
  test(`${operation} ${upstreamStatus} ${upstreamCode}: abort a started backoff within 400 ms, with one request`, async () => {
    status = upstreamStatus;
    code = upstreamCode;
    const controller = new AbortController();
    const result = (operation === 'read' ? getDriveVolume : openDriveVolume)(volume, controller.signal)
      .catch((error: unknown) => error);
    await started.promise;
    expect(calls).toBe(1);
    const at = performance.now();
    controller.abort(new Error('synthetic caller cancelled'));
    const error = await result;
    const elapsed = performance.now() - at;
    expect(error).toBeInstanceOf(DriveStorageError);
    expect(error).toMatchObject({ status: 503, code: 'drive_storage_unavailable' });
    expect(calls).toBe(1);
    expect(elapsed).toBeLessThan(400);
  }, 7_000);
}

for (const upstreamStatus of [503, 429]) {
  test(`in-budget ${upstreamStatus} retry keeps the response and sends twice`, async () => {
    status = upstreamStatus;
    code = 'rate_limited';
    recover = true;
    expect(await getDriveVolume(volume, AbortSignal.timeout(4_000))).toMatchObject({ id: volume.name, logical_bytes: 12 });
    expect(calls).toBe(2);
  });
}
