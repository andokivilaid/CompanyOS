import { describe, expect, test } from 'bun:test';
import { getSchema } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import HardBreak from '@tiptap/extension-hard-break';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';

import { findMatches } from './doc-find';

const schema = getSchema([Document, Paragraph, Text, HardBreak]);
const p = (...content: Parameters<typeof schema.node>[2][]) =>
  schema.node('paragraph', null, content.flat().filter(Boolean) as never);
const text = (value: string) => schema.text(value);
const doc = (...blocks: ReturnType<typeof p>[]) => schema.node('doc', null, blocks);
const slice = (d: ReturnType<typeof doc>, m: { from: number; to: number }) => d.textBetween(m.from, m.to);

describe('findMatches', () => {
  test('finds every match across blocks, ignoring case by default', () => {
    const d = doc(p(text('Plan the plan')), p(text('PLAN b')));
    const found = findMatches(d, 'plan', false);
    expect(found.map((m) => slice(d, m))).toEqual(['Plan', 'plan', 'PLAN']);
  });

  test('match case keeps only exact matches', () => {
    const d = doc(p(text('Plan the plan')));
    expect(findMatches(d, 'Plan', true).map((m) => slice(d, m))).toEqual(['Plan']);
  });

  test('an empty query finds nothing', () => {
    expect(findMatches(doc(p(text('x'))), '', false)).toEqual([]);
  });

  test('a match never spans an inline node', () => {
    const d = doc(p(text('ab'), schema.node('hardBreak'), text('cd')));
    expect(findMatches(d, 'bc', false)).toEqual([]);
    expect(findMatches(d, 'cd', false).map((m) => slice(d, m))).toEqual(['cd']);
  });

  test('matches do not overlap', () => {
    const d = doc(p(text('aaaa')));
    expect(findMatches(d, 'aa', false)).toHaveLength(2);
  });
});
