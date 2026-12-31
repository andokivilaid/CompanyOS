/** The time choice of a list filter, shared by the web filter menu and the mobile filter sheet. */

export const SINCE_PRESETS = ['today', 'yesterday', 'week', 'month', 'older'] as const;

export interface Since {
  preset: (typeof SINCE_PRESETS)[number] | 'custom';
  /** `custom` only: whole days, both included. */
  from?: Date;
  to?: Date;
}

const startOf = (date: Date, days = 0) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + days).getTime();

/** The first and the last moment `since` keeps, in the viewer's own days. `end` is not included. */
function bounds(since: Since, now: Date): { start: number; end: number } {
  switch (since.preset) {
    case 'today':
      return { start: startOf(now), end: Infinity };
    case 'yesterday':
      return { start: startOf(now, -1), end: startOf(now) };
    case 'week':
      return { start: startOf(now, -7), end: Infinity };
    case 'month':
      return { start: startOf(now, -30), end: Infinity };
    case 'older':
      return { start: -Infinity, end: startOf(now, -30) };
    default: {
      const last = since.to ?? since.from;
      return { start: since.from ? startOf(since.from) : -Infinity, end: last ? startOf(last, 1) : Infinity };
    }
  }
}

/** Whether `at` falls in `since`, in the viewer's own days. A single picked day is that day alone. */
export function inSince(at: string, since: Since | null, now = new Date()): boolean {
  if (!since) return true;
  const time = Date.parse(at);
  if (Number.isNaN(time)) return false;
  const { start, end } = bounds(since, now);
  return time >= start && time < end;
}

/** Whether a list read newest first is past `since` at `at`: no older row can be in it. */
export function pastSince(at: string, since: Since | null, now = new Date()): boolean {
  return !!since && Date.parse(at) < bounds(since, now).start;
}
