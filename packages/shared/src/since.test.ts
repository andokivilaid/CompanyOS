import { expect, test } from 'bun:test';
import { inSince, pastSince } from './since';

const now = new Date(2026, 11, 25, 15);
const at = (month: number, day: number, hour = 12) => new Date(2026, month, day, hour).toISOString();

test('Yesterday is that day alone: not today, not the day before', () => {
  const since = { preset: 'yesterday' as const };
  expect([at(11, 25, 0), at(11, 24, 23), at(11, 24, 0), at(11, 23, 23)].map((day) => inSince(day, since, now)))
    .toEqual([false, true, true, false]);
});

test('a list read newest first stops at the first day a filter keeps', () => {
  expect(pastSince(at(11, 24, 0), { preset: 'yesterday' }, now)).toBe(false);
  expect(pastSince(at(11, 23, 23), { preset: 'yesterday' }, now)).toBe(true);
  expect(pastSince(at(0, 1), { preset: 'older' }, now)).toBe(false);
  expect(pastSince(at(0, 1), null, now)).toBe(false);
  expect(pastSince(at(11, 9), { preset: 'custom', from: new Date(2026, 11, 10) }, now)).toBe(true);
});
