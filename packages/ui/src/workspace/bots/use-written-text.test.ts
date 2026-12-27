import { expect, test } from 'bun:test';

import { WRITE_STEP_MS, writtenLength } from './use-written-text';

/** The lengths a reader sees, step by step, of a text whose received length at `ms` is `received(ms)`. */
function written(received: (ms: number) => number, until: number): number[] {
  const seen = [0];
  for (let ms = 0; ms <= until; ms += WRITE_STEP_MS) seen.push(writtenLength(seen.at(-1)!, received(ms), WRITE_STEP_MS));
  return seen;
}
const largestStep = (seen: number[]) => Math.max(...seen.slice(1).map((length, i) => length - seen[i]!));

test('a text that arrives whole is written out in small steps, and is all there in seconds however long it is', () => {
  for (const [total, by] of [
    [1, 100],
    [40, 200],
    [1_400, 2_200],
    [20_000, 4_500],
  ] as const) {
    const seen = written(() => total, by);
    expect(seen.every((length, i) => i === 0 || length > seen[i - 1]! || length === total)).toBe(true);
    expect(seen.at(-1)).toBe(total);
  }
  // A whole reply of 1,400 characters: never a tenth of it at once.
  expect(largestStep(written(() => 1_400, 2_200))).toBeLessThan(140);
});

test('a burst in the middle of a reply is written out too, and the text then keeps up with the model', () => {
  // As measured: a few characters, 850 at once 80 ms later, then about 200 a second.
  const received = (ms: number) => (ms < 80 ? 4 : 850 + Math.floor((ms - 80) / 5));
  const seen = written(received, 4_000);
  expect(largestStep(seen)).toBeLessThan(70);
  expect(received(4_000) - seen.at(-1)!).toBeLessThan(30);
});
