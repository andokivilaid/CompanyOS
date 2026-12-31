import { expect, mock, test } from 'bun:test';

mock.module('react-native', () => ({ Platform: { OS: 'android' } }));
const { TILES, tileStyle } = await import('./row-tiles');

test('Android tiles: only the outer corners of a group are round, and 2dp parts the rows', () => {
  expect(TILES).toBe(true);
  expect(tileStyle(true, false, 22)).toMatchObject({ borderTopLeftRadius: 22, borderBottomLeftRadius: 5, marginTop: 0 });
  expect(tileStyle(false, true, 22)).toMatchObject({ borderTopLeftRadius: 5, borderBottomLeftRadius: 22, marginTop: 2 });
  expect(tileStyle(true, true, 22)).toMatchObject({ borderTopLeftRadius: 22, borderBottomLeftRadius: 22 });
});
