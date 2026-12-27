import { describe, expect, test } from 'bun:test';

import { TRANSCRIPT_LOAD_TIMEOUT_MS, transcriptPlaceholder } from './transcript-placeholder';

const base = { turnCount: 0, logAnswered: false, runtimeAnswered: false, freshness: 'loading', waitedMs: 0 };

describe('transcriptPlaceholder', () => {
  test('a thread with turns shows them, nothing else', () => {
    expect(transcriptPlaceholder({ ...base, turnCount: 3, freshness: 'error', waitedMs: 60_000 })).toBe('none');
  });

  test('no turns and no answer yet is loading, not the empty-chat hero', () => {
    expect(transcriptPlaceholder(base)).toBe('loading');
  });

  test('an answered, empty read is a real empty chat', () => {
    expect(transcriptPlaceholder({ ...base, logAnswered: true })).toBe('none');
    expect(transcriptPlaceholder({ ...base, runtimeAnswered: true })).toBe('none');
  });

  test('a failed read offers Try again', () => {
    expect(transcriptPlaceholder({ ...base, freshness: 'error' })).toBe('error');
  });

  test('a read that never answers offers Try again after the timeout', () => {
    expect(transcriptPlaceholder({ ...base, waitedMs: TRANSCRIPT_LOAD_TIMEOUT_MS - 1 })).toBe('loading');
    expect(transcriptPlaceholder({ ...base, waitedMs: TRANSCRIPT_LOAD_TIMEOUT_MS })).toBe('slow');
  });
});
