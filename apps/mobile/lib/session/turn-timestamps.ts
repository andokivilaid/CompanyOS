/**
 * Centered date & time dividers above session turns.
 *
 * Pure, locale-aware formatting using `Intl.DateTimeFormat` and
 * `Intl.RelativeTimeFormat`, respecting 12-hour vs 24-hour locale conventions.
 */

/** Minimum elapsed gap between consecutive same-day turns before showing a new divider (30 min). */
export const TURN_TIMESTAMP_GAP_MS = 30 * 60 * 1000;

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const WEEKDAY_WINDOW_DAYS = 6;
const MAX_CACHED_LOCALES = 16;

export interface TurnTimestampFormatOptions {
  /** Reference epoch ms ("now"). Defaults to `Date.now()`. */
  nowMs?: number;
  /** BCP-47 locale tag (e.g. `'en-US'`, `'de-DE'`, `'fr-FR'`). Omit for the active runtime locale. */
  locale?: string;
}

export interface FormattedTurnTimestamp {
  /** Compact visual divider label (e.g. `"Today 7:44 PM"`, `"Monday 11:11 PM"`, `"14 Dec, 23:12"`). */
  display: string;
  /** Full spoken date and time for VoiceOver / TalkBack. */
  accessibilityLabel: string;
}

interface LocaleFormatters {
  time: Intl.DateTimeFormat;
  weekday: Intl.DateTimeFormat;
  monthDay: Intl.DateTimeFormat;
  monthDayYear: Intl.DateTimeFormat;
  a11y: Intl.DateTimeFormat;
  relativeDay: Intl.RelativeTimeFormat | null;
}

const formatterCache = new Map<string, LocaleFormatters>();

function isValidTimestampMs(ms: number | null | undefined): ms is number {
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0;
}

function normalizeLocale(locale: string | null | undefined): string | undefined {
  const trimmed = locale?.trim();
  return trimmed ? trimmed : undefined;
}

function normalizeSpaces(value: string): string {
  return value.replace(/[\u00A0\u202F]/g, ' ').trim();
}

function capitalizeFirst(value: string, locale: string | undefined): string {
  if (!value) return value;
  const first = value.charAt(0);
  try {
    return first.toLocaleUpperCase(locale) + value.slice(1);
  } catch {
    return first.toUpperCase() + value.slice(1);
  }
}

function localDayUtcMs(date: Date): number {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
}

function buildFormatters(locale: string | undefined): LocaleFormatters {
  let relativeDay: Intl.RelativeTimeFormat | null = null;
  if (typeof Intl.RelativeTimeFormat === 'function') {
    try {
      relativeDay = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
    } catch {
      relativeDay = null;
    }
  }
  let time: Intl.DateTimeFormat;
  try {
    time = new Intl.DateTimeFormat(locale, { timeStyle: 'short' });
  } catch {
    time = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' });
  }
  return {
    time,
    weekday: new Intl.DateTimeFormat(locale, { weekday: 'long' }),
    monthDay: new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' }),
    monthDayYear: new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric' }),
    a11y: new Intl.DateTimeFormat(locale, {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    }),
    relativeDay,
  };
}

function getFormatters(locale: string | undefined): LocaleFormatters {
  const key = locale ?? '__default__';
  const cached = formatterCache.get(key);
  if (cached) return cached;
  let created: LocaleFormatters;
  try {
    created = buildFormatters(locale);
  } catch {
    created = buildFormatters(undefined);
  }
  if (formatterCache.size >= MAX_CACHED_LOCALES) {
    formatterCache.clear();
  }
  formatterCache.set(key, created);
  return created;
}

