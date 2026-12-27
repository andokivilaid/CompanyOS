import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';

import { isRolloutNotice, isStaleRolloutNotice, ROLLOUT_NOTICE_MAX_AGE_MS } from './rollout-notice';

const RAISED_AT = '2026-12-07T19:16:14.527Z';
const raisedMs = Date.parse(RAISED_AT);
const rollout = { level: 'critical', title: 'Release in progress', updatedAt: RAISED_AT };

afterEach(() => setSystemTime());

describe('rollout notice', () => {
  test('is the critical notice with the CI rollout title only', () => {
    expect(isRolloutNotice(rollout)).toBe(true);
    expect(isRolloutNotice({ ...rollout, level: 'blocking' })).toBe(false);
    expect(isRolloutNotice({ ...rollout, title: 'Database incident' })).toBe(false);
  });

  test('is fresh up to its lifetime and stale after it', () => {
    setSystemTime(raisedMs + ROLLOUT_NOTICE_MAX_AGE_MS);
    expect(isStaleRolloutNotice(rollout)).toBe(false);
    setSystemTime(raisedMs + ROLLOUT_NOTICE_MAX_AGE_MS + 1);
    expect(isStaleRolloutNotice(rollout)).toBe(true);
  });

  test('never expires a manual incident, however old', () => {
    setSystemTime(raisedMs + 30 * 24 * 3_600_000);
    expect(isStaleRolloutNotice({ ...rollout, title: 'Database incident' })).toBe(false);
    expect(isStaleRolloutNotice({ ...rollout, level: 'blocking' })).toBe(false);
    expect(isStaleRolloutNotice({ ...rollout, level: 'warning' })).toBe(false);
  });

  test('keeps a rollout whose age is unknown or in the future', () => {
    setSystemTime(raisedMs + 30 * 24 * 3_600_000);
    expect(isStaleRolloutNotice({ ...rollout, updatedAt: 'not-a-date' })).toBe(false);
    expect(isStaleRolloutNotice({ ...rollout, updatedAt: undefined })).toBe(false);
    setSystemTime(raisedMs - 60_000);
    expect(isStaleRolloutNotice(rollout)).toBe(false);
  });
});
