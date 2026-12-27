import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { webLimits, webTurns } from '../lib/web-turns';

let dir = '';
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'web-turns-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const turns = (port: number, max = 1, patienceMs?: number) => webTurns({ dir, port, limits: { awake: max, compiling: 9 }, log: () => {}, patienceMs });
const never = () => false;

test('the limit follows the memory of the machine', () => {
  const gb = 1024 ** 3;
  expect([8, 16, 24, 36, 64].map((n) => webLimits(undefined, n * gb))).toEqual([
    { awake: 1, compiling: 1 }, { awake: 2, compiling: 1 }, { awake: 4, compiling: 1 }, { awake: 6, compiling: 2 }, { awake: 10, compiling: 4 },
  ]);
  expect(webLimits('9', 8 * gb).awake).toBe(9);
  expect(() => webLimits('0')).toThrow('KORTIX_WORKTREE_WEB_MAX=0');
});

test('a second page waits, tells the holder, and gets the slot on release', async () => {
  const a = turns(1), b = turns(2);
  await a.take(never);
  expect(a.wanted()).toBe(false);
  let got = false;
  const waiting = b.take(never).then(() => { got = true; });
  await Bun.sleep(300);
  expect([got, a.wanted(), b.wanted()]).toEqual([false, true, false]);
  a.release();
  await waiting;
  expect(b.wanted()).toBe(false);
});

test('never more holders than the limit when five wake at once', async () => {
  let held = 0, most = 0;
  await Promise.all([1, 2, 3, 4, 5].map(async (port) => {
    const t = turns(port, 2);
    await t.take(never);
    most = Math.max(most, ++held);
    await Bun.sleep(20);
    held--;
    t.release();
  }));
  expect(most).toBe(2);
});

test('a slot left by a dead or silent process is free', async () => {
  writeFileSync(join(dir, 'awake-0'), '999999');
  await turns(1).take(never);
  const old = new Date(Date.now() - 120_000);
  utimesSync(join(dir, 'awake-0'), old, old);
  await turns(2).take(never);
});

test('a cancelled wait ends, and so does a too long wait for an awake slot', async () => {
  await turns(1).take(never);
  await turns(2).take(() => true);
  await turns(3, 1, 0).take(never);
});

test('compiles take turns while settled servers stay awake', async () => {
  const limits = { awake: 4, compiling: 1 };
  const [a, b] = [1, 2].map((port) => webTurns({ dir, port, limits, log: () => {} })) as [ReturnType<typeof webTurns>, ReturnType<typeof webTurns>];
  await a.take(never);
  let got = false;
  const waiting = b.take(never).then(() => { got = true; });
  await Bun.sleep(300);
  expect([got, a.wanted(), readdirSync(dir).filter((f) => !f.startsWith('queue-')).sort()]).toEqual([false, false, ['awake-0', 'compile-0']]); // it holds nothing and waits for the compile, not for a's server to sleep
  a.settled();
  await waiting;
});

test('compiles go in order of arrival, and a long wait never lets a page compile beside another', async () => {
  const limits = { awake: 9, compiling: 1 };
  const [a, b, c] = [3, 2, 1].map((port) => webTurns({ dir, port, limits, log: () => {}, patienceMs: 0 })) as [ReturnType<typeof webTurns>, ReturnType<typeof webTurns>, ReturnType<typeof webTurns>];
  await a.take(never);
  const order: string[] = [];
  const second = b.take(never).then(() => { order.push('b'); });
  await Bun.sleep(20);
  const third = c.take(never).then(() => { order.push('c'); });
  await Bun.sleep(600);
  expect([order, a.ahead(), b.ahead(), c.ahead()]).toEqual([[], 0, 1, 2]);
  a.settled();
  await second;
  await Bun.sleep(400);
  expect([order, c.ahead()]).toEqual([['b'], 1]);
  b.settled();
  await third;
  expect(order).toEqual(['b', 'c']);
});
