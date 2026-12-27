/**
 * review-v2 — the Review v2 rules with no JSX, as web has them
 * (`packages/ui/src/workspace/review/review-v2.ts`): which choice merges,
 * which change takes a reply, which merge asks first, the refusal sentence
 * of a risk change and the dismissal reasons.
 *
 * Pure data: unit-tested under `bun test`.
 */
import type { ChangeRequestReplyAnchor, ReviewItem, ReviewItemRisk } from '@kortix/sdk';

/** A choice label that means "merge this change": the real Merge runs, not a reply. */
export function isMergeChoice(label: string): boolean {
  return /^\s*merge(\s+(it|this|now|this change))?\s*[.!]?\s*$/i.test(label);
}

/** The choices a person may pick now: an open change the agent offered them on. */
export function changeChoices(item: ReviewItem | null | undefined): { label: string; recommended: boolean }[] {
  if (!item || item.kind !== 'change' || item.status !== 'needs_you') return [];
  return (item.detail.options ?? []).slice(0, 3);
}

/** A change Review can reply on: a change still in review, with an origin session. */
export function canReplyOn(item: ReviewItem | null | undefined): boolean {
  return (
    !!item &&
    item.kind === 'change' &&
    Boolean(item.sessionId) &&
    (item.status === 'needs_you' || item.status === 'changes_requested' || item.status === 'waiting')
  );
}

/**
 * A merge that asks first (web parity): a change rated high, or one not rated
 * yet (`unrated`: the server shows it as medium, but it may turn out high).
 */
export function mergeNeedsConfirm(risk: ReviewItemRisk | string | undefined, unrated = false): boolean {
  return risk === 'high' || unrated;
}

/** The levels a person may set from the risk chip, lowest first. */
export const SETTABLE_RISKS = ['low', 'medium', 'high'] as const;
export type SettableRisk = (typeof SETTABLE_RISKS)[number];

/** The `review.v2` key for a refused risk change (`CR_RISK_OVERRIDE_REFUSED`'s `reason`). */
export function riskRefusalKey(reason: unknown): string {
  if (reason === 'not_rated') return 'review.v2.riskRefused.notRated';
  if (reason === 'high_reason') return 'review.v2.riskRefused.highReason';
  if (reason === 'not_content') return 'review.v2.riskRefused.notContent';
  return 'review.v2.riskRefused.generic';
}

/** The four dismissal reasons, in the order the sheet lists them. */
export const DISMISS_REASONS = ['agent_could_merge', 'not_my_area', 'duplicate', 'not_wanted'] as const;
export type DismissReason = (typeof DISMISS_REASONS)[number];

/** The close input for a dismissal: the reason and the note when given, else nothing. */
export function dismissInput(reason: DismissReason | null, note: string): { reason?: DismissReason; note?: string } | undefined {
  const text = note.trim().slice(0, 500);
  if (!reason && !text) return undefined;
  return { ...(reason ? { reason } : {}), ...(text ? { note: text } : {}) };
}

/** The numbers a revert also undid (`also_reverted`), as "#4, #6". Empty for none. */
export function alsoRevertedNumbers(also: readonly { number: number }[] | null | undefined): string {
  return (also ?? []).map((cr) => `#${cr.number}`).join(', ');
}

/** A thrown API error's code and body, whatever the transport called them. */
export function apiErrorCode(error: unknown): { code: string | undefined; data: Record<string, unknown> } {
  if (!error || typeof error !== 'object') return { code: undefined, data: {} };
  const e = error as { code?: unknown; data?: unknown; body?: unknown; details?: unknown };
  const data = [e.data, e.body, e.details].find((v): v is Record<string, unknown> => !!v && typeof v === 'object') ?? {};
  const code = typeof e.code === 'string' ? e.code : typeof data.code === 'string' ? data.code : undefined;
  return { code, data };
}

/** A change not rated yet: no reasons from the server and no level set by a person. Its Merge confirm says so. */
export function isUnrated(item: ReviewItem): boolean {
  return item.kind === 'change' && item.detail.riskReasons === undefined && !item.detail.riskOverride;
}

/**
 * One note pinned on a request for changes, as the Requested changes card
 * lists it (web parity): `onboarding-tasks.xlsx · Onboarding Tasks!E5`,
 * `onboarding-plan.docx · page 2`, or the file name alone.
 */
export function askedAnchorLine(
  anchor: ChangeRequestReplyAnchor,
  t: (key: string, values: { n: number }) => string,
): string {
  const file = anchor.path.slice(anchor.path.lastIndexOf('/') + 1);
  const place = anchor.page
    ? t('review.v2.askedAnchor.page', { n: anchor.page })
    : anchor.slide
      ? t('review.v2.askedAnchor.slide', { n: anchor.slide })
      : anchor.sheet && anchor.cell
        ? `${anchor.sheet}!${anchor.cell}`
        : (anchor.cell ?? anchor.sheet ?? (anchor.line ? t('review.v2.askedAnchor.line', { n: anchor.line }) : null));
  return place ? `${file} · ${place}` : file;
}
