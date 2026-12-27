/**
 * Which verdict each swipe gives on a review item, in the Review page's card
 * deck (web: `packages/ui/src/workspace/review/review-swipe.ts`). Right is
 * the item's yes, left its no. On a change or an output, no is "send it
 * back": the person writes what should change and the agent gets it. A decision needs a chosen option, so it takes
 * no swipe: its card opens the detail sheet.
 *
 * Pure data: unit-tested under `bun test`.
 */
import type { ReviewItem, ReviewItemKind, ReviewVerdict } from '@kortix/sdk';

import { isUnrated, mergeNeedsConfirm } from './review-v2';

export interface ReviewSwipeVerdicts {
  right: ReviewVerdict | null;
  left: ReviewVerdict | null;
}

const SWIPE_VERDICTS: Record<ReviewItemKind, ReviewSwipeVerdicts> = {
  change: { right: 'approve', left: 'changes' },
  approval: { right: 'approve', left: 'reject' },
  output: { right: 'approve', left: 'changes' },
  batch: { right: 'approve', left: 'dismiss' },
  decision: { right: null, left: null },
};

export function reviewSwipeVerdicts(kind: ReviewItemKind): ReviewSwipeVerdicts {
  return SWIPE_VERDICTS[kind];
}

/**
 * A right swipe that asks first: merging a change rated high, or not rated
 * yet (which reads as medium), opens the same Merge confirm as the sheet's
 * Merge. A low or medium change merges on the swipe, with Undo.
 */
export function swipeRightConfirms(item: ReviewItem): boolean {
  return item.kind === 'change' && mergeNeedsConfirm(item.risk, isUnrated(item));
}
