import { expect, test } from 'bun:test';
import { withinReviewDates } from './review-order';

test('the custom range includes both local dates and allows an open end', () => {
  const range = { from: '2026-03-08', to: '2026-03-09' };
  const at = (day: number, hour: number) => new Date(2026, 2, day, hour, 59, 59).toISOString();
  expect(withinReviewDates(at(7, 23), range)).toBe(false);
  expect(withinReviewDates(at(8, 0), range)).toBe(true);
  expect(withinReviewDates(at(9, 23), range)).toBe(true);
  expect(withinReviewDates(at(10, 0), range)).toBe(false);
  expect(withinReviewDates(at(10, 0), { ...range, to: '' })).toBe(true);
});

test('a time narrows the first and the last day to the minute', () => {
  const range = { from: '2026-03-08T09:30', to: '2026-03-08T17:00' };
  const at = (hour: number, minute: number) => new Date(2026, 2, 8, hour, minute, 59).toISOString();
  expect([at(9, 29), at(9, 30), at(17, 0), at(17, 1)].map((iso) => withinReviewDates(iso, range))).toEqual([false, true, true, false]);
});
