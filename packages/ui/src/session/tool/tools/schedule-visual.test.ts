import { describe, expect, test } from 'bun:test';
import { nextWeeklyRun, parseWeeklyCron } from './schedule-visual';

describe('parseWeeklyCron', () => {
  test('a weekday cron reads as Mon–Fri at its time', () => {
    const schedule = parseWeeklyCron('0 9 * * 1-5');
    expect(schedule).not.toBeNull();
    expect(schedule!.hour).toBe(9);
    expect(schedule!.minute).toBe(0);
    expect([...schedule!.days].sort()).toEqual([1, 2, 3, 4, 5]);
  });

  test('a 6-field cron drops its seconds, and 7 is Sunday', () => {
    const schedule = parseWeeklyCron('0 30 7 * * 0,7,3');
    expect(schedule!.hour).toBe(7);
    expect(schedule!.minute).toBe(30);
    expect([...schedule!.days].sort()).toEqual([0, 3]);
  });

  test('a cron the strip cannot draw exactly is null', () => {
    expect(parseWeeklyCron('*/15 * * * *')).toBeNull();
    expect(parseWeeklyCron('0 9 15 * *')).toBeNull();
    expect(parseWeeklyCron('0 25 * * *')).toBeNull();
    expect(parseWeeklyCron('0 9 * * MON')).toBeNull();
    expect(parseWeeklyCron('0 9 * *')).toBeNull();
  });
});

describe('nextWeeklyRun', () => {
  test('the next run day after now, in UTC', () => {
    const schedule = parseWeeklyCron('0 9 * * 1-5')!;
    // Friday 2026-12-04 10:00 UTC: today's 09:00 has passed, so Monday 09:00.
    const next = nextWeeklyRun(schedule, new Date('2026-12-04T10:00:00Z'));
    expect(next?.toISOString()).toBe('2026-12-07T09:00:00.000Z');
  });

  test('a run later today is today', () => {
    const schedule = parseWeeklyCron('0 9 * * 1-5')!;
    const next = nextWeeklyRun(schedule, new Date('2026-12-07T08:00:00Z'));
    expect(next?.toISOString()).toBe('2026-12-07T09:00:00.000Z');
  });

  test('another time zone has no computed next run', () => {
    expect(nextWeeklyRun(parseWeeklyCron('0 9 * * *', 'Europe/Berlin')!, new Date())).toBeNull();
  });
});
