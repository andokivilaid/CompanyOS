import { describe, expect, test } from 'bun:test';
import { matchesFacets, NO_FACETS } from './review-filter-menu';
import type { ReviewItem } from './types';

const change = (risk: string, detail: Record<string, unknown>) =>
  ({ id: `cr:${Math.random()}`, kind: 'change', risk, detail }) as unknown as ReviewItem;
const question = { id: 'q:1', kind: 'decision', risk: 'high', detail: {} } as unknown as ReviewItem;

const conflictPdf = change('high', { blocked: { code: 'conflict', count: 1 }, ready: false, fileKinds: ['pdf'] });
const readyCode = change('low', { blocked: null, ready: true, fileKinds: ['code', 'config'] });
const unrated = change('medium', {});

describe('review filter', () => {
  test('no facets keeps everything', () => {
    for (const i of [conflictPdf, readyCode, unrated, question]) expect(matchesFacets(i, NO_FACETS)).toBe(true);
  });

  test('values inside one facet widen; facets narrow each other', () => {
    const f = { risk: ['high', 'low'] as const, state: ['conflict'] as const, output: [] };
    expect(matchesFacets(conflictPdf, { ...f, risk: [...f.risk], state: [...f.state] })).toBe(true);
    expect(matchesFacets(readyCode, { ...f, risk: [...f.risk], state: [...f.state] })).toBe(false);
  });

  test('state and output match only rated changes', () => {
    expect(matchesFacets(question, { ...NO_FACETS, state: ['conflict'] })).toBe(false);
    expect(matchesFacets(unrated, { ...NO_FACETS, output: ['doc'] })).toBe(false);
    expect(matchesFacets(readyCode, { ...NO_FACETS, state: ['ready'], output: ['config'] })).toBe(true);
  });
});

test('submitted work matches each attached file type once per filter', () => {
  const output = { kind: 'output', detail: { work: { files: [{ path: 'pitch.PPTX' }, { path: 'demo.html' }] } } } as unknown as ReviewItem;
  expect(matchesFacets(output, { ...NO_FACETS, output: ['slides'] })).toBe(true);
  expect(matchesFacets(output, { ...NO_FACETS, output: ['web'] })).toBe(true);
  expect(matchesFacets(output, { ...NO_FACETS, output: ['video'] })).toBe(false);
});
