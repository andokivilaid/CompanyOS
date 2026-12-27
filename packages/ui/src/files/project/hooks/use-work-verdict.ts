'use client';

import { actReviewItem, type ApiReviewItem, type ReviewWorkAction } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { invalidateReviewInbox } from './use-review-items';

/**
 * One person's response to one version of a submitted output, for every surface
 * that takes it (the full review and the card docked on the chat input). A
 * response whose outcome is unknown keeps its key: sending the same words again
 * is the same request, never a second one.
 */
export function useWorkVerdict(projectId: string, itemId: string, onDone?: (row: ApiReviewItem) => void) {
  const qc = useQueryClient();
  const retry = useRef<{ payload: string; key: string } | null>(null);
  const busy = useRef(false);
  // The person can close the review, or step to another, before the answer lands.
  const shown = useRef<string | null>(null);
  useEffect(() => {
    shown.current = itemId;
    return () => {
      shown.current = null;
    };
  }, [itemId]);
  const act = useMutation({
    mutationFn: (action: ReviewWorkAction) => actReviewItem(projectId, itemId, action),
    onSuccess: (row) => {
      retry.current = null;
      qc.setQueryData([...qk.project.reviewItemsScope(projectId), 'item', itemId], row);
      if (shown.current === itemId) onDone?.(row);
    },
    onSettled: () => invalidateReviewInbox(qc, projectId),
    // Each surface says it beside the control and keeps the note: no toast on top of it.
    onError: () => {},
  });
  const send = async (body: Omit<ReviewWorkAction, 'key'>) => {
    if (busy.current) return;
    const payload = JSON.stringify(body);
    if (payload !== retry.current?.payload) retry.current = { payload, key: crypto.randomUUID() };
    busy.current = true;
    try {
      await act.mutateAsync({ ...body, key: retry.current.key });
    } catch {
      // Keep the note and the same request key when retrying an unknown outcome.
    } finally {
      busy.current = false;
    }
  };
  return { send, isPending: act.isPending, isError: act.isError, reset: act.reset };
}
