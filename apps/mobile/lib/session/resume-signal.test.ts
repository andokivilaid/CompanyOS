import { describe, expect, test } from 'bun:test';

import { RESUME_RECONNECT_AFTER_MS, resumeSignals } from './resume-signal';

describe('resumeSignals', () => {
  test('a quick glance away keeps the stream', () => {
    expect(resumeSignals(1_000, 1_000 + RESUME_RECONNECT_AFTER_MS - 1)).toEqual(['visible']);
  });

  test('a longer stay in the background re-reads and reconnects at once', () => {
    expect(resumeSignals(1_000, 1_000 + RESUME_RECONNECT_AFTER_MS)).toEqual(['visible', 'retry']);
  });

  test('no background time recorded (first activation) keeps the SDK rule', () => {
    expect(resumeSignals(null, 50_000)).toEqual(['visible']);
  });
});
