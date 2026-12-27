export const REVIEW_ORDERS = ['newest', 'oldest', 'highest', 'lowest'] as const;
export type ReviewOrder = (typeof REVIEW_ORDERS)[number];
/** Local bounds, both included: a day (`2026-12-24`) or a minute of it (`2026-12-24T09:30`). Empty: open. */
export type ReviewDates = { from: string; to: string };
export const ALL_DATES: ReviewDates = { from: '', to: '' };

export function reviewDay(date: Date) {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
}

export function withinReviewDates(iso: string, { from, to }: ReviewDates) {
  if (!from && !to) return true;
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return false;
  // Compare minutes in the viewer's time zone, including both endpoints; a day alone is all of it.
  const at = `${reviewDay(date)}T${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  return (!from || at >= from) && (!to || at.slice(0, to.length) <= to);
}
