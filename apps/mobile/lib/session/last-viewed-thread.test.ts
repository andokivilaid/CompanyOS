import { describe, expect, test } from 'bun:test';

import { RESTORE_THREAD_WINDOW_MS, sanitizeLastViewed, threadToRestore } from './last-viewed-thread';

const now = 1_800_000_000_000;

describe('threadToRestore', () => {
  test('a thread on screen within 30 minutes reopens', () => {
    expect(threadToRestore({ sessionId: 's-1', at: now - 60_000 }, now)).toBe('s-1');
    expect(threadToRestore({ sessionId: 's-1', at: now - RESTORE_THREAD_WINDOW_MS }, now)).toBe('s-1');
  });

  test('older than 30 minutes opens home', () => {
    expect(threadToRestore({ sessionId: 's-1', at: now - RESTORE_THREAD_WINDOW_MS - 1 }, now)).toBeNull();
  });

  test('home or a page last on screen opens home', () => {
    expect(threadToRestore({ sessionId: null, at: now }, now)).toBeNull();
  });

  test('no record, or a time in the future (clock change), opens home', () => {
    expect(threadToRestore(undefined, now)).toBeNull();
    expect(threadToRestore(null, now)).toBeNull();
    expect(threadToRestore({ sessionId: 's-1', at: now + 60_000 }, now)).toBeNull();
  });
});

describe('sanitizeLastViewed', () => {
  test('keeps well-formed entries and drops the rest', () => {
    expect(
      sanitizeLastViewed({
        a: { sessionId: 's-1', at: 1 },
        b: { sessionId: null, at: 2 },
        c: { sessionId: 3, at: 3 },
        d: { sessionId: 's-4' },
        e: null,
        f: { sessionId: 's-6', at: Number.NaN },
      })
    ).toEqual({ a: { sessionId: 's-1', at: 1 }, b: { sessionId: null, at: 2 } });
  });

  test('a value that is not a map reads as empty', () => {
    expect(sanitizeLastViewed(undefined)).toEqual({});
    expect(sanitizeLastViewed('x')).toEqual({});
    expect(sanitizeLastViewed([])).toEqual({});
  });
});
