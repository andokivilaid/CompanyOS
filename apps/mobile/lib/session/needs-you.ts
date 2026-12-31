/**
 * needs-you — which sessions wait on the user, and why, from the project's
 * review inbox (`useReviewItems`: connector approvals, change requests,
 * agent-submitted reviews and decisions) and from `GET /approvals/needs-input`
 * (`useSessionsNeedingInput`: open `question`-tool questions, parked runtime
 * permission requests, and pending connector approvals, per session; KRTX-1739).
 * Each inbox item carries its originating session (`sessionId`); web's lists
 * fold the same two reads the same way (`useSessionNeedsYouCounts`).
 *
 * Parked runtime permission requests are included in `needs-input`
 * (`GET /approvals/needs-input`) and reconciled with live runtime permissions
 * in `SessionPage`.
 *
 * Pure data and pure functions only — unit-tested under `bun test`.
 */

import type { ReviewItem, SessionsNeedingInputResponse } from '@kortix/sdk';

/** The fields of a review item this module reads. */
export type NeedsYouItem = Pick<ReviewItem, 'status' | 'kind' | 'title' | 'createdAt'> & {
  sessionId?: string;
};

export interface SessionNeedsYou {
  /** What waits on the user in this session: inbox items, open agent questions, approvals. Always ≥ 1. */
  count: number;
  /** One line: the newest item's wait, then how many more ("Asked: … · 2 more"). */
  reason: string;
  /** Epoch ms of the newest item; orders the drawer's Needs you group. */
  newestAt: number;
  /**
   * What the wait blocks, for the status glyph (web's `waitingOn`):
   * `answer` — an agent question or an approval holds the agent (a question
   * mark); `review` — only output to review waits (a diff glyph). An answer
   * blocks the agent, so it wins over a review in the same session.
   */
  waitingOn: NeedsYouWaitingOn;
}

export type NeedsYouWaitingOn = 'answer' | 'review';

/** Inbox kinds that hold the agent until the user answers. */
const ANSWER_KINDS: ReadonlySet<ReviewItem['kind']> = new Set(['approval', 'decision']);

const REASON_PREFIX: Record<ReviewItem['kind'], string> = {
  approval: 'Approve',
  change: 'Change request',
  decision: 'Asked',
  output: 'Review',
  batch: 'Review',
};

const REASON_WITHOUT_TITLE: Record<ReviewItem['kind'], string> = {
  approval: 'Waiting for your approval',
  change: 'Change request to review',
  decision: 'Waiting for your answer',
  output: 'Waiting for your review',
  batch: 'Waiting for your review',
};

/** One item's wait, in words: "Approve: (Gmail) Send Email", "Asked: Keep 3 tiers or 4?". */
export function needsYouReason(item: Pick<NeedsYouItem, 'kind' | 'title'>): string {
  const title = item.title.trim();
  return title ? `${REASON_PREFIX[item.kind]}: ${title}` : REASON_WITHOUT_TITLE[item.kind];
}

function createdAtMs(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

/**
 * Session id → what it waits on. Only `needs_you` items with a session count;
 * an item with no session belongs to the Review page alone.
 *
 * `needsInput` adds what GET needs-input lists. A session in both takes the
 * larger count, because a pending connector approval is in both reads. A
 * session it alone lists waits on an agent question: "Waiting for your answer",
 * ordered after the inbox items (`newestAt` 0: the read carries no time). The
 * read also keys each session by its runtime id; lookups go by `session_id`,
 * so those entries are inert.
 */
export function needsYouBySession(
  items: readonly NeedsYouItem[],
  needsInput?: SessionsNeedingInputResponse,
): Map<string, SessionNeedsYou> {
  const newest = new Map<string, { item: NeedsYouItem; at: number; count: number; answer: boolean }>();
  for (const item of items) {
    if (item.status !== 'needs_you' || !item.sessionId) continue;
    const at = createdAtMs(item.createdAt);
    const entry = newest.get(item.sessionId);
    if (!entry) {
      newest.set(item.sessionId, { item, at, count: 1, answer: ANSWER_KINDS.has(item.kind) });
      continue;
    }
    entry.count += 1;
    if (ANSWER_KINDS.has(item.kind)) entry.answer = true;
    if (at > entry.at) {
      entry.item = item;
      entry.at = at;
    }
  }
  const result = new Map<string, SessionNeedsYou>();
  for (const [sessionId, { item, at, count: itemCount, answer }] of newest) {
    const inputCount = needsInput?.sessions[sessionId] ?? 0;
    const count = Math.max(itemCount, inputCount);
    const reason = needsYouReason(item);
    result.set(sessionId, {
      count,
      reason: count > 1 ? `${reason} · ${count - 1} more` : reason,
      newestAt: at,
      // needs-input lists open questions and approvals: both hold the agent.
      waitingOn: answer || inputCount > 0 ? 'answer' : 'review',
    });
  }
  for (const [sessionId, count] of Object.entries(needsInput?.sessions ?? {})) {
    if (count > 0 && !result.has(sessionId)) {
      result.set(sessionId, { count, reason: REASON_WITHOUT_TITLE.decision, newestAt: 0, waitingOn: 'answer' });
    }
  }
  return result;
}