function formatRelativeDay(
  relativeDay: Intl.RelativeTimeFormat | null,
  deltaDays: 0 | -1,
  fallback: string,
  locale: string | undefined,
): string {
  if (!relativeDay) return fallback;
  try {
    const formatted = normalizeSpaces(relativeDay.format(deltaDays, 'day'));
    return formatted ? capitalizeFirst(formatted, locale) : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Resolves the locale to pass to `formatTurnTimestamp` from the app's i18n language.
 * When the device's active regional locale shares the same base language (e.g.
 * `en-GB` with app language `en`), returns `undefined` so `Intl.DateTimeFormat`
 * preserves the device's regional date order and 12h/24h preference.
 */
export function resolveTurnTimestampLocale(appLanguage?: string | null): string | undefined {
  const trimmed = normalizeLocale(appLanguage);
  if (!trimmed) return undefined;
  try {
    const runtimeLocale = Intl.DateTimeFormat().resolvedOptions().locale;
    const appBase = trimmed.toLowerCase().split(/[-_]/)[0];
    const runtimeBase = runtimeLocale.toLowerCase().split(/[-_]/)[0];
    if (appBase && runtimeBase === appBase) {
      return undefined;
    }
  } catch {
    // Fall through to explicit app language when resolvedOptions is unavailable.
  }
  return trimmed;
}

/**
 * Returns `true` when a turn should render a centered date/time divider:
 * - first turn with a valid timestamp (`previousMs` absent/invalid),
 * - calendar day changed from the previous turn (local timezone), or
 * - elapsed gap from the previous turn is `>= 30` minutes.
 */
export function shouldShowTurnTimestamp(currentMs: number | null, previousMs: number | null): boolean {
  if (!isValidTimestampMs(currentMs)) return false;
  if (!isValidTimestampMs(previousMs)) return true;

  const current = new Date(currentMs);
  const previous = new Date(previousMs);
  if (
    current.getFullYear() !== previous.getFullYear() ||
    current.getMonth() !== previous.getMonth() ||
    current.getDate() !== previous.getDate()
  ) {
    return true;
  }

  return Math.abs(currentMs - previousMs) >= TURN_TIMESTAMP_GAP_MS;
}

/**
 * Formats a turn timestamp for the centered transcript divider and screen readers.
 *
 * Buckets relative to `nowMs` (in local calendar days):
 * - Today: `<Today> <time>` (e.g. `Today 7:44 PM`, `Heute 19:44`)
 * - Yesterday: `<Yesterday> <time>` (e.g. `Yesterday 9:15 AM`, `Gestern 09:15`)
 * - Within last 6 days: `<Weekday> <time>` (e.g. `Monday 11:11 PM`, `Montag 23:11`)
 * - Older, same year: `<day month>, <time>` (e.g. `Dec 14, 11:12 PM`, `14 Dec, 23:12`)
 * - Older, prior year: `<day month year>, <time>` (e.g. `Dec 14, 2025, 11:12 PM`, `14 Dec 2025, 23:12`)
 */
export function formatTurnTimestamp(
  timestampMs: number,
  options?: TurnTimestampFormatOptions,
): FormattedTurnTimestamp {
  if (!isValidTimestampMs(timestampMs)) {
    return { display: '', accessibilityLabel: '' };
  }

  const nowMs =
    options?.nowMs !== undefined && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const locale = normalizeLocale(options?.locale);
  const formatters = getFormatters(locale);

  const date = new Date(timestampMs);
  const nowDate = new Date(nowMs);
  const dayDiff = Math.round((localDayUtcMs(nowDate) - localDayUtcMs(date)) / MS_PER_DAY);

  const timeStr = normalizeSpaces(formatters.time.format(date));
  const accessibilityLabel = normalizeSpaces(formatters.a11y.format(date));

  if (dayDiff === 0) {
    const today = formatRelativeDay(formatters.relativeDay, 0, 'Today', locale);
    return { display: `${today} ${timeStr}`, accessibilityLabel };
  }

  if (dayDiff === 1) {
    const yesterday = formatRelativeDay(formatters.relativeDay, -1, 'Yesterday', locale);
    return { display: `${yesterday} ${timeStr}`, accessibilityLabel };
  }

  if (dayDiff >= 2 && dayDiff <= WEEKDAY_WINDOW_DAYS) {
    const weekday = capitalizeFirst(normalizeSpaces(formatters.weekday.format(date)), locale);
    return { display: `${weekday} ${timeStr}`, accessibilityLabel };
  }

  if (date.getFullYear() === nowDate.getFullYear()) {
    const datePart = normalizeSpaces(formatters.monthDay.format(date));
    return { display: `${datePart}, ${timeStr}`, accessibilityLabel };
  }

  const datePart = normalizeSpaces(formatters.monthDayYear.format(date));
  return { display: `${datePart}, ${timeStr}`, accessibilityLabel };
}

/** The divider above each turn that has one, by turn id. `turns` in thread order; a null time is skipped. */
export function turnTimestampMap(
  turns: readonly { id: string; ms: number | null }[],
  options: TurnTimestampFormatOptions = {},
): Map<string, FormattedTurnTimestamp> {
  const map = new Map<string, FormattedTurnTimestamp>();
  let previousMs: number | null = null;
  for (const { id, ms } of turns) {
    if (ms === null || !Number.isFinite(ms) || ms <= 0) continue;
    if (shouldShowTurnTimestamp(ms, previousMs)) {
      const formatted = formatTurnTimestamp(ms, options);
      if (formatted?.display) map.set(id, formatted);
    }
    previousMs = ms;
  }
  return map;
}
