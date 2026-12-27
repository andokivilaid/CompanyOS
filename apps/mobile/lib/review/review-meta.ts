/**
 * review-meta — the Review page's copy and rules.
 *
 * Pure data: unit-tested under `bun test`, so no icons here. Kind icons are
 * resolved in `components/review/review-icons.ts`.
 */
import {
  isSuggestionReviewStale,
  type ReviewItemKind,
  type ReviewItemStatus,
  type ReviewSegment,
  type ReviewVerdict,
} from '@kortix/sdk';

import { mergeNeedsConfirm } from './review-v2';

export const REVIEW_SEGMENTS: { key: ReviewSegment; label: string }[] = [
  { key: 'needs_you', label: 'Needs you' },
  { key: 'waiting', label: 'Waiting' },
  { key: 'done', label: 'Done' },
];

/** A `THEME.accent` key, or `muted` for the muted foreground. */
export type ReviewTone = 'blue' | 'orange' | 'purple' | 'yellow' | 'green' | 'red' | 'muted';

/** Web's colour per kind (`review-center/review-meta.ts`). */
const KIND_TONE: Record<ReviewItemKind, ReviewTone> = {
  change: 'blue',
  approval: 'orange',
  output: 'purple',
  decision: 'yellow',
  batch: 'green',
};

/**
 * The row icon's colour. An open item takes its kind colour, so the kinds read
 * apart in one list. A finished item takes the colour of its outcome.
 */
export function reviewItemTone(kind: ReviewItemKind, status: ReviewItemStatus): ReviewTone {
  switch (status) {
    case 'approved':
    case 'done':
      return 'green';
    case 'rejected':
      return 'red';
    case 'changes_requested':
      return 'orange';
    case 'dismissed':
    case 'expired':
      return 'muted';
    default:
      return KIND_TONE[kind];
  }
}

const KIND_LABEL: Record<ReviewItemKind, string> = {
  change: 'Change',
  approval: 'Approval',
  output: 'Output',
  decision: 'Decision',
  batch: 'Batch',
};

export function reviewKindLabel(kind: ReviewItemKind): string {
  return KIND_LABEL[kind];
}

const VERDICT_LABEL: Record<ReviewVerdict, string> = {
  approve: 'Approve',
  reject: 'Reject',
  changes: 'Request changes',
  answer: 'Answer',
  dismiss: 'Dismiss',
};

/**
 * A verdict names the action it performs: approving a change merges it. A
 * change's dismiss reads Dismiss, as on web: it is undoable (the toast's Undo
 * reopens it), so it is neither red nor confirmed.
 */
const VERDICT_LABEL_BY_KIND: Partial<Record<ReviewItemKind, Partial<Record<ReviewVerdict, string>>>> = {
  change: { approve: 'Merge', dismiss: 'Dismiss' },
  approval: { reject: 'Deny' },
  batch: { approve: 'Approve all' },
};

export function reviewVerdictLabel(kind: ReviewItemKind, verdict: ReviewVerdict): string {
  return VERDICT_LABEL_BY_KIND[kind]?.[verdict] ?? VERDICT_LABEL[verdict];
}

const VERDICT_TOAST: Record<ReviewVerdict, string> = {
  approve: 'Approved',
  reject: 'Denied',
  changes: 'Changes requested',
  answer: 'Answered',
  dismiss: 'Dismissed',
};

/**
 * The success toast once a verdict lands. A change names its number: a merge
 * is the one verdict the server takes seconds on, so the toast is the proof.
 */
export function reviewVerdictToast(kind: ReviewItemKind, verdict: ReviewVerdict, number?: number): string {
  if (kind === 'change') {
    const name = number != null ? `Change request #${number}` : 'Change request';
    if (verdict === 'approve') return `${name} merged`;
    if (verdict === 'dismiss' || verdict === 'reject') return `${name} dismissed`;
    if (verdict === 'changes') return number != null ? `Changes requested on #${number}` : 'Changes requested';
  }
  return VERDICT_TOAST[verdict];
}

/**
 * The toast for a verdict the server refused. A suggestion that changed after
 * the person read it (409 `suggestion_changed`; 400
 * `expected_revision_required`) merged nothing and is read again: say so in
 * one sentence. Any other refusal shows the server's sentence.
 */
export function reviewVerdictError(error: unknown): string {
  if (isSuggestionReviewStale(error)) return 'This suggestion changed: review it again before you accept it.';
  return (error as Error | undefined)?.message ?? 'The review action failed';
}

/** Requesting changes sends text back to the agent, so it needs that text. */
export function verdictNeedsFeedback(verdict: ReviewVerdict): boolean {
  return verdict === 'changes';
}

/**
 * A verdict that confirms first: merging a change rated high or not rated
 * yet (web parity: a low or medium risk merge goes at once and its toast
 * offers Undo merge), and
 * running or denying a connector call. Dismissing a change does not: its
 * toast carries Undo.
 */
export function verdictNeedsConfirm(
  kind: ReviewItemKind,
  verdict: ReviewVerdict,
  risk?: string,
  unrated = false,
): boolean {
  if (kind === 'change') return verdict === 'approve' && mergeNeedsConfirm(risk, unrated);
  if (kind === 'approval') return verdict === 'approve' || verdict === 'reject';
  return false;
}

/** Compact age: `5m`, `3h`, `2d`. Floors at one minute. */
export function formatReviewAge(iso: string, now = Date.now()): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return '';
  return compactMinutes(Math.floor((now - then) / 60_000));
}

function compactMinutes(value: number): string {
  const minutes = Math.max(1, value);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/** Time left on a pending approval (`3h`), and whether it is under one hour.
 *  Null when it has no expiry or the time already passed. */
export function formatApprovalExpiresIn(
  iso: string | undefined,
  now = Date.now(),
): { time: string; soon: boolean } | null {
  const left = iso ? Date.parse(iso) - now : Number.NaN;
  if (!(left > 0)) return null;
  return { time: compactMinutes(Math.floor(left / 60_000)), soon: left < 3_600_000 };
}
