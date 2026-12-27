import { describe, expect, mock, test } from 'bun:test';
import * as realDb from '../shared/db';

let execute: () => Promise<unknown> = async () => [{ '?column?': 1 }];
mock.module('../shared/db', () => ({ ...realDb, db: { execute: () => execute() } }));
const { createPoolProbe, poolAnswers } = await import('./pool-probe');

const never = () => new Promise<never>(() => {});
const refused = async () => {
  throw new Error('(EMAXCONNSESSION) max clients reached in session mode');
};

/** A probe over a scripted pool and a clock the test moves. */
function probe(): { check: (graceMs?: number) => Promise<boolean>; pool: { next: () => Promise<unknown> }; clock: { now: number } } {
  const clock = { now: 1_000_000 };
  const pool = { next: async (): Promise<unknown> => [{ '?column?': 1 }] };
  const answers = createPoolProbe(() => pool.next(), () => clock.now);
  return { check: (graceMs = 60_000) => answers(20, graceMs), pool, clock };
}

describe('poolAnswers', () => {
  test('runs SELECT 1 on the request pool', async () => {
    execute = async () => [{ '?column?': 1 }];
    expect(await poolAnswers()).toBe(true);
  });
});

describe('createPoolProbe', () => {
  test('true when the pool runs the statement within the bound', async () => {
    const { check } = probe();
    expect(await check()).toBe(true);
  });

  test('false when the pool refuses it, even right after an answer', async () => {
    const { check, pool } = probe();
    expect(await check()).toBe(true);
    pool.next = refused;
    expect(await check()).toBe(false);
  });

  test('false when it misses the bound and no SELECT 1 ever completed', async () => {
    const { check, pool } = probe();
    pool.next = never;
    const started = Date.now();
    expect(await check()).toBe(false);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test('a busy pool stays ready: it missed the bound but completed a SELECT 1 within the grace (12-15)', async () => {
    const { check, pool, clock } = probe();
    expect(await check()).toBe(true);
    clock.now += 45_000;
    pool.next = never;
    expect(await check()).toBe(true);
  });

  test('a stuck pool fails: it missed the bound and completed nothing for longer than the grace', async () => {
    const { check, pool, clock } = probe();
    expect(await check()).toBe(true);
    clock.now += 61_000;
    pool.next = never;
    expect(await check()).toBe(false);
  });

  test('a SELECT 1 that completes after missing the bound renews the grace', async () => {
    const { check, pool, clock } = probe();
    let release!: () => void;
    pool.next = () => new Promise<unknown>((resolve) => (release = () => resolve([{ '?column?': 1 }])));
    expect(await check()).toBe(false);
    clock.now += 30_000;
    release();
    await Promise.resolve();
    await Promise.resolve();
    clock.now += 50_000;
    pool.next = never;
    expect(await check()).toBe(true);
  });

  test('one SELECT 1 at a time: a check waits for the queued one instead of adding another', async () => {
    const { check, pool } = probe();
    let sent = 0;
    pool.next = () => {
      sent += 1;
      return never();
    };
    await check();
    await check();
    await check();
    expect(sent).toBe(1);
  });
});
