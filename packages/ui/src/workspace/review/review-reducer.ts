/**
 * Pure state transitions for the Review Center inbox. Kept free of React so the
 * decision logic (the part worth getting right — bulk approve, roll-up to a final
 * status, filtering) is unit-testable in isolation. The component holds the items
 * in state and calls these to produce the next array.
 */

import {
  type ApprovalAction,
  type ReviewItem,
  type ReviewKind,
  type ReviewSegment,
  type ReviewStatus,
  isSafeRisk,
  segmentForStatus,
} from './types';

/**
 * Once every action in an approval has been decided, the item rolls up to a
 * terminal status: approved if at least one was approved, otherwise rejected.
 * Returns null while any action is still pending.
 */
export function rollupApprovalStatus(actions: ApprovalAction[]): 'approved' | 'rejected' | null {
  if (actions.length === 0) return null;
  if (!actions.every((a) => a.decided)) return null;
  return actions.some((a) => a.decided === 'approved') ? 'approved' : 'rejected';
}

/** Set an item's status outright (ship, answer, request changes, deny-all, …). */
export function setStatus(items: ReviewItem[], id: string, status: ReviewStatus): ReviewItem[] {
  return items.map((i) => (i.id === id ? ({ ...i, status } as ReviewItem) : i));
}

/** Approve or deny a single action inside an approval, rolling up if complete. */
export function decideApprovalAction(
  items: ReviewItem[],
  itemId: string,
  actionId: string,
  decision: 'approved' | 'denied',
): ReviewItem[] {
  return items.map((i) => {
    if (i.id !== itemId || i.kind !== 'approval') return i;
    const actions = i.detail.actions.map((a) =>
      a.id === actionId ? { ...a, decided: decision } : a,
    );
    return { ...i, detail: { actions }, status: rollupApprovalStatus(actions) ?? i.status };
  });
}

/** Approve every still-pending safe (none/low-risk) action; risky ones untouched. */
export function approveAllSafe(items: ReviewItem[], itemId: string): ReviewItem[] {
  return items.map((i) => {
    if (i.id !== itemId || i.kind !== 'approval') return i;
    const actions = i.detail.actions.map((a) =>
      isSafeRisk(a.risk) && !a.decided ? { ...a, decided: 'approved' as const } : a,
    );
    return { ...i, detail: { actions }, status: rollupApprovalStatus(actions) ?? i.status };
  });
}

/** Count of pending safe actions across the given items (drives the bulk bar). */
export function safePendingCount(items: ReviewItem[]): number {
  return items.reduce(
    (n, i) =>
      n +
      (i.kind === 'approval'
        ? i.detail.actions.filter((a) => isSafeRisk(a.risk) && !a.decided).length
        : 0),
    0,
  );
}

/** How many items sit in each inbox segment. */
export function countsBySegment(items: ReviewItem[]): Record<ReviewSegment, number> {
  const counts: Record<ReviewSegment, number> = { needs_you: 0, waiting: 0, done: 0 };
  for (const i of items) counts[segmentForStatus(i.status)] += 1;
  return counts;
}

/** True if the free-text query matches an item's title / summary / project / agent. */
export function matchesQuery(item: ReviewItem, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const extra = item.kind === 'change' ? `#${item.detail.number}`
    : item.kind === 'output' ? (item.detail.work?.files ?? item.detail.files)?.map((file) => file.path).join(' ') : '';
  return `${item.title} ${item.summary} ${item.project} ${item.agent} ${extra ?? ''}`.toLowerCase().includes(q);
}

/** Items visible for the current segment + kind + query + optional session,
 *  newest-first. The explicit sort keeps the top of Needs-you the most recent
 *  blocking item and stops a poll refetch from reordering rows (which would
 *  jump the j/k focus cursor). Ties break on id for a stable order. */
export function filterItems(
  items: ReviewItem[],
  segment: ReviewSegment,
  kind: ReviewKind | 'all',
  query = '',
  sessionFilter: string | 'all' = 'all',
): ReviewItem[] {
  return items
    .filter(
      (i) =>
        segmentForStatus(i.status) === segment &&
        (kind === 'all' || i.kind === kind) &&
        (sessionFilter === 'all' || (i.sessionId ?? '') === sessionFilter) &&
        matchesQuery(i, query),
    )
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
}

/** Set the same status on many items at once (multi-select bulk approve / dismiss). */
export function bulkSetStatus(
  items: ReviewItem[],
  ids: Iterable<string>,
  status: ReviewStatus,
): ReviewItem[] {
  const set = ids instanceof Set ? ids : new Set(ids);
  return items.map((i) => (set.has(i.id) ? ({ ...i, status } as ReviewItem) : i));
}

/**
 * What a host's `onAct` resolves with when it already told the user the
 * verdict landed (its own, more specific toast). The inbox then shows none,
 * so one verdict is one success toast.
 */
export const REVIEW_VERDICT_ANNOUNCED = 'review-verdict-announced' as const;

export function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}
