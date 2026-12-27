import { describe, expect, test } from 'bun:test';
import { createSnapshotSet } from './snapshot-set';

/** A clock that only moves when the test or a wait moves it. */
function fakeTime() {
  let now = 0;
  return {
    clock: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('the snapshot sets behind the on-demand TLS gate', () => {
  test('asks that arrive together share one load, made-up names included', async () => {
    let loads = 0;
    const time = fakeTime();
    const has = createSnapshotSet(async () => {
      loads++;
      return ['app.shop.example'];
    }, time);
    const answers = await Promise.all([
      ...Array.from({ length: 1_000 }, (_, i) => has(`x${i}.example.org`)),
      has('app.shop.example'),
    ]);
    expect(answers.filter(Boolean)).toHaveLength(1);
    expect(loads).toBe(1);
  });

  test('loads start at least 2 s apart, whatever the rate of asks', async () => {
    const starts: number[] = [];
    const time = fakeTime();
    const has = createSnapshotSet(async () => {
      starts.push(time.clock());
      return [];
    }, time);
    for (let i = 0; i < 50; i++) {
      await has(`x${i}.example.org`);
      time.advance(100);
    }
    expect(starts.length).toBeGreaterThan(1);
    for (let i = 1; i < starts.length; i++) expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(2_000);
  });

  test('never refuses a value that existed when the ask arrived; a removed one goes within 2 s', async () => {
    let names = ['old.shop.example'];
    const time = fakeTime();
    const has = createSnapshotSet(async () => names, time);
    expect(await has('old.shop.example')).toBe(true);

    // Created after the last load: the ask waits for the next load, no refusal.
    time.advance(500);
    names = ['old.shop.example', 'new.shop.example'];
    expect(await has('new.shop.example')).toBe(true);
    expect(time.clock()).toBe(2_000);

    names = ['new.shop.example'];
    time.advance(2_000);
    expect(await has('old.shop.example')).toBe(false);
  });

  test('a failed load refuses the ask, and the next ask loads again', async () => {
    let down = true;
    const has = createSnapshotSet(async () => {
      if (down) throw new Error('database down');
      return ['app.shop.example'];
    }, fakeTime());
    await expect(has('app.shop.example')).rejects.toThrow('database down');
    down = false;
    expect(await has('app.shop.example')).toBe(true);
  });
});
