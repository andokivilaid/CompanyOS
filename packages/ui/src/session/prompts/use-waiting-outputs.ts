'use client';

import { reviewItemsOf, useReviewItemPages } from '@kortix/sdk/react';
import { useEffect, useMemo, useRef } from 'react';

import type { WaitingOutput } from './session-review-prompt';

const NONE: WaitingOutput[] = [];

/**
 * The outputs of one session that wait on this person, newest first. It reads
 * more often while the agent works, and once more when a turn ends, so an
 * output it submitted shows with its reply. No flag check: an output submitted
 * before the flag went off can still be decided.
 */
export function useWaitingOutputs(
  projectId: string | undefined,
  sessionId: string | undefined,
  { enabled, busy }: { enabled: boolean; busy: boolean },
): WaitingOutput[] {
  const on = enabled && Boolean(projectId && sessionId);
  const { data, refetch } = useReviewItemPages(
    projectId ?? '',
    { sessionId, segment: 'needs_you', kind: 'output' },
    { enabled: on, refetchInterval: busy ? 10_000 : 60_000 },
  );
  const wasBusy = useRef(busy);
  useEffect(() => {
    if (wasBusy.current && !busy && on) void refetch();
    wasBusy.current = busy;
  }, [busy, on, refetch]);
  return useMemo(() => {
    if (!on) return NONE;
    const waiting = reviewItemsOf(data).filter((item) => item?.metadata?.work && item.status === 'needs_you');
    return waiting.length > 0 ? waiting.map((item) => ({ id: item.review_item_id, title: item.title, item })) : NONE;
  }, [data, on]);
}
