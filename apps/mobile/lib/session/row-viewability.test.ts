import { expect, test } from 'bun:test';
import { rowOnScreen, viewableReport } from './row-viewability';

const report = viewableReport([{ key: 'first', index: 0 }]);

test('a row that changed key in place is on screen, with no new report', () => {
  expect(rowOnScreen(report, 'renamed', 0)).toBe(true);
});

test('a row appended below the viewport is off screen', () => {
  expect(rowOnScreen(report, 'next', 1)).toBe(false);
});

test('older rows loaded above shift positions, and the key still answers', () => {
  expect(rowOnScreen(report, 'first', 20)).toBe(true);
});

test('unknown counts as on screen', () => {
  expect(rowOnScreen(null, 'first', 0)).toBe(true);
  expect(rowOnScreen(report, null, -1)).toBe(true);
});
