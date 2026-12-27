import { describe, expect, test } from 'bun:test';
import { getSchema } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';

import { pageLineDecorations } from './doc-page-lines';

const schema = getSchema([StarterKit]);
const h1 = (value = '') => schema.node('heading', { level: 1 }, value ? [schema.text(value)] : []);
const p = (value = '') => schema.node('paragraph', null, value ? [schema.text(value)] : []);
const doc = (...blocks: ReturnType<typeof p>[]) => schema.node('doc', null, blocks);
const names = (d: ReturnType<typeof doc>) =>
  pageLineDecorations(d, 'Title', 'Start typing').map((x) => [x.from, (x as unknown as { type: { attrs: Record<string, string> } }).type.attrs['data-placeholder']]);

describe('pageLineDecorations', () => {
  test('a new doc names its title line and the line under it', () => {
    expect(names(doc(h1(), p()))).toEqual([
      [0, 'Title'],
      [2, 'Start typing'],
    ]);
  });

  test('a written title keeps "Start typing" on the empty line under it', () => {
    expect(names(doc(h1('Plan'), p()))).toEqual([[6, 'Start typing']]);
  });

  test('written lines, and a doc that does not open with a title, get nothing', () => {
    expect(names(doc(h1('Plan'), p('Body')))).toEqual([]);
    expect(names(doc(p(), p()))).toEqual([]);
    expect(names(doc(h1('Plan'), p(), p('Body')))).toEqual([]);
  });
});
