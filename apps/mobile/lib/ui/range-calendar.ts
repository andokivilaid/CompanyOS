/**
 * The day grid and the range picks of `RangeCalendar`. Pure (bun-tested).
 * Days are local midnights, as `Since` reads them.
 */
export interface DayRange {
  from?: Date;
  to?: Date;
}

/** The weeks of a month, Monday first; null pads the first and the last week. */
export function monthWeeks(year: number, month: number): (Date | null)[][] {
  const lead = (new Date(year, month, 1).getDay() + 6) % 7;
  const days = new Date(year, month + 1, 0).getDate();
  const cells: (Date | null)[] = [...Array<null>(lead).fill(null), ...Array.from({ length: days }, (_, i) => new Date(year, month, i + 1))];
  while (cells.length % 7) cells.push(null);
  return Array.from({ length: cells.length / 7 }, (_, week) => cells.slice(week * 7, week * 7 + 7));
}

/** The range after a tap on `day`: the first tap starts one, the second ends it, a third starts again. */
export function pickDay(range: DayRange, day: Date): DayRange {
  if (!range.from || range.to) return { from: day };
  return day < range.from ? { from: day, to: range.from } : { from: range.from, to: day };
}

/** Where a day stands in the range. */
export function dayPlace(range: DayRange, day: Date): 'end' | 'inside' | null {
  const at = day.getTime();
  const from = range.from?.getTime();
  const to = (range.to ?? range.from)?.getTime();
  if (from === undefined || to === undefined || at < from || at > to) return null;
  return at === from || at === to ? 'end' : 'inside';
}
