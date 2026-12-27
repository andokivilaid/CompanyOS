import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';

import { DEFAULT_MAINTENANCE, maintenanceSetting, readMaintenance } from './maintenance-setting';

// The notice scripts/ci-rollout-notice.ts raises, with updatedAt stamped at the write.
const RAISED_AT = '2026-12-07T19:16:14.527Z';
const raisedMs = Date.parse(RAISED_AT);
const LIFETIME_MS = 3 * 3_600_000;
const ROLLOUT = {
  ...DEFAULT_MAINTENANCE,
  level: 'critical',
  title: 'Release in progress',
  message: 'Deploying v0.0.0 — Kortix may be briefly unavailable.',
  updatedAt: RAISED_AT,
};

// Seed the cached row at the current fake time, so the read serves it without a database.
function storedAt(nowMs: number, value: object): void {
  setSystemTime(nowMs);
  maintenanceSetting.__setForTests(value);
}

afterEach(() => setSystemTime());

describe('GET /v1/system/maintenance payload', () => {
  test('serves a fresh rollout notice', () => {
    storedAt(raisedMs + 10 * 60_000, ROLLOUT);
    expect(readMaintenance()).toEqual(ROLLOUT);
  });

  test('serves normal operation once the rollout notice outlives its lifetime, also from the cache', () => {
    storedAt(raisedMs + LIFETIME_MS - 1_000, ROLLOUT);
    expect(readMaintenance().level).toBe('critical');
    setSystemTime(raisedMs + LIFETIME_MS + 1);
    expect(readMaintenance()).toEqual({ ...DEFAULT_MAINTENANCE, updatedAt: RAISED_AT });
  });

  test('never expires a manual critical or blocking incident', () => {
    const incident = { ...ROLLOUT, title: 'Database incident' };
    storedAt(raisedMs + 30 * 24 * 3_600_000, incident);
    expect(readMaintenance()).toEqual(incident);
    const lockdown = { ...ROLLOUT, level: 'blocking' };
    storedAt(raisedMs + 30 * 24 * 3_600_000, lockdown);
    expect(readMaintenance()).toEqual(lockdown);
  });
});
