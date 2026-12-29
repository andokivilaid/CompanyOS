import { describe, expect, test } from 'bun:test';

import { elapsedWords, planPlace } from './work-progress';

describe('elapsedWords', () => {
  test('two parts at most, and no zero part', () => {
    expect([0, 24_900, 60_000, 80_000, 134_000, 3_600_000, 3_840_000].map(elapsedWords)).toEqual(['0s', '24s', '1m', '1m 20s', '2m 14s', '1h', '1h 4m']);
    expect(elapsedWords(-5_000)).toBe('0s');
  });
});

describe('planPlace', () => {
  const step = (title: string, status: 'pending' | 'in_progress' | 'completed') => ({ title, status });

  test('the step in progress, its place and what follows it', () => {
    expect(planPlace([step('Read', 'completed'), step('Check', 'in_progress'), step('Write', 'pending')])).toEqual({ current: 'Check', number: 2, total: 3 });
  });

  test('between two steps the next one to do stands in', () => {
    expect(planPlace([step('Read', 'completed'), step('Check', 'pending')])).toEqual({ current: 'Check', number: 2, total: 2 });
  });

  test('no plan, or a plan that is done, has no place', () => {
    expect(planPlace(undefined)).toBeNull();
    expect(planPlace([])).toBeNull();
    expect(planPlace([step('Read', 'completed')])).toBeNull();
  });
});
