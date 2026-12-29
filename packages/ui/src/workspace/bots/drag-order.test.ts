import { expect, test } from 'bun:test';

import { movedOnto } from './drag-order';

test('an item takes the place of the one it lands on, both ways', () => {
  const id = (value: string) => value;
  expect(movedOnto(['a', 'b', 'c', 'd'], 'a', 'c', id)).toEqual(['b', 'c', 'a', 'd']);
  expect(movedOnto(['a', 'b', 'c', 'd'], 'd', 'b', id)).toEqual(['a', 'd', 'b', 'c']);
  expect(movedOnto(['a', 'b'], 'x', 'b', id)).toEqual(['a', 'b']);
});
