import { describe, expect, test } from 'bun:test';

import {
  OFFLINE_PROBE_INTERVAL_MS,
  ONLINE_PROBE_INTERVAL_MS,
  RECHECK_MIN_GAP_MS,
  canRecheck,
  isNetworkFailure,
  nextFailureCount,
  nextProbeDelay,
  shouldShowOffline,
} from './probe-policy';

describe('probe policy', () => {
  test('interval values', () => {
    expect(ONLINE_PROBE_INTERVAL_MS).toBe(60_000);
    expect(OFFLINE_PROBE_INTERVAL_MS).toBe(10_000);
  });

  test('a successful probe waits the online interval', () => {
    expect(nextProbeDelay(true, 0)).toBe(60_000);
  });

  test('a failed probe re-checks after the offline interval', () => {
    expect(nextProbeDelay(false, 1)).toBe(10_000);
    expect(nextProbeDelay(false, 2)).toBe(10_000);
    expect(nextProbeDelay(false, 30)).toBe(10_000);
  });

  test('success resets the failure count; failure increments it', () => {
    expect(nextFailureCount(5, true)).toBe(0);
    expect(nextFailureCount(0, false)).toBe(1);
    expect(nextFailureCount(1, false)).toBe(2);
  });

  test('the banner shows only after two consecutive failures', () => {
    expect(shouldShowOffline(0)).toBe(false);
    expect(shouldShowOffline(1)).toBe(false);
    expect(shouldShowOffline(2)).toBe(true);
    expect(shouldShowOffline(7)).toBe(true);
  });
});

describe('recheck after a failed request', () => {
  test('isNetworkFailure: no HTTP status means the server was not reached', () => {
    expect(isNetworkFailure(Object.assign(new Error('Network request failed'), { name: 'TypeError' }))).toBe(true);
    expect(isNetworkFailure(Object.assign(new Error('timed out'), { code: 'TIMEOUT' }))).toBe(true);
  });

  test('isNetworkFailure: a response, a cancel or a database error is not a network failure', () => {
    expect(isNetworkFailure(Object.assign(new Error('nope'), { status: 500 }))).toBe(false);
    expect(isNetworkFailure(Object.assign(new Error('nope'), { status: 401 }))).toBe(false);
    expect(isNetworkFailure(Object.assign(new Error('aborted'), { name: 'AbortError' }))).toBe(false);
    expect(isNetworkFailure(Object.assign(new Error('db'), { code: 'PGRST116' }))).toBe(false);
    expect(isNetworkFailure(null)).toBe(false);
    expect(isNetworkFailure('offline')).toBe(false);
  });

  test('canRecheck: one probe per burst, never two at once', () => {
    expect(canRecheck(10_000, null, false)).toBe(true);
    expect(canRecheck(10_000, 9_000, false)).toBe(false);
    expect(canRecheck(10_000, 10_000 - RECHECK_MIN_GAP_MS, false)).toBe(true);
    expect(canRecheck(10_000, null, true)).toBe(false);
  });
});
