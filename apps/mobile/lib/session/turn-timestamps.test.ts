import { describe, expect, test } from 'bun:test';

import {
  formatTurnTimestamp,
  shouldShowTurnTimestamp,
  TURN_TIMESTAMP_GAP_MS,
} from './turn-timestamps';

/** Local-time epoch helper so calendar-day tests stay independent of host timezone. */
function localMs(year: number, monthIndex: number, day: number, hour: number, minute: number, second = 0): number {
  return new Date(year, monthIndex, day, hour, minute, second, 0).getTime();
}

describe('shouldShowTurnTimestamp', () => {
  test('shows on the first turn with a valid timestamp', () => {
    const t0 = localMs(2026, 11, 21, 19, 44);
    expect(shouldShowTurnTimestamp(t0, null)).toBe(true);
  });

  test('suppresses when gap is strictly under 30 minutes on the same calendar day', () => {
    const t0 = localMs(2026, 11, 21, 19, 0);
    expect(shouldShowTurnTimestamp(t0 + 5 * 60_000, t0)).toBe(false);
    expect(shouldShowTurnTimestamp(t0 + TURN_TIMESTAMP_GAP_MS - 1, t0)).toBe(false);
  });

  test('shows when gap is at least 30 minutes on the same calendar day', () => {
    const t0 = localMs(2026, 11, 21, 19, 0);
    expect(shouldShowTurnTimestamp(t0 + TURN_TIMESTAMP_GAP_MS, t0)).toBe(true);
    expect(shouldShowTurnTimestamp(t0 + 45 * 60_000, t0)).toBe(true);
  });

  test('shows across midnight calendar day rollover even when elapsed gap is only 2 minutes', () => {
    const beforeMidnight = localMs(2026, 11, 21, 23, 59);
    const afterMidnight = localMs(2026, 11, 22, 0, 1);
    expect(afterMidnight - beforeMidnight).toBe(2 * 60_000);
    expect(shouldShowTurnTimestamp(afterMidnight, beforeMidnight)).toBe(true);
  });

  test('handles null, zero, negative, and NaN timestamps safely', () => {
    const valid = localMs(2026, 11, 21, 19, 44);
    expect(shouldShowTurnTimestamp(null, null)).toBe(false);
    expect(shouldShowTurnTimestamp(null, valid)).toBe(false);
    expect(shouldShowTurnTimestamp(0, null)).toBe(false);
    expect(shouldShowTurnTimestamp(-1_000, null)).toBe(false);
    expect(shouldShowTurnTimestamp(Number.NaN, valid)).toBe(false);
    expect(shouldShowTurnTimestamp(Number.POSITIVE_INFINITY, valid)).toBe(false);
    // Valid current after an invalid previous treats current as the first valid turn.
    expect(shouldShowTurnTimestamp(valid, 0)).toBe(true);
    expect(shouldShowTurnTimestamp(valid, Number.NaN)).toBe(true);
  });
});

