'use client';

/**
 * The picture of a schedule in a `kortix_schedules` card: the seven days of
 * the week with the run days filled, the run time, and when it fires next.
 * A schedule read as text ("0 9 * * 1-5", "Mon–Fri, 09:00 UTC") makes the
 * reader rebuild the week in their head; the strip shows it.
 *
 * Only a cron the strip can draw exactly gets one: a fixed minute and hour,
 * any day of the month and month, and a day-of-week list. Anything else
 * (every 1h, the 15th of each month) keeps the card's text rows alone.
 */

import { useLocale, useTranslations } from '../../../i18n';
import { cn } from '../../../lib/utils';

export interface WeeklyCron {
  minute: number;
  hour: number;
  /** Run days, 0 = Sunday … 6 = Saturday. */
  days: ReadonlySet<number>;
  timezone: string;
}

function parseField(field: string, min: number, max: number): number[] | null {
  if (field === '*') return Array.from({ length: max - min + 1 }, (_, i) => min + i);
  const out: number[] = [];
  for (const part of field.split(',')) {
    const range = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!range) return null;
    const from = Number(range[1]);
    const to = range[2] === undefined ? from : Number(range[2]);
    if (from < min || to > max || from > to) return null;
    for (let value = from; value <= to; value++) out.push(value);
  }
  return out;
}

/**
 * A 5-field cron (`m h dom mon dow`) or a 6-field one with seconds first, read
 * as "these days at this time". Null when the strip cannot draw it exactly.
 */
export function parseWeeklyCron(cron: string, timezone = 'UTC'): WeeklyCron | null {
  const fields = cron.trim().split(/\s+/);
  const [minute, hour, dom, month, dow] = fields.length === 6 ? fields.slice(1) : fields;
  if (fields.length !== 5 && fields.length !== 6) return null;
  if (dom !== '*' || month !== '*') return null;
  if (!/^\d+$/.test(minute ?? '') || !/^\d+$/.test(hour ?? '')) return null;
  const m = Number(minute);
  const h = Number(hour);
  if (m > 59 || h > 23) return null;
  // 7 is Sunday too in most cron dialects.
  const days = parseField(dow ?? '', 0, 7);
  if (!days) return null;
  return { minute: m, hour: h, days: new Set(days.map((d) => d % 7)), timezone };
}

/** The next run after `now`, for a schedule in UTC. Null for another zone. */
export function nextWeeklyRun(schedule: WeeklyCron, now: Date): Date | null {
  if (schedule.timezone !== 'UTC') return null;
  for (let offset = 0; offset <= 7; offset++) {
    const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offset, schedule.hour, schedule.minute));
    if (day > now && schedule.days.has(day.getUTCDay())) return day;
  }
  return null;
}

const rtfAutoFormatters = new Map<string, Intl.RelativeTimeFormat>();
function getRtfAuto(locale: string): Intl.RelativeTimeFormat {
  let formatter = rtfAutoFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
    rtfAutoFormatters.set(locale, formatter);
  }
  return formatter;
}

const utcWeekdayFormatters = new Map<string, Intl.DateTimeFormat>();
function getUtcWeekdayFormat(locale: string, weekday: 'narrow' | 'short' | 'long'): Intl.DateTimeFormat {
  const key = `${locale}\u0000${weekday}`;
  let formatter = utcWeekdayFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, { weekday, timeZone: 'UTC' });
    utcWeekdayFormatters.set(key, formatter);
  }
  return formatter;
}

const utcFullDateTimeFormatters = new Map<string, Intl.DateTimeFormat>();
function getUtcFullDateTimeFormat(locale: string): Intl.DateTimeFormat {
  let formatter = utcFullDateTimeFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, { dateStyle: 'full', timeStyle: 'short', timeZone: 'UTC' });
    utcFullDateTimeFormatters.set(locale, formatter);
  }
  return formatter;
}

/** "in 14 hours", "tomorrow": the largest whole unit, as the locale says it. */
function relative(locale: string, target: Date, now: Date): string {
  const minutes = Math.round((target.getTime() - now.getTime()) / 60_000);
  const format = getRtfAuto(locale);
  if (minutes < 60) return format.format(minutes, 'minute');
  if (minutes < 48 * 60) return format.format(Math.round(minutes / 60), 'hour');
  return format.format(Math.round(minutes / 1440), 'day');
}

// Monday first: a work week reads as one block on the left.
const WEEK = [1, 2, 3, 4, 5, 6, 0];

export function WeekStrip({ schedule, now = new Date() }: { schedule: WeeklyCron; now?: Date }) {
  const locale = useLocale();
  const t = useTranslations('tools.kortixAction');
  // 2024-01-07 was a Sunday: day `d` of the week is the 7th + d.
  const dayName = (d: number, weekday: 'narrow' | 'long') =>
    getUtcWeekdayFormat(locale, weekday).format(new Date(Date.UTC(2024, 0, 7 + d)));
  const time = `${String(schedule.hour).padStart(2, '0')}:${String(schedule.minute).padStart(2, '0')}`;
  const next = nextWeeklyRun(schedule, now);

  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-2 py-2">
      <ol className="flex items-center gap-1" aria-label={WEEK.filter((d) => schedule.days.has(d)).map((d) => dayName(d, 'long')).join(', ')}>
        {WEEK.map((d) => {
          const on = schedule.days.has(d);
          return (
            <li
              key={d}
              aria-hidden
              title={dayName(d, 'long')}
              className={cn(
                'flex size-6 items-center justify-center rounded-lg text-xs font-medium',
                on ? 'bg-foreground text-background' : 'bg-muted text-muted-foreground',
              )}
            >
              {dayName(d, 'narrow')}
            </li>
          );
        })}
      </ol>
      <div className="flex min-w-0 items-baseline gap-1.5">
        <span className="text-foreground text-base font-medium tabular-nums">{time}</span>
        <span className="text-muted-foreground text-xs">{schedule.timezone}</span>
      </div>
      {next && (
        <span
          className="text-muted-foreground min-w-0 truncate text-xs"
          title={getUtcFullDateTimeFormat(locale).format(next)}
        >
          {t('nextRun', {
            day: getUtcWeekdayFormat(locale, 'short').format(next),
            when: relative(locale, next, now),
          })}
        </span>
      )}
    </div>
  );
}
