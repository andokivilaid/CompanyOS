import { describe, expect, test } from 'bun:test';

import { MAX_CONSUMED_DICTATION, rememberConsumedClip } from './composer-draft-store';

describe('rememberConsumedClip', () => {
  test('adds the newest mark', () => {
    expect(rememberConsumedClip({ a: true }, 'b')).toEqual({ a: true, b: true });
  });

  test('keeps at most the newest MAX_CONSUMED_DICTATION marks, oldest dropped first', () => {
    let consumed: Record<string, true> = {};
    for (let i = 0; i < MAX_CONSUMED_DICTATION + 20; i++) consumed = rememberConsumedClip(consumed, `clip-${i}`);
    const uris = Object.keys(consumed);
    expect(uris).toHaveLength(MAX_CONSUMED_DICTATION);
    expect(uris[0]).toBe('clip-20');
    expect(uris.at(-1)).toBe(`clip-${MAX_CONSUMED_DICTATION + 19}`);
  });

  test('a repeated mark moves to newest instead of duplicating', () => {
    const consumed = rememberConsumedClip({ a: true, b: true, c: true }, 'a', 3);
    expect(Object.keys(consumed)).toEqual(['b', 'c', 'a']);
    expect(Object.keys(rememberConsumedClip(consumed, 'd', 3))).toEqual(['c', 'a', 'd']);
  });
});