describe('formatTurnTimestamp', () => {
  // Reference "now": Wednesday, Dec 23, 2026 at 8:00 PM local time.
  const NOW = localMs(2026, 11, 23, 20, 0);

  test('formats Today in 12-hour English locale with spoken accessibility label', () => {
    const ts = localMs(2026, 11, 23, 19, 44);
    const result = formatTurnTimestamp(ts, { nowMs: NOW, locale: 'en-US' });
    expect(result.display).toBe('Today 7:44 PM');
    expect(result.accessibilityLabel).toContain('December 23, 2026');
    expect(result.accessibilityLabel).toContain('7:44 PM');
  });

  test('formats Yesterday in 12-hour English locale', () => {
    const ts = localMs(2026, 11, 22, 9, 15);
    const result = formatTurnTimestamp(ts, { nowMs: NOW, locale: 'en-US' });
    expect(result.display).toBe('Yesterday 9:15 AM');
    expect(result.accessibilityLabel).toContain('December 22, 2026');
    expect(result.accessibilityLabel).toContain('9:15 AM');
  });

  test('formats dates within the last 6 days as Weekday + time', () => {
    // 2 days before Wed Dec 23, 2026 → Monday Dec 21, 2026 at 11:11 PM.
    const monday = localMs(2026, 11, 21, 23, 11);
    const resMonday = formatTurnTimestamp(monday, { nowMs: NOW, locale: 'en-US' });
    expect(resMonday.display).toBe('Monday 11:11 PM');
    expect(resMonday.accessibilityLabel).toContain('Monday');
    expect(resMonday.accessibilityLabel).toContain('11:11 PM');

    // Boundary: 6 days before Wed Dec 23, 2026 → Thursday Dec 17, 2026 at 8:05 AM.
    const sixDaysAgo = localMs(2026, 11, 17, 8, 5);
    const resSixDays = formatTurnTimestamp(sixDaysAgo, { nowMs: NOW, locale: 'en-US' });
    expect(resSixDays.display).toBe('Thursday 8:05 AM');
  });

  test('formats older same-year dates (7+ days ago) with month, day, and time (no year)', () => {
    // 9 days before Wed Dec 23, 2026 → Dec 14, 2026 at 11:12 PM.
    const ts = localMs(2026, 11, 14, 23, 12);
    const us = formatTurnTimestamp(ts, { nowMs: NOW, locale: 'en-US' });
    expect(us.display).toBe('Dec 14, 11:12 PM');
    expect(us.display).not.toContain('2026');

    const gb = formatTurnTimestamp(ts, { nowMs: NOW, locale: 'en-GB' });
    expect(gb.display).toBe('14 Dec, 23:12');
    expect(gb.display).not.toContain('2026');
  });

  test('formats older prior-year dates with year and time', () => {
    const ts = localMs(2025, 11, 14, 23, 12);
    const us = formatTurnTimestamp(ts, { nowMs: NOW, locale: 'en-US' });
    expect(us.display).toBe('Dec 14, 2025, 11:12 PM');
    expect(us.accessibilityLabel).toContain('2025');

    const gb = formatTurnTimestamp(ts, { nowMs: NOW, locale: 'en-GB' });
    expect(gb.display).toBe('14 Dec 2025, 23:12');
  });

  test('respects 24-hour locales (de-DE and fr-FR)', () => {
    const todayTs = localMs(2026, 11, 23, 19, 44);
    const yesterdayTs = localMs(2026, 11, 22, 9, 15);
    const mondayTs = localMs(2026, 11, 21, 23, 11);
    const olderSameYearTs = localMs(2026, 11, 14, 23, 12);
    const priorYearTs = localMs(2025, 11, 14, 23, 12);

    const deToday = formatTurnTimestamp(todayTs, { nowMs: NOW, locale: 'de-DE' });
    expect(deToday.display).toBe('Heute 19:44');
    expect(deToday.display).not.toMatch(/AM|PM/i);
    expect(formatTurnTimestamp(yesterdayTs, { nowMs: NOW, locale: 'de-DE' }).display).toBe('Gestern 09:15');
    expect(formatTurnTimestamp(mondayTs, { nowMs: NOW, locale: 'de-DE' }).display).toBe('Montag 23:11');
    expect(formatTurnTimestamp(olderSameYearTs, { nowMs: NOW, locale: 'de-DE' }).display).toBe('14. Dez., 23:12');
    expect(formatTurnTimestamp(priorYearTs, { nowMs: NOW, locale: 'de-DE' }).display).toBe('14. Dez. 2025, 23:12');

    const frToday = formatTurnTimestamp(todayTs, { nowMs: NOW, locale: 'fr-FR' });
    expect(frToday.display).toMatch(/^Aujourd[’']hui 19:44$/);
    expect(frToday.display).not.toMatch(/AM|PM/i);
    expect(formatTurnTimestamp(yesterdayTs, { nowMs: NOW, locale: 'fr-FR' }).display).toBe('Hier 09:15');
    expect(formatTurnTimestamp(mondayTs, { nowMs: NOW, locale: 'fr-FR' }).display).toBe('Lundi 23:11');
    expect(formatTurnTimestamp(olderSameYearTs, { nowMs: NOW, locale: 'fr-FR' }).display).toBe('14 déc., 23:12');
    expect(formatTurnTimestamp(priorYearTs, { nowMs: NOW, locale: 'fr-FR' }).display).toBe('14 déc. 2025, 23:12');
  });

  test('returns empty labels for invalid timestamps', () => {
    expect(formatTurnTimestamp(Number.NaN, { nowMs: NOW, locale: 'en-US' })).toEqual({
      display: '',
      accessibilityLabel: '',
    });
    expect(formatTurnTimestamp(0, { nowMs: NOW, locale: 'en-US' })).toEqual({
      display: '',
      accessibilityLabel: '',
    });
    expect(formatTurnTimestamp(-500, { nowMs: NOW, locale: 'en-US' })).toEqual({
      display: '',
      accessibilityLabel: '',
    });
    expect(formatTurnTimestamp(Number.POSITIVE_INFINITY, { nowMs: NOW, locale: 'en-US' })).toEqual({
      display: '',
      accessibilityLabel: '',
    });
  });
});
