/**
 * session-change-requests — the change requests one session opened, as cards
 * at the end of the turn that opened each one (`SessionChangeRequests`).
 *
 * Web shows each change request as an outcome card in the thread
 * (`features/session/outcomes/change-request-outcomes.ts`). Mobile reads them
 * from the Review list (`useReviewItems`) instead of a second query: every
 * change request of the project is a `kind: 'change'` item there, in every
 * state, with the session that opened it (`sessionId`). A tap then opens the
 * same `ReviewDetailSheet` the Review page opens.
 *
 * Pure data: unit-tested under `bun test`.
 */
import type { ChangeRequest, ReviewItem, ReviewItemStatus } from '@kortix/sdk';

export type ChangeItem = Extract<ReviewItem, { kind: 'change' }>;

/** The change requests `projectSessionId` opened, oldest first. */
export function sessionChangeRequests(
  items: readonly ReviewItem[] | undefined,
  projectSessionId: string | undefined,
): ChangeItem[] {
  if (!items || !projectSessionId) return [];
  return items
    .filter((item): item is ChangeItem => item.kind === 'change' && item.sessionId === projectSessionId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/**
 * The one state the header button shows, the most urgent first: a request that
 * waits on this viewer, one auto-merge checks right now, one that waits on
 * someone else or on the agent, else the newest request's outcome.
 */
export type SessionChangesState = 'needs_you' | 'checking' | 'open' | 'changes_requested' | 'applied' | 'closed';

export interface SessionChangesSummary {
  /** What this viewer has to decide, newest first. */
  needsYou: ChangeItem[];
  /** Every other request, newest first. */
  others: ChangeItem[];
  state: SessionChangesState;
}

/** What the header button and its sheet read. Null while the session opened no change request. */
export function summarizeSessionChanges(
  items: readonly ChangeItem[],
  recordOf?: (crId: string) => ChangeRequest | undefined,
): SessionChangesSummary | null {
  if (items.length === 0) return null;
  // One that auto-merge checks right now waits on nobody yet.
  const checking = (item: ChangeItem) =>
    item.status === 'needs_you' &&
    !!item.detail.crId &&
    recordOf?.(item.detail.crId)?.auto_merge?.status === 'checking';
  const newestFirst = [...items].reverse();
  const needsYou = newestFirst.filter((item) => item.status === 'needs_you' && !checking(item));
  const others = newestFirst.filter((item) => !needsYou.includes(item));
  return { needsYou, others, state: needsYou.length > 0 ? 'needs_you' : stateOf(others, checking) };
}

function stateOf(items: readonly ChangeItem[], checking: (item: ChangeItem) => boolean): SessionChangesState {
  if (items.some(checking)) return 'checking';
  if (items.some((item) => item.status === 'waiting')) return 'open';
  if (items.some((item) => item.status === 'changes_requested')) return 'changes_requested';
  return items[0].status === 'approved' || items[0].status === 'done' ? 'applied' : 'closed';
}

/** A turn's key (its user message id) and its start, epoch ms. */
export interface TurnStart {
  key: string;
  startedAt: number | null;
}

/**
 * Which turn shows each change request: the turn with the latest start at or
 * before the change request's `createdAt` (web `anchorOutcomes`). Nothing is
 * dropped: one opened before the first loaded turn anchors to the first.
 * Turns that opened none have no entry.
 */
export function anchorChangeRequests(
  items: readonly ChangeItem[],
  turns: readonly TurnStart[],
): Map<string, ChangeItem[]> {
  const byTurn = new Map<string, ChangeItem[]>();
  if (turns.length === 0) return byTurn;
  for (const item of items) {
    const at = Date.parse(item.createdAt);
    let target = turns[0];
    let best = -Infinity;
    for (const turn of turns) {
      if (turn.startedAt === null) continue;
      if (turn.startedAt <= at && turn.startedAt > best) {
        best = turn.startedAt;
        target = turn;
      }
    }
    const list = byTurn.get(target.key);
    if (list) list.push(item);
    else byTurn.set(target.key, [item]);
  }
  return byTurn;
}

// Web's words (`change-request-outcomes.ts`): open · merged · closed.
const STATUS_LABEL: Partial<Record<ReviewItemStatus, string>> = {
  needs_you: 'Waiting for you',
  waiting: 'Waiting for you',
  approved: 'Applied',
  done: 'Applied',
  rejected: 'Closed',
  dismissed: 'Closed',
  changes_requested: 'Changes requested',
};

/**
 * What auto-merge and revert add to the state word, from the request itself
 * (`merge_mode`, `auto_merge`, `revert`; web `changeRequestOutcome`, the CLI's
 * `crOutcomeLine`). Null when they add nothing: the review status speaks.
 */
function outcomeLabel(cr: ChangeRequest | undefined): string | null {
  if (!cr) return null;
  if (cr.status === 'merged') {
    if (cr.revert) return `Reverted in commit ${cr.revert.commit_sha.slice(0, 7)}`;
    return cr.merge_mode === 'auto' || cr.auto_merge?.status === 'merged' ? 'Merged automatically' : null;
  }
  if (cr.status !== 'open') return null;
  if (cr.auto_merge?.status === 'checking') return 'Checking';
  if (cr.auto_merge?.status === 'held') {
    const reason = cr.auto_merge.reason ? ` ${cr.auto_merge.reason}` : '';
    return `${heldSentence(cr.auto_merge)}${reason}`;
  }
  return null;
}

/**
 * `auto_merge.code` values the author clears by pushing a fix: the CLI's
 * `AUTHOR_FIXES` (apps/cli/src/commands/cr.ts), web `heldMessageKey`.
 */
const AUTHOR_FIXES = new Set(['MANIFEST_INVALID', 'MERGE_CONFLICT', 'CR_SECRET_DETECTED']);

/** What happens to a held request next, in the CLI's and web's words. */
function heldSentence(held: { code: string | null; retryable?: boolean }): string {
  if (held.retryable) return 'Not merged yet. It is checked again on the next push.';
  if (held.code && AUTHOR_FIXES.has(held.code)) return 'Not merged. Fix it and push: the push checks it again.';
  return 'Waits for a person to review and merge it.';
}

/**
 * "Change request #8 · Waiting for you": the card's line under the title.
 * With the request (`cr`), auto-merge and revert name themselves: "Merged
 * automatically", "Reverted in commit 9f8e7d6", "Checking", or a hold's reason.
 */
export function changeRequestStatusLabel(item: ReviewItem, cr?: ChangeRequest): string {
  const number = item.kind === 'change' ? item.detail.number : undefined;
  const name = number != null ? `Change request #${number}` : 'Change request';
  return `${name} · ${outcomeLabel(cr) ?? STATUS_LABEL[item.status] ?? 'Waiting for you'}`;
}

/**
 * Whether the row offers Revert: a merged request not yet reverted, to a
 * viewer who may merge (`changeRequestControlsFrom(cans).canMerge`). The
 * revert route asserts the merge's permission.
 */
export function canRevertChangeRequest(cr: ChangeRequest | undefined, canMerge: boolean): boolean {
  return Boolean(cr && canMerge && cr.status === 'merged' && !cr.revert);
}
