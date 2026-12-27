import { describe, expect, test } from 'bun:test';
import {
  cronTimeOfDay,
  defaultRunAt,
  describeCron,
  formatTimeOfDay,
  isFutureRunAt,
  sameCronDays,
  withCronTimeOfDay,
} from './triggers-format';

describe('time of day on a daily or weekly cron', () => {
  test('reads the hour and minute of a daily, weekday or weekly cron', () => {
    expect(cronTimeOfDay('0 0 9 * * *')).toEqual({ hour: 9, minute: 0 });
    expect(cronTimeOfDay('0 30 14 * * 1-5')).toEqual({ hour: 14, minute: 30 });
    expect(cronTimeOfDay('0 5 7 * * 1')).toEqual({ hour: 7, minute: 5 });
  });

  test('has none for an interval, an hourly cron, a day of month or an out-of-range field', () => {
    expect(cronTimeOfDay('0 */15 * * * *')).toBeNull();
    expect(cronTimeOfDay('0 0 * * * *')).toBeNull();
    expect(cronTimeOfDay('0 0 9 1 * *')).toBeNull();
    expect(cronTimeOfDay('0 0 9 * * ')).toBeNull();
    expect(cronTimeOfDay('0 60 9 * * *')).toBeNull();
    expect(cronTimeOfDay('0 0 24 * * *')).toBeNull();
    expect(cronTimeOfDay('15 0 9 * * *')).toBeNull();
  });

  test('moves the time and keeps the days', () => {
    expect(withCronTimeOfDay('0 0 9 * * 1-5', { hour: 18, minute: 45 })).toBe('0 45 18 * * 1-5');
    expect(withCronTimeOfDay('0 */5 * * * *', { hour: 18, minute: 45 })).toBe('0 */5 * * * *');
  });

  test('compares the days only', () => {
    expect(sameCronDays('0 0 9 * * 1-5', '0 30 17 * * 1-5')).toBe(true);
    expect(sameCronDays('0 0 9 * * *', '0 0 9 * * 1')).toBe(false);
    expect(sameCronDays('0 0 * * * *', '0 0 * * * *')).toBe(false);
  });

  test('describes a preset at another time with its own label', () => {
    expect(describeCron('0 0 9 * * *')).toBe('Daily at 9:00');
    expect(describeCron('0 30 14 * * *')).toBe('Daily at 14:30');
    expect(describeCron('0 5 8 * * 1-5')).toBe('Weekdays at 8:05');
    expect(describeCron('0 0 18 * * 1')).toBe('Mondays at 18:00');
    expect(describeCron('0 0 18 * * 2')).toBe('0 0 18 * * 2');
    expect(describeCron('0 */15 * * * *')).toBe('Every 15 minutes');
    expect(describeCron(null)).toBe('Custom schedule');
  });

  test('formats the 24-hour time', () => {
    expect(formatTimeOfDay({ hour: 0, minute: 7 })).toBe('0:07');
  });
});

describe('one-off run time', () => {
  const now = Date.UTC(2026, 0, 1, 10, 2, 30);

  test('defaults to an hour ahead, rounded up to 5 minutes', () => {
    expect(defaultRunAt(now).toISOString()).toBe('2026-01-01T11:05:00.000Z');
    expect(defaultRunAt(Date.UTC(2026, 0, 1, 10, 0, 0)).toISOString()).toBe('2026-01-01T11:00:00.000Z');
  });

  test('accepts only a time at least a minute ahead', () => {
    expect(isFutureRunAt(new Date(now + 2 * 60_000).toISOString(), now)).toBe(true);
    expect(isFutureRunAt(new Date(now + 30_000).toISOString(), now)).toBe(false);
    expect(isFutureRunAt(new Date(now - 60_000).toISOString(), now)).toBe(false);
    expect(isFutureRunAt('not a date', now)).toBe(false);
    expect(isFutureRunAt(null, now)).toBe(false);
  });
});
