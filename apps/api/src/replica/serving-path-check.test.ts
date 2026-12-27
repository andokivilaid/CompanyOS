import { describe, expect, mock, test } from 'bun:test';

mock.module('../lib/logger', () => ({ logger: { info() {}, warn() {}, error() {} } }));
const { checkServingPathOnce, proveServingPath } = await import('./serving-path-check');
const { POOL_SIZE } = await import('../shared/db-holders');
const openPool = async () => {};

const session = (id: string) => ({ sessionId: id, projectId: `p-${id}`, createdBy: `u-${id}` });

/** A clock that only moves when a test advances it. */
function fakeClock() {
  let now = 1_000;
  const timers: Array<{ at: number; resolve: () => void }> = [];
  return {
    now: () => now,
    sleep: (ms: number) => new Promise<void>((resolve) => timers.push({ at: now + ms, resolve })),
    advance(ms: number) {
      now += ms;
      for (const timer of timers.filter((t) => t.at <= now)) timer.resolve();
    },
  };
}

/** Advance in `step`s until `pending` settles, at most `max` steps; true when it settled. */
async function settle(pending: Promise<unknown>, clock: ReturnType<typeof fakeClock>, step: number, max: number) {
  let done = false;
  void pending.then(() => (done = true), () => (done = true));
  for (let i = 0; i < max && !done; i += 1) {
    await Bun.sleep(0);
    clock.advance(step);
  }
  await Bun.sleep(0);
  return done;
}

describe('checkServingPathOnce', () => {
  test('the whole pool, a token lookup, then a session read as its creator', async () => {
    const steps: string[] = [];
    const read = await checkServingPathOnce({
      openPool: async (size) => void steps.push(`pool ${size}`),
      tokenLookup: async () => (steps.push('token'), 'answered'),
      sampleSessions: async (limit) => (steps.push(`sample ${limit}`), [session('a')]),
      readAsCreator: async (s) => (steps.push(`read ${s.sessionId}`), true),
      now: () => 0,
      sleep: () => new Promise(() => {}),
    });
    expect(read).toBe('session');
    expect(steps).toEqual([`pool ${POOL_SIZE}`, 'token', 'sample 5', 'read a']);
  });

  test("a session of a workspace that is gone is skipped; with none left, the token lookup alone answers", async () => {
    const tried: string[] = [];
    const deps = {
      openPool,
      tokenLookup: async () => 'answered' as const,
      readAsCreator: async (s: { sessionId: string }) => (tried.push(s.sessionId), s.sessionId === 'b'),
      now: () => 0,
      sleep: () => new Promise<void>(() => {}),
    };
    expect(await checkServingPathOnce({ ...deps, sampleSessions: async () => [session('a'), session('b'), session('c')] })).toBe('session');
    expect(tried).toEqual(['a', 'b']);
    expect(await checkServingPathOnce({ ...deps, sampleSessions: async () => [] })).toBe('token-only');
  });

  test('a failed step fails the pass', async () => {
    const base = {
      openPool,
      tokenLookup: async () => 'answered' as const,
      sampleSessions: async () => [session('a')],
      readAsCreator: async () => true,
      now: () => 0,
      sleep: () => new Promise<void>(() => {}),
    };
    await expect(checkServingPathOnce({ ...base, openPool: async () => { throw new Error('too many clients already'); } })).rejects.toThrow('too many clients');
    await expect(checkServingPathOnce({ ...base, tokenLookup: async () => { throw new Error('the token lookup failed'); } })).rejects.toThrow('token lookup');
    await expect(checkServingPathOnce({ ...base, sampleSessions: async () => { throw new Error('connection refused'); } })).rejects.toThrow('refused');
    await expect(checkServingPathOnce({ ...base, readAsCreator: async () => { throw new Error('permission read failed'); } })).rejects.toThrow('permission');
  });
});

describe('proveServingPath', () => {
  test('passes on the first attempt', async () => {
    const clock = fakeClock();
    const report = await proveServingPath({
      openPool,
      tokenLookup: async () => 'answered',
      sampleSessions: async () => [session('a')],
      readAsCreator: async () => true,
      now: clock.now,
      sleep: clock.sleep,
    });
    expect(report).toEqual({ attempts: 1, read: 'session', ms: 0 });
  });

  test('a failing read is retried every 2 s and readiness waits for the attempt that passes', async () => {
    const clock = fakeClock();
    let calls = 0;
    const pending = proveServingPath({
      openPool,
      tokenLookup: async () => 'answered',
      sampleSessions: async () => [session('a')],
      readAsCreator: async () => {
        calls += 1;
        if (calls < 3) throw new Error('permission read failed');
        return true;
      },
      now: clock.now,
      sleep: clock.sleep,
    });
    expect(await settle(pending, clock, 2_000, 10)).toBe(true);
    expect(await pending).toEqual({ attempts: 3, read: 'session', ms: 4_000 });
  });

  test('an attempt that never answers is cut off after 5 s and retried', async () => {
    const clock = fakeClock();
    let calls = 0;
    const pending = proveServingPath({
      openPool,
      tokenLookup: async () => {
        calls += 1;
        if (calls === 1) await new Promise(() => {});
        return 'answered';
      },
      sampleSessions: async () => [],
      readAsCreator: async () => true,
      now: clock.now,
      sleep: clock.sleep,
    });
    expect(await settle(pending, clock, 1_000, 20)).toBe(true);
    expect(await pending).toEqual({ attempts: 2, read: 'token-only', ms: 7_000 });
  });

  test('while every attempt fails it never reports ready', async () => {
    const clock = fakeClock();
    let calls = 0;
    const pending = proveServingPath({
      openPool,
      tokenLookup: async () => {
        calls += 1;
        throw new Error('the token lookup failed');
      },
      sampleSessions: async () => [],
      readAsCreator: async () => true,
      now: clock.now,
      sleep: clock.sleep,
    });
    // 60 s of retries: longer than the load balancer's 3 checks 15 s apart.
    expect(await settle(pending, clock, 2_000, 30)).toBe(false);
    expect(calls).toBeGreaterThanOrEqual(30);
  });
});
