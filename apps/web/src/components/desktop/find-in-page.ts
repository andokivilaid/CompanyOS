import { findTextRanges } from '@kortix/ui/workspace/spaces/thread-find';

/** More matches than this are not counted: the page stays quick while a person types one letter. */
export const FIND_LIMIT = 500;

/** The matches a person can see under `root`, in reading order. */
export function findVisible(root: HTMLElement, query: string): Range[] {
  const visible: Range[] = [];
  for (const range of findTextRanges(root, query)) {
    const parent = range.startContainer.parentElement;
    if (!parent || parent.closest('[data-kx-find-bar], [data-sonner-toaster], .sr-only')) continue;
    if (parent.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) continue;
    visible.push(range);
    if (visible.length === FIND_LIMIT) break;
  }
  return visible;
}

/** Where a fresh search starts: the first match in the page itself, not in the sidebar, the tabs or the header around it. */
export function firstInContent(ranges: readonly Range[]): number {
  const at = ranges.findIndex((range) => {
    const parent = range.startContainer.parentElement;
    return !!parent?.closest('main, [role="dialog"]') && !parent.closest('header, [role="tablist"], [role="tab"]');
  });
  return Math.max(at, 0);
}

/**
 * The match to go to from `before`, in a fresh search of a page that may have
 * changed since. `compare` orders two matches by their place on the page.
 */
export function stepFrom<T>(list: readonly T[], before: T | undefined, by: 1 | -1, compare: (a: T, b: T) => number): number {
  if (list.length === 0) return 0;
  if (before === undefined) return by === 1 ? 0 : list.length - 1;
  const next =
    by === 1
      ? list.findIndex((item) => compare(item, before) > 0)
      : list.findLastIndex((item) => compare(item, before) < 0);
  return next === -1 ? (by === 1 ? 0 : list.length - 1) : next;
}
