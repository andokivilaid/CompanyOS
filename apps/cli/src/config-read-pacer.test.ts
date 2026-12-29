import { expect, test } from 'bun:test';
import { configReadPacer } from './config-read-pacer';

test('eight config reads start immediately and queued reads refill at four per second', async () => {
  let time = 0;
  const pace = configReadPacer(4, 8, () => time, async (ms) => { time += ms; });
  const starts: number[] = [];
  await Promise.all(Array.from({ length: 11 }, async () => {
    await pace();
    starts.push(time);
  }));
  expect(starts).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 250, 500, 750]);
});

test('an early timer wake does not release a config read before the next token', async () => {
  let time = 0;
  const sleeps: number[] = [];
  const pace = configReadPacer(4, 1, () => time, async (ms) => {
    sleeps.push(ms);
    time += sleeps.length === 1 ? 200 : ms;
  });
  await pace();
  await pace();
  expect(time).toBe(250);
  expect(sleeps).toEqual([250, 50]);
});
