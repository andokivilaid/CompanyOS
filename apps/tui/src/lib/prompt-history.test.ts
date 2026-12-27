import { describe, expect, test } from 'bun:test';

import { createHistoryCursor, historyEntries } from './prompt-history.ts';

describe('the entries', () => {
  test('a repeat of the prompt before is one entry; blank prompts are none', () => {
    expect(historyEntries(['one', 'one', ' ', 'two', 'one'])).toEqual(['one', 'two', 'one']);
  });
});

describe('walking the history (OpenCode rules)', () => {
  test('up from the draft recalls newest first; down walks back and returns the draft', () => {
    const cursor = createHistoryCursor(['first', 'second']);
    expect(cursor.move(-1, 'half typed')).toBe('second');
    expect(cursor.move(-1, 'second')).toBe('first');
    expect(cursor.move(-1, 'first')).toBeUndefined();
    expect(cursor.move(1, 'first')).toBe('second');
    expect(cursor.move(1, 'second')).toBe('half typed');
    expect(cursor.move(1, 'half typed')).toBeUndefined();
  });

  test('an edited recalled prompt stops the walk, so the edit is never lost', () => {
    const cursor = createHistoryCursor(['first', 'second']);
    expect(cursor.move(-1, '')).toBe('second');
    expect(cursor.move(-1, 'second, edited')).toBeUndefined();
  });

  test('empty history is inert', () => {
    expect(createHistoryCursor([]).move(-1, '')).toBeUndefined();
  });
});
