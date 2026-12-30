import { expect, test } from 'bun:test';

import { stepFrom } from './find-in-page';

const order = (a: number, b: number) => a - b;

test('next and previous go around at the ends', () => {
  expect(stepFrom([10, 20, 30], 10, 1, order)).toBe(1);
  expect(stepFrom([10, 20, 30], 30, 1, order)).toBe(0);
  expect(stepFrom([10, 20, 30], 10, -1, order)).toBe(2);
});

test('a match that left the page keeps its place', () => {
  expect(stepFrom([10, 30], 20, 1, order)).toBe(1);
  expect(stepFrom([10, 30], 20, -1, order)).toBe(0);
});

test('no match, and no step taken yet', () => {
  expect(stepFrom([], 10, 1, order)).toBe(0);
  expect(stepFrom([10, 20], undefined, -1, order)).toBe(1);
});
