/** The time part of the filter menu, apart from its look so it is tested alone. */

export const SINCE_PRESETS = ['today', 'week', 'month', 'older'] as const;

export interface Since {
  preset: (typeof SINCE_PRESETS)[number] | 'custom';
  /** `custom` only: whole days, both included. */
  from?: Date;
  to?: Date;
}

const startOf = (date: Date, days = 0) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + days).getTime();

/** Whether `at` falls in `since`, in the viewer's own days. A single picked day is that day alone. */
export function inSince(at: string, since: Since | null, now = new Date()): boolean {
  if (!since) return true;
  const time = Date.parse(at);
  if (Number.isNaN(time)) return false;
  switch (since.preset) {
    case 'today':
      return time >= startOf(now);
    case 'week':
      return time >= startOf(now, -7);
    case 'month':
      return time >= startOf(now, -30);
    case 'older':
      return time < startOf(now, -30);
    default: {
      const last = since.to ?? since.from;
      return (!since.from || time >= startOf(since.from)) && (!last || time < startOf(last, 1));
    }
  }
}
