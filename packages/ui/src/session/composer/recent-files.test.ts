import { expect, test } from 'bun:test';

import { withRecent } from './recent-files';

const file = (name: string) => new File([name], name, { lastModified: 1 });

test('newest first, three at most, a file once', () => {
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(file) as [File, File, File, File];
  const list = withRecent(withRecent([], [a, b]), [c]);
  expect(list.map((f) => f.name)).toEqual(['c', 'b', 'a']);
  expect(withRecent(list, [file('b'), d]).map((f) => f.name)).toEqual(['d', 'b', 'c']);
});
