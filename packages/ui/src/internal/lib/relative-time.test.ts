import { expect, test } from 'bun:test';
import { formatDistance, formatDistanceStrict } from 'date-fns';
import { agoLocale, relativeTime, timeAgo } from './relative-time';
const now = Date.UTC(2026, 0, 15, 12);
test('relative-time adapters preserve narrow, long, zero and invalid labels', () => {
  expect(relativeTime(now - 120000, 'en', now)).toBe('2m ago');
  expect(relativeTime(now - 120000, 'en', now, { style: 'long', zero: 'minute' })).toBe(
    '2 minutes ago',
  );
  expect(relativeTime(now - 1000, 'en', now)).toBe('just now');
  expect(relativeTime(now - 1000, 'en', now, { zero: 'minute' })).toBe('this minute');
  expect(relativeTime('invalid', 'en', now)).toBe('');
  expect(relativeTime('invalid', 'en', now, { empty: '—' })).toBe('—');
  expect(relativeTime(now + 1000, 'en', now, { zero: 'minute' })).toBe('in 1m');
});

test('relative-time adapters preserve future countdown direction and style', () => {
  expect(relativeTime(now + 300000, 'en', now)).toBe('in 5m');
  expect(relativeTime(now + 86400000, 'en', now)).toBe('in 1d');
  expect(relativeTime(now + 300000, 'en', now, { style: 'long' })).toBe('in 5 minutes');
});

test('a date in another year states the year', () => {
  expect(relativeTime(Date.UTC(2025, 10, 3, 12), 'en', now)).toBe('Nov 3, 2025');
  expect(relativeTime(Date.UTC(2025, 10, 3, 12), 'de', now)).toBe('3. Nov. 2025');
  expect(relativeTime(Date.UTC(2026, 0, 3, 12), 'en', Date.UTC(2026, 5, 3, 12))).toBe('Jan 3');
});

test('timeAgo reads the age of a past event in every language', () => {
  const MINUTE = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
  const read = (locale: string) =>
    [10_000, 5 * MINUTE, 3 * HOUR, DAY, 9 * DAY].map((age) => timeAgo(now - age, locale, now).replace(/\s/g, ' '));
  expect(read('en')).toEqual(['just now', '5m ago', '3h ago', '1d ago', '9d ago']);
  expect(read('de')).toEqual(['jetzt', 'vor 5 Min.', 'vor 3 Std.', 'vor 1 Tag', 'vor 9 Tagen']);
  // The narrow French style is "-3 h", which reads as a number, not an age.
  expect(read('fr')).toEqual(['maintenant', 'il y a 5 min', 'il y a 3 h', 'il y a 1 j', 'il y a 9 j']);
  expect(timeAgo(new Date(now - 3 * HOUR).toISOString(), 'de', now)).toBe('vor 3 Std.');
});

test('timeAgo: a server clock ahead of this one reads as now, never "in 1m"', () => {
  expect(timeAgo(now + 5_000, 'en', now)).toBe('just now');
  expect(timeAgo(now + 5 * 60_000, 'de', now)).toBe('jetzt');
});

test('timeAgo: no usable time is an em dash', () => {
  expect([null, undefined, '', 'nope'].map((t) => timeAgo(t, 'de', now))).toEqual(['—', '—', '—', '—']);
});

test('agoLocale puts the same date-fns age into another language', () => {
  const SECOND = 1_000, MINUTE = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
  const strict = (age: number, locale: string) =>
    formatDistanceStrict(now - age, now, { addSuffix: true, locale: agoLocale(locale) });
  expect([0, 45 * SECOND, MINUTE, 23 * HOUR, DAY, 40 * DAY, 800 * DAY].map((age) => strict(age, 'de'))).toEqual([
    'jetzt', 'vor 45 Sekunden', 'vor 1 Minute', 'vor 23 Stunden', 'vor 1 Tag', 'vor 1 Monat', 'vor 2 Jahren',
  ]);
  expect(strict(-5 * MINUTE, 'de')).toBe('in 5 Minuten');
  expect(strict(40 * DAY, 'fr')).toBe('il y a 1 mois');
  expect(strict(40 * DAY, 'en-GB')).toBe('1 month ago');

  const loose = (age: number, locale: string) =>
    formatDistance(now - age, now, { addSuffix: true, locale: agoLocale(locale) });
  expect(loose(10 * SECOND, 'de')).toBe('jetzt');
  expect(loose(2 * HOUR, 'de')).toBe('vor 2 Stunden');
  expect(loose(500 * DAY, 'de')).toBe('vor 1 Jahr');
  expect(loose(2 * HOUR, 'en')).toBe('about 2 hours ago');
});
