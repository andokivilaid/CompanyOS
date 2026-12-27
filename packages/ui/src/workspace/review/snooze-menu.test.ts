import { expect, test } from 'bun:test';
import { snoozePresets } from './snooze-menu';

const times = (now: Date) => snoozePresets(now).map(({ id, at }) => [id, at.getDay(), at.getDate(), at.getHours()]);

test('the offered times are an hour from now, tomorrow at 9 and the next Monday at 9', () => {
  // Friday, Dec 25 2026, 15:00.
  expect(times(new Date(2026, 11, 25, 15))).toEqual([['hour', 5, 25, 16], ['tomorrow', 6, 26, 9], ['monday', 1, 28, 9]]);
  // On a Monday, next Monday is a week away. On a Sunday it is tomorrow, and is offered once.
  expect(times(new Date(2026, 11, 28, 8)).at(-1)).toEqual(['monday', 1, 4, 9]);
  expect(times(new Date(2026, 11, 27, 8)).map(([id]) => id)).toEqual(['hour', 'tomorrow']);
});
