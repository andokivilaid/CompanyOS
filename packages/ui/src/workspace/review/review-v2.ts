/**
 * Review v2, the parts with no JSX: which choice merges, the refusal text for
 * a risk change and the dismissal reasons.
 * Pure, so web tests and mobile can share them.
 */

import type { ChangeRequestReplyAnchor } from '@kortix/sdk';
import type { ReviewItem } from './types';

type Change = Extract<ReviewItem, { kind: 'change' }>;

/** A choice label that means "merge this change": the real Merge runs, not a reply. */
export function isMergeChoice(label: string): boolean {
  return /^\s*merge(\s+(it|this|now|this change))?\s*[.!]?\s*$/i.test(label);
}

/** A change not rated yet: no reasons from the server and no level set by a person. */
export function isUnrated(item: Change): boolean {
  return item.detail.riskReasons === undefined && !item.detail.riskOverride;
}

/**
 * A merge that asks first: a change rated high, or one not rated yet (the
 * server shows it as medium, but it may turn out high). A low or medium merge
 * goes at once; its toast offers Undo merge.
 */
export function mergeNeedsConfirm(item: ReviewItem): item is Change {
  return item.kind === 'change' && (item.risk === 'high' || isUnrated(item));
}

/** The choices a person may pick now: an open change the agent offered them on. */
export function changeChoices(item: ReviewItem): { label: string; recommended: boolean }[] {
  if (item.kind !== 'change' || item.status !== 'needs_you') return [];
  return (item.detail.options ?? []).slice(0, 3);
}

/** A change Review can reply on: an open change with an origin session. */
export function canReplyOn(item: ReviewItem): boolean {
  return (
    item.kind === 'change' &&
    Boolean(item.sessionId) &&
    (item.status === 'needs_you' || item.status === 'changes_requested' || item.status === 'waiting')
  );
}

/** The translation key for a refused risk change (`CR_RISK_OVERRIDE_REFUSED`'s `reason`). */
export function riskRefusalKey(reason: unknown): 'riskRefused.notRated' | 'riskRefused.highReason' | 'riskRefused.notContent' | 'riskRefused.generic' {
  if (reason === 'not_rated') return 'riskRefused.notRated';
  if (reason === 'high_reason') return 'riskRefused.highReason';
  if (reason === 'not_content') return 'riskRefused.notContent';
  return 'riskRefused.generic';
}

/** The four dismissal reasons, in the order the popover shows them. */
export const DISMISS_REASONS = ['agent_could_merge', 'not_my_area', 'duplicate', 'not_wanted'] as const;
export type DismissReason = (typeof DISMISS_REASONS)[number];

/**
 * One note pinned on a request for changes, as the "You asked for changes"
 * card lists it: `onboarding-tasks.xlsx · Onboarding Tasks!E5`,
 * `onboarding-plan.docx · page 2`, or the file name alone. `t` reads
 * `asked.page`, `asked.slide` and `asked.line` with `{ n }`.
 */
export function askedAnchorLine(
  anchor: ChangeRequestReplyAnchor,
  t: (key: 'asked.page' | 'asked.slide' | 'asked.line', values: { n: number }) => string,
): string {
  const file = anchor.path.slice(anchor.path.lastIndexOf('/') + 1);
  const place = anchor.page
    ? t('asked.page', { n: anchor.page })
    : anchor.slide
      ? t('asked.slide', { n: anchor.slide })
      : anchor.sheet && anchor.cell
        ? `${anchor.sheet}!${anchor.cell}`
        : (anchor.cell ?? anchor.sheet ?? (anchor.line ? t('asked.line', { n: anchor.line }) : null));
  return place ? `${file} · ${place}` : file;
}
