import { expect, test } from 'bun:test';

import { newLineTurnId } from './session-new-line';

const turns = [
  { id: 'a', at: 10 },
  { id: 'b', at: 20 },
  { id: 'c', at: 30 },
];

test('the line stands above the first turn after the last visit', () => {
  expect(newLineTurnId(turns, 15)).toBe('b');
  expect(newLineTurnId(turns, 30)).toBeNull();
});

test('no line on a first visit, or above everything', () => {
  expect(newLineTurnId(turns, undefined)).toBeNull();
  expect(newLineTurnId(turns, 5)).toBeNull();
});
