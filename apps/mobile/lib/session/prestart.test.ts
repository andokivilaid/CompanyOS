import { describe, expect, test } from 'bun:test';

import { PRESTART_MAX_AGE_MS, usablePrestart, type Prestart } from './prestart';

const now = 1_800_000_000_000;
const start = Promise.resolve('answer');
const prestart = (sessionId: string, at: number): Prestart<string> => ({ sessionId, at, start });

describe('usablePrestart', () => {
  test('the tap\'s /start for the same session is reused', () => {
    expect(usablePrestart(prestart('s-1', now - 100), 's-1', now)).toBe(start);
  });

  test('another session sends its own /start', () => {
    expect(usablePrestart(prestart('s-1', now), 's-2', now)).toBeNull();
  });

  test('none, or one older than the limit, sends a fresh /start', () => {
    expect(usablePrestart(null, 's-1', now)).toBeNull();
    expect(usablePrestart(prestart('s-1', now - PRESTART_MAX_AGE_MS - 1), 's-1', now)).toBeNull();
  });
});
