import { describe, expect, test } from 'bun:test';

import { quickOptions } from '../../internal/lib/quick-options';

const ask = (question: Record<string, unknown>, more: Record<string, unknown>[] = []) =>
  ({ question: { questions: [{ header: 'Plan', question: 'Which plan?', options: [{ label: 'Team' }, { label: 'Free' }], ...question }, ...more] } }) as never;

describe('the answers a hover card offers', () => {
  test('one question with a short list: each answer is one press', () => {
    expect(quickOptions(ask({}))).toEqual(['Team', 'Free']);
  });

  test('a question that needs more than one press, or a look first, offers none', () => {
    expect(quickOptions(undefined)).toEqual([]);
    expect(quickOptions(ask({ multiple: true }))).toEqual([]);
    expect(quickOptions(ask({ options: [] }))).toEqual([]);
    expect(quickOptions(ask({ options: ['a', 'b', 'c', 'd', 'e'].map((label) => ({ label })) }))).toEqual([]);
    expect(quickOptions(ask({ options: [{ label: 'A', preview: '# A' }, { label: 'B' }] }))).toEqual([]);
    expect(quickOptions(ask({}, [{ header: 'Name', question: 'What name?', options: [] }]))).toEqual([]);
  });
});
