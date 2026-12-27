'use client';

import { getNeedsYou, type NeedsYouItem, type NeedsYouResponse } from '@kortix/sdk';
import { qk, useNeedsYou, useReviewSummary, useSessionAsks } from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

/**
 * What waits on the person, for every surface that shows it: the Review page,
 * the sidebar and the agent rail, the settings nav, the session rows, the
 * spaces sidebar and the desktop tabs. All of them read one list,
 * `GET /needs-you`, so two surfaces never disagree. The review summary and the
 * open asks are the fallback, for a server that has no such list and for a
 * partial answer.
 */
export interface ReviewSessionSummary {
  /** Review items awaiting the person. The number to show is `useReviewNeedsYouCount`. */
  totalNeedsYou: number;
  /** `needs_you` count keyed by `origin_session_id`. Sessions with nothing pending are absent. */
  needsYouBySession: Record<string, number>;
  /** How many items Waiting and Done hold. Absent until read, or from an older server. */
  segmentTotals?: { waiting: number; done: number };
}

const EMPTY_SUMMARY: ReviewSessionSummary = { totalNeedsYou: 0, needsYouBySession: {} };

/**
 * The server's review counts (`GET /review/summary`, polled every 60 s), never
 * the inbox list: the counts cost the same with 5 or 5,000 finished items
 * (KRTX-2316). The page reads the Waiting and Done totals from it.
 */
export function useReviewSessionSummary(
  projectId: string,
  options?: { enabled?: boolean },
): ReviewSessionSummary {
  const { data } = useReviewSummary(projectId, {
    enabled: options?.enabled,
    refetchInterval: 60_000,
  });
  return useMemo(
    () =>
      data
        ? {
            totalNeedsYou: data.needs_you_total,
            needsYouBySession: data.needs_you_by_session,
            segmentTotals: data.segment_totals,
          }
        : EMPTY_SUMMARY,
    [data],
  );
}

type OpenAsk = { kind: string; session_id?: string | null; surface_session_id?: string | null };

/** Goals and Bot tasks are in the needs-you list, but Review does not hold them. */
export function isReviewNeed(item: Pick<NeedsYouItem, 'kind'>): boolean {
  return item.kind !== 'goal' && item.kind !== 'task_ready';
}

/** The list answered, and the stores Review is made of are all in it. */
export function isCompleteReviewFeed(feed: NeedsYouResponse | undefined): boolean {
  return (
    feed?.review_total != null &&
    !feed.failed_sources?.some((source) => source === 'review' || source === 'asks')
  );
}

/**
 * The Review count without the needs-you list: the review summary, plus the
 * open asks that are not connector approvals (the summary has those). Pure.
 */
export function reviewNeedsYouTotal(
  reviewNeedsYou: number,
  asks: readonly { kind: string }[] | undefined,
): number {
  return reviewNeedsYou + (asks?.filter((ask) => ask.kind !== 'approval').length ?? 0);
}

/**
 * How many things wait in each session. An item counts once per session: under
 * the session that asked and, when a helper session asked, under the session
 * the person has open. Pure.
 */
export function needsBySession(
  items: readonly { session_id?: string | null; surface_session_id?: string | null }[],
  start: Record<string, number> = {},
): Record<string, number> {
  const counts = { ...start };
  for (const item of items) {
    for (const id of new Set([item.session_id, item.surface_session_id])) {
      if (id) counts[id] = (counts[id] ?? 0) + 1;
    }
  }
  return counts;
}

/** The kinds a person answers rather than reviews. */
const ANSWER_KINDS = new Set(['question', 'permission', 'approval', 'access', 'grant', 'join']);

const MAX_MORE_PAGES = 10;

/** Every open item, page after page: a list past 200 items still marks its older sessions. */
async function readMore(projectId: string, cursor: string): Promise<NeedsYouItem[]> {
  const items: NeedsYouItem[] = [];
  let next: string | null | undefined = cursor;
  for (let page = 0; next && page < MAX_MORE_PAGES; page++) {
    const res: NeedsYouResponse = await getNeedsYou(projectId, { cursor: next });
    items.push(...res.items);
    next = res.next_cursor;
  }
  return items;
}

export interface ReviewNeeds {
  /** What waits on the person in Review. The one number every surface shows. */
  total: number;
  /** A store did not answer, so `total` may be too low. */
  incomplete: boolean;
}

/** The count with its honesty mark. `useReviewNeedsYouCount` is the number alone. */
export function useReviewNeeds(projectId: string): ReviewNeeds {
  const enabled = !!projectId;
  const { data: feed, isError } = useNeedsYou(projectId, { enabled });
  const complete = isCompleteReviewFeed(feed);
  const fallback = enabled && !complete && (isError || feed != null);
  const summary = useReviewSessionSummary(projectId, { enabled: fallback });
  const asks = useSessionAsks(projectId, { enabled: fallback }).data?.asks;
  if (feed && complete) return { total: feed.review_total!, incomplete: false };
  return {
    total: fallback ? reviewNeedsYouTotal(summary.totalNeedsYou, asks) : 0,
    incomplete: !!feed?.failed_sources?.some((source) => source === 'review' || source === 'asks'),
  };
}

export function useReviewNeedsYouCount(projectId: string): number {
  return useReviewNeeds(projectId).total;
}

function useSessionNeeds(projectId: string): { items: NeedsYouItem[] | null; asks: readonly OpenAsk[]; bySession: Record<string, number> } {
  const enabled = !!projectId;
  const { data: feed, isError } = useNeedsYou(projectId, { enabled });
  const complete = isCompleteReviewFeed(feed);
  const cursor = feed && complete ? feed.next_cursor : null;
  const { data: more } = useQuery({
    queryKey: [...qk.project.needsYou(projectId), 'more', cursor ?? ''],
    queryFn: () => readMore(projectId, cursor!),
    enabled: enabled && !!cursor,
    staleTime: 60_000,
    placeholderData: (previous: NeedsYouItem[] | undefined) => previous,
  });
  const fallback = enabled && !complete && (isError || feed != null);
  const summary = useReviewSessionSummary(projectId, { enabled: fallback });
  const asks = useSessionAsks(projectId, { enabled: fallback }).data?.asks;
  return useMemo(
    () => ({
      items: feed && complete ? [...feed.items, ...(cursor ? (more ?? []) : [])].filter(isReviewNeed) : null,
      asks: fallback ? (asks ?? []) : [],
      bySession: fallback ? summary.needsYouBySession : {},
    }),
    [complete, feed, cursor, more, fallback, asks, summary.needsYouBySession],
  );
}

/**
 * What waits on the viewer, by session, for the session lists. A positive
 * count makes the row `needs-you` (`sessionDisplayStatus`). Two things in one
 * session count as two.
 */
export function useSessionNeedsYouCounts(projectId: string): Record<string, number> {
  const { items, asks, bySession } = useSessionNeeds(projectId);
  return useMemo(
    () => (items ? needsBySession(items) : needsBySession(asks.filter((ask) => ask.kind !== 'approval'), bySession)),
    [items, asks, bySession],
  );
}

/**
 * Sessions with an open question, permission, approval or access request: the
 * `needs-you` rows that wait on an answer rather than a review.
 */
export function useSessionsAwaitingAnswer(projectId: string): ReadonlySet<string> {
  const { items, asks } = useSessionNeeds(projectId);
  return useMemo(
    () => new Set(Object.keys(needsBySession(items ? items.filter((item) => ANSWER_KINDS.has(item.kind)) : asks))),
    [items, asks],
  );
}
