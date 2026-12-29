import { expect, test } from 'bun:test';

import { pagesForPrint, tableForPrint, textForPrint } from './print-file';

test('a file never adds markup to the printed page', () => {
  expect(textForPrint('<img src=x onerror=alert(1)>')).not.toContain('<img');
  expect(tableForPrint([['a'], ['<script>x</script>']])).not.toContain('<script>');
});

test('a table repeats its first row on every page', () => {
  expect(tableForPrint([['Name', 'Total'], ['North', '4']])).toMatch(/<thead><tr><th[^>]*>Name.*<\/thead><tbody><tr><td[^>]*>North/);
  expect(tableForPrint([])).toContain('<table');
});

test('one sheet per PDF page', () => {
  expect(pagesForPrint(['blob:a', 'blob:b']).match(/break-after:page/g)).toHaveLength(2);
});
