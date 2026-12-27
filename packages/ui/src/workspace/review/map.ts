/**
 * Map the API's `review_items` row into the inbox's `ReviewItem`. The row → item
 * mapping (detail normalization, display title, summary) lives in `@kortix/sdk`,
 * shared with mobile. This module adds what only the web inbox shows: the
 * plain-language action labels and the actor avatar. See review-center.tsx.
 */

import {
  humanizeReviewActionPath,
  mapApiReviewItem as mapSdkReviewItem,
  reviewVerdictForStatus,
  type ApiReviewItem,
  type ChangeRequestDiffResponse,
  type ReviewChangeDetail,
} from '@kortix/sdk';
import type { ReviewItem, ReviewKind } from './types';

/** Plain-language primary action per kind (the row's CTA + the modal footer). */
export const PRIMARY_ACTION: Record<ReviewKind, string> = {
  change: 'Merge',
  approval: 'Review actions',
  output: 'Approve',
  decision: 'Answer',
  batch: 'Approve all',
};

/** Optional secondary action per kind. */
export const SECONDARY_ACTION: Partial<Record<ReviewKind, string>> = {
  change: 'Ask for changes',
  output: 'Request changes',
  batch: 'Open list',
};

/** A friendly label for a connector tool path: `gmail.send_email` → `(Gmail)
 *  Send Email`. */
export const humanizeActionPath = humanizeReviewActionPath;

/** Two-letter avatar initials from an agent label. */
export function agentInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'AI';
  return `${parts[0][0] ?? ''}${parts[1]?.[0] ?? ''}`.toUpperCase() || 'AI';
}

/** Whether `headRef` names a held config change (a session's or a person's): it is on no git branch. */
export function isHeldRef(headRef: string | null | undefined): boolean {
  return headRef?.startsWith('held:') === true;
}

/**
 * The ref a change's files are read at: the held files its diff shows, its
 * head commit, or its head branch. A held change's `head_ref` names no files:
 * until its diff names them this is '', and nothing is previewed.
 */
export function changeFilesRef(
  diff: Pick<ChangeRequestDiffResponse, 'files_ref' | 'head_sha'> | undefined,
  advanced: Pick<ReviewChangeDetail['advanced'], 'headSha' | 'headRef'>,
): string {
  return diff?.files_ref || diff?.head_sha || advanced.headSha || (isHeldRef(advanced.headRef) ? '' : advanced.headRef);
}

/**
 * True for a person's suggestion: `head_ref` `held:person`. Only `path_access`
 * makes one, so with the flag off Review reads as before. An agent session's
 * held change (`held:<session>`) keeps Ship it / Ask for changes: its agent
 * can take a note back.
 */
export function isSuggestionRef(headRef: string | null | undefined): boolean {
  return headRef === 'held:person';
}

/**
 * A person's suggestion (`head_ref` `held:person`, `path_access` on) is
 * accepted or rejected, never shipped or sent back: it has no agent session
 * to take a note (Drive-style Access Plan A6.3).
 */
export const SUGGESTION_PRIMARY_ACTION = 'Accept suggestion';
export const SUGGESTION_SECONDARY_ACTION = 'Reject suggestion';

/** True for a change item that is a person's suggestion. */
export function isSuggestionItem(item: Pick<ReviewItem, 'kind' | 'detail'>): boolean {
  return item.kind === 'change' && isSuggestionRef((item.detail as { advanced?: { headRef?: string } }).advanced?.headRef);
}

export function mapApiReviewItem(
  row: ApiReviewItem,
  projectName: string,
  sessionLabels: Record<string, string> = {},
): ReviewItem {
  const item = mapSdkReviewItem(row, { sessionLabels });
  const suggestion = isSuggestionItem(item);
  return {
    ...item,
    project: projectName,
    actor: { name: item.agent, initials: agentInitials(item.agent) },
    primaryAction: suggestion ? SUGGESTION_PRIMARY_ACTION : PRIMARY_ACTION[item.kind],
    secondaryAction: suggestion ? SUGGESTION_SECONDARY_ACTION : SECONDARY_ACTION[item.kind],
  };
}

/**
 * The verdict that produces a given terminal status — so the inbox's optimistic
 * status transitions map onto the API's `/act` verdict. `waiting` (the "resolve
 * with agent" conflict path on change items) has no native verdict.
 */
export const statusToVerdict = reviewVerdictForStatus;
