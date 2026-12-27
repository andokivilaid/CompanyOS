import { expect, test } from 'bun:test';
import { inSince } from './filter-menu-since';

const now = new Date(2026, 11, 25, 15);
const at = (month: number, day: number, hour = 12) => new Date(2026, month, day, hour).toISOString();

test('each preset keeps its own days', () => {
  expect(inSince(at(11, 25, 0), { preset: 'today' }, now)).toBe(true);
  expect(inSince(at(11, 24, 23), { preset: 'today' }, now)).toBe(false);
  expect(inSince(at(11, 18, 0), { preset: 'week' }, now)).toBe(true);
  expect(inSince(at(11, 17), { preset: 'week' }, now)).toBe(false);
  // Last month and Older split the list between them: nothing is in both, nothing in neither.
  for (const day of [at(10, 24), at(10, 25, 0), at(10, 26)]) {
    expect(inSince(day, { preset: 'month' }, now)).toBe(!inSince(day, { preset: 'older' }, now));
  }
});

test('a custom range holds both of its days, and one day alone is that day', () => {
  const range = { preset: 'custom' as const, from: new Date(2026, 11, 20), to: new Date(2026, 11, 22) };
  expect([19, 20, 22, 23].map((day) => inSince(at(11, day, 23), range, now))).toEqual([false, true, true, false]);
  const day = { preset: 'custom' as const, from: new Date(2026, 11, 20) };
  expect([20, 21].map((d) => inSince(at(11, d), day, now))).toEqual([true, false]);
});

test('a row with no readable time leaves only when time is filtered', () => {
  expect(inSince('', null, now)).toBe(true);
  expect(inSince('', { preset: 'older' }, now)).toBe(false);
});
