'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  decideGrantRequest,
  listGrantRequests,
  requestAccess,
  type GrantLevel,
  type GrantResourceType,
} from '../core/rest/projects-client';
import { contract } from './query-contracts';
import { qk } from './query-keys';

/**
 * The open access requests of a workspace: a person's own, plus the ones the
 * person may decide. `decide` allows or denies one with the caller's own
 * authority; a refusal (`grant_decider_not_allowed`) rejects with the API
 * message and leaves the request open. A decision also settles the agent's ask,
 * so the asks and Needs you refresh with the list. `refetchInterval` polls while
 * a caller waits for the decision of their own request.
 */
export function useGrantRequests(workspaceId: string | null | undefined, options: { enabled?: boolean; refetchInterval?: number } = {}) {
  const queryClient = useQueryClient();
  const id = workspaceId ?? '';
  const query = useQuery({
    queryKey: qk.project.grantRequests(id),
    queryFn: () => listGrantRequests(id),
    enabled: !!workspaceId && (options.enabled ?? true),
    ...contract('inventory'),
    ...(options.refetchInterval === undefined ? {} : { refetchInterval: options.refetchInterval }),
  });
  const decide = useMutation({
    mutationFn: (args: { requestId: string; decision: 'allow' | 'deny' }) =>
      decideGrantRequest(id, args.requestId, args.decision),
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: qk.project.grantRequests(id) }),
        queryClient.invalidateQueries({ queryKey: qk.project.asks(id) }),
        queryClient.invalidateQueries({ queryKey: qk.project.needsYou(id) }),
      ]),
  });
  return { ...query, decide };
}

/**
 * Ask for access to one resource as the caller. Pass `requestAccessOf(error)`
 * with an optional `reason`. Resolves to the open request; asking again for
 * the same thing resolves to the same one.
 */
export function useRequestAccess(workspaceId: string | null | undefined) {
  const queryClient = useQueryClient();
  const id = workspaceId ?? '';
  return useMutation({
    mutationFn: (input: { resourceType: GrantResourceType; resourceId: string; level?: GrantLevel; reason?: string }) =>
      requestAccess(id, input),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: qk.project.grantRequests(id) }),
  });
}
