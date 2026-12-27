import { describe, expect, mock, test } from 'bun:test';

mock.module('../lib/logger', () => ({ logger: { info() {}, warn() {}, error() {} } }));
const { warmSessionPath } = await import('./session-path-warm');

const project = (id: string) => ({ projectId: id }) as never;

/** A clock that only moves when a test sleeps on it. */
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

describe('warmSessionPath', () => {
  test('reads the roster of every workspace active in the last hour, at most 4 at once', async () => {
    const clock = fakeClock();
    let since: Date | null = null;
    let inFlight = 0;
    let peak = 0;
    const warmed: string[] = [];
    const report = await warmSessionPath({
      recentProjects: async (from, limit) => {
        since = from;
        expect(limit).toBe(20);
        return ['a', 'b', 'c', 'd', 'e', 'f'].map(project);
      },
      warmProject: async (p: { projectId: string }) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await Promise.resolve();
        warmed.push(p.projectId);
        inFlight -= 1;
      },
      now: clock.now,
      sleep: clock.sleep,
    });
    expect(since!.getTime()).toBe(1_000 - 60 * 60_000);
    expect(warmed.sort()).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    expect(peak).toBe(4);
    expect(report).toMatchObject({ projects: 6, warmed: 6, failed: 0, timedOut: false });
  });

  test('a failed read is counted and the others still run', async () => {
    const clock = fakeClock();
    const report = await warmSessionPath({
      recentProjects: async () => ['a', 'b'].map(project),
      warmProject: async (p: { projectId: string }) => {
        if (p.projectId === 'a') throw new Error('mirror fetch failed');
      },
      now: clock.now,
      sleep: clock.sleep,
    });
    expect(report).toMatchObject({ projects: 2, warmed: 1, failed: 1, timedOut: false });
  });

  test('readiness waits at most the budget; a slow read finishes in the background', async () => {
    const clock = fakeClock();
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    const pending = warmSessionPath(
      { recentProjects: async () => [project('a')], warmProject: () => slow, now: clock.now, sleep: clock.sleep },
      { budgetMs: 20_000 },
    );
    await Bun.sleep(0);
    clock.advance(20_000);
    expect(await pending).toMatchObject({ projects: 1, warmed: 0, timedOut: true, ms: 20_000 });
    release();
  });

  test('a failed project query does not fail boot', async () => {
    const clock = fakeClock();
    const report = await warmSessionPath({
      recentProjects: async () => {
        throw new Error('database unavailable');
      },
      warmProject: async () => undefined,
      now: clock.now,
      sleep: clock.sleep,
    });
    expect(report).toMatchObject({ projects: 0, warmed: 0, timedOut: false });
  });
});
