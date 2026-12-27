import { describe, expect, test } from 'bun:test';

import { insertMention, mentionAt } from './mentions.ts';

describe('the @word under the cursor', () => {
  test('starts a word, and ends at the cursor', () => {
    expect(mentionAt('look at @src/ap', 15)).toEqual({ start: 8, query: 'src/ap' });
    expect(mentionAt('@', 1)).toEqual({ start: 0, query: '' });
    expect(mentionAt('mail me@example.com', 19)).toBeNull();
    expect(mentionAt('look at @src then', 17)).toBeNull();
  });

  test('a pick replaces the word with @path and a space, cursor after it', () => {
    expect(insertMention('look at @src/ap why', { start: 8, query: 'src/ap' }, 'src/app.ts')).toEqual({
      text: 'look at @src/app.ts why',
      cursor: 20,
    });
    expect(insertMention('@', { start: 0, query: '' }, 'README.md')).toEqual({ text: '@README.md ', cursor: 11 });
    expect(insertMention('@', { start: 0, query: '' }, 'src/')).toEqual({ text: '@src/', cursor: 5 });
  });
});
