import { expect, test } from 'bun:test';

import { isRemind, readRemind } from './remind-command';

// A Wednesday, 14:30 local.
const now = new Date(2026, 0, 7, 14, 30);
const at = (day: number, hours: number, minutes = 0) => new Date(2026, 0, day, hours, minutes);

test('reads a day, a time and what to remind of', () => {
  expect(readRemind('/remind tomorrow 9am send the invoice', now)).toEqual({ at: at(8, 9), text: 'send the invoice' });
  expect(readRemind('/remind me monday at 10:15 to call the bank', now)).toEqual({ at: at(12, 10, 15), text: 'call the bank' });
  expect(readRemind('/remind in 2h check the build', now)).toEqual({ at: at(7, 16, 30), text: 'check the build' });
  expect(readRemind('/remind in 30 minutes', now)).toEqual({ at: at(7, 15), text: '' });
  expect(readRemind('/remind 5pm', now)).toEqual({ at: at(7, 17), text: '' });
});

test('a day alone is its morning; a time that passed is tomorrow; the same weekday is next week', () => {
  expect(readRemind('/remind tomorrow', now)?.at).toEqual(at(8, 9));
  expect(readRemind('/remind 9:00', now)?.at).toEqual(at(8, 9));
  expect(readRemind('/remind wed 9am', now)?.at).toEqual(at(14, 9));
  expect(readRemind('/remind 12am', now)?.at).toEqual(at(8, 0));
});

test('no time, a time in the past or a plain number is not a reminder', () => {
  for (const input of ['/remind', '/remind 3 invoices', '/remind today 9am', '/remind today', '/remind 25:00', '/remind soon', 'remind tomorrow']) {
    expect(readRemind(input, now)).toBeNull();
  }
  expect(isRemind('/remind soon')).toBe(true);
  expect(isRemind('/reminders')).toBe(false);
});
