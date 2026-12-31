import { expect, test } from 'bun:test';

import { dayPlace, monthWeeks, pickDay } from './range-calendar';

const day = (d: number, month = 11) => new Date(2026, month, d);

test('a month is whole weeks from Monday', () => {
  const weeks = monthWeeks(2026, 11);
  expect(weeks.every((week) => week.length === 7)).toBe(true);
  expect(weeks[0]!.map((cell) => cell?.getDate() ?? null)).toEqual([null, 1, 2, 3, 4, 5, 6]);
  expect(weeks.flat().filter(Boolean)).toHaveLength(31);
});

test('the first tap starts a range, the second ends it either way round, the third starts again', () => {
  const start = pickDay({}, day(9));
  expect(start).toEqual({ from: day(9) });
  expect(pickDay(start, day(12))).toEqual({ from: day(9), to: day(12) });
  expect(pickDay(start, day(3))).toEqual({ from: day(3), to: day(9) });
  expect(pickDay({ from: day(3), to: day(9) }, day(20))).toEqual({ from: day(20) });
});

test('ends and the days between are marked, one day alone is an end', () => {
  const range = { from: day(3), to: day(9) };
  expect([2, 3, 5, 9, 10].map((d) => dayPlace(range, day(d)))).toEqual([null, 'end', 'inside', 'end', null]);
  expect(dayPlace({ from: day(3) }, day(3))).toBe('end');
  expect(dayPlace({}, day(3))).toBeNull();
});
