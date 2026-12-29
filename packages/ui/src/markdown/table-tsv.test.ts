import { expect, test } from 'bun:test';

import { rowsToTsv } from './table-tsv';

test('cells stand apart by tabs; a line break or a quote stays inside its cell', () => {
  expect(rowsToTsv([['Item', ' Cost '], ['A\tB', '12'], ['two\nlines', 'say "hi"']])).toBe('Item\tCost\nA B\t12\n"two\nlines"\t"say ""hi"""');
});
