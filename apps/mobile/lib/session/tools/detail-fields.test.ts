import { expect, test } from 'bun:test';
import { detailFields } from './detail-fields';

test('arguments read as plain labels, empty ones are left out', () => {
  expect(detailFields({ filePath: '/w/a.md', max_results: 5, recursive: false, note: ' ', none: null, list: [] })).toEqual([
    { label: 'File path', value: '/w/a.md' },
    { label: 'Max results', value: '5' },
    { label: 'Recursive', value: 'false' },
  ]);
});

test('a nested argument is readable JSON and a very long one is cut', () => {
  expect(detailFields({ filter: { a: 1 } })[0]?.value).toBe('{\n  "a": 1\n}');
  expect(detailFields({ text: 'x'.repeat(5000) })[0]?.value).toHaveLength(2001);
});
