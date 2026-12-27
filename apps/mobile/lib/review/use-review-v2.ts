/**
 * use-review-v2 — Review v2's server calls on mobile, as web makes them:
 * reply to the change's session (`replyToChangeRequest`, C5), set a change's
 * risk level (`setChangeRequestRisk`, C9).
 * Every write refetches the review reads after it settles.
 */
import {
  replyToChangeRequest,
  setChangeRequestRisk,
  type ChangeRequestReplyInput,
  type ChangeRequestRiskInput,
} from '@kortix/sdk';
import { useMutation, useQueryClient } from '@tanstack/react-query';

import { invalidateReviewItems } from './use-review';

/** Send one reply to a change's origin session. Rejects with the API error. */
export function useReplyToChangeRequest(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ crId, input }: { crId: string; input: ChangeRequestReplyInput }) =>
      replyToChangeRequest(projectId, crId, input),
    onSettled: () => invalidateReviewItems(queryClient, projectId),
  });
}

/** Set a change's risk level. A refusal rejects with `CR_RISK_OVERRIDE_REFUSED` and its `reason`. */
export function useSetChangeRequestRisk(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ crId, input }: { crId: string; input: ChangeRequestRiskInput }) =>
      setChangeRequestRisk(projectId, crId, input),
    onSettled: () => invalidateReviewItems(queryClient, projectId),
  });
}
