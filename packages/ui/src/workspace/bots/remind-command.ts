/** `/remind <when> <what>`: the time a person types, in short plain forms. */

export interface RemindCommand {
  at: Date;
  /** What to remind of; empty when only a time was typed. */
  text: string;
}

const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };
/** A day with no time: the morning. */
const MORNING = 9;

/** `9am`, `9:30 pm`, `17:00`, with or without `at` before it. */
const CLOCK = /^(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?=\s|$)/i;

function readClock(rest: string, needsMark: boolean): { hours: number; minutes: number; rest: string } | null {
  const match = CLOCK.exec(rest);
  if (!match) return null;
  const [whole, h, m, half] = match;
  // A bare number is a time only after a day ("tomorrow 9"), never alone ("/remind 3 invoices").
  if (needsMark && !m && !half && !/^at\s/i.test(whole)) return null;
  let hours = Number(h);
  const minutes = Number(m ?? 0);
  if (half) {
    if (hours < 1 || hours > 12) return null;
    hours = (hours % 12) + (half.toLowerCase() === 'pm' ? 12 : 0);
  }
  if (hours > 23 || minutes > 59) return null;
  return { hours, minutes, rest: rest.slice(whole.length).trim() };
}

/**
 * Reads `/remind tomorrow 9am send the invoice`. Null: it is not the command, or
 * no time in the future is at its start. Forms: `in 2h`, `in 30 minutes`, `9am`, `17:00`,
 * `today 5pm`, `tomorrow`, `monday 10:00`. Pure.
 */
export function readRemind(input: string, now: Date): RemindCommand | null {
  const body = /^\/remind(?:\s+me)?\s+([\s\S]+)$/i.exec(input.trim())?.[1]?.trim();
  if (!body) return null;
  const done = (at: Date, text: string): RemindCommand | null => (at.getTime() > now.getTime() ? { at, text: text.replace(/^to\s+/i, '').trim() } : null);

  const span = /^in\s+(\d{1,4}|an?)\s*(minutes?|mins?|m|hours?|hrs?|h|days?|d)(?=\s|$)/i.exec(body);
  if (span) {
    const count = /^an?$/i.test(span[1]!) ? 1 : Number(span[1]);
    return done(new Date(now.getTime() + count * UNIT_MS[span[2]![0]!.toLowerCase()]!), body.slice(span[0].length));
  }

  const word = /^(?:on\s+)?([a-z]+)(?=\s|$)/i.exec(body);
  const name = word?.[1]?.toLowerCase() ?? '';
  const weekday = DAYS.findIndex((day) => day === name || (name.length === 3 && day.startsWith(name)));
  const ahead = name === 'today' ? 0 : name === 'tomorrow' ? 1 : weekday >= 0 ? (weekday - now.getDay() + 7) % 7 || 7 : null;
  const rest = ahead === null ? body : body.slice(word![0].length).trim();
  const clock = readClock(rest, ahead === null);
  // "today" alone names no time.
  if (!clock && (ahead === null || ahead === 0)) return null;
  const at = new Date(now);
  at.setDate(at.getDate() + (ahead ?? 0));
  at.setHours(clock?.hours ?? MORNING, clock?.minutes ?? 0, 0, 0);
  // A time that passed today means tomorrow, unless the person said today.
  if (ahead === null && at <= now) at.setDate(at.getDate() + 1);
  return done(at, clock?.rest ?? rest);
}

export const isRemind = (input: string): boolean => /^\/remind(\s|$)/i.test(input.trim());
