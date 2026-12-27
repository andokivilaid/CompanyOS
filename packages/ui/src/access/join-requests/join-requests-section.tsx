'use client';

/**
 * People asking to join the workspace, in Review: Approve makes them a Member,
 * Decline closes the request. Renders nothing while nobody asks, and for a
 * viewer who may not manage members.
 */

import {
  approveProjectAccessRequest,
  listProjectAccessRequests,
  PROJECT_ACTIONS,
  rejectProjectAccessRequest,
} from '@kortix/sdk';
import { contract, qk } from '@kortix/sdk/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { useLocale, useTranslations } from '../../i18n';
import { relativeTime } from '../../internal/lib/relative-time';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { ErrorState } from '../../primitives/error-state';
import { Label } from '../../primitives/label';
import Loading from '../../primitives/loading';
import { errorToast, successToast } from '../../primitives/toast';
import { UserAvatar } from '../../primitives/user-avatar';

/** The open requests to join, when the viewer may decide them. */
function useJoinRequests(workspaceId: string) {
  const canManage = useProjectCan(workspaceId, PROJECT_ACTIONS.PROJECT_MEMBERS_MANAGE).allowed === true;
  const query = useQuery({
    queryKey: qk.project.accessRequests(workspaceId),
    queryFn: () => listProjectAccessRequests(workspaceId, { showErrors: false }),
    ...contract('inventory'),
    enabled: canManage,
  });
  return { ...query, requests: (query.data?.requests ?? []).filter((request) => request.status === 'pending') };
}

export function JoinRequestsSection({
  workspaceId,
  highlightId,
}: {
  workspaceId: string;
  /** The request a link named (`?id=join:<id>`). */
  highlightId?: string | null;
}) {
  const t = useTranslations('grantRequests');
  const locale = useLocale();
  const client = useQueryClient();
  const { requests, isError, refetch } = useJoinRequests(workspaceId);

  const decide = useMutation({
    mutationFn: ({ id, approve }: { id: string; approve: boolean }) =>
      approve ? approveProjectAccessRequest(workspaceId, id, 'member') : rejectProjectAccessRequest(workspaceId, id),
    onSuccess: (_result, { approve }) => successToast(t(approve ? 'join.approvedToast' : 'join.declinedToast')),
    onError: (error: Error) => errorToast(error.message || t('failed')),
    // Refused too: somebody else may have decided it.
    onSettled: () => {
      for (const queryKey of [
        qk.project.accessRequests(workspaceId),
        qk.project.needsYou(workspaceId),
        ['account-members'],
        ['account-invites'],
      ]) {
        void client.invalidateQueries({ queryKey });
      }
    },
  });

  if (isError) return <ErrorState size="sm" title={t('join.loadFailed')} action={<Button variant="outline" onClick={() => void refetch()}>{t('join.retry')}</Button>} />;
  if (requests.length === 0) return null;

  return (
    <section className="space-y-2" data-testid="join-requests">
      <Label>{t('join.title', { count: requests.length })}</Label>
      <ul className="bg-popover divide-y rounded-lg border">
        {requests.map((request) => (
          <li
            key={request.request_id}
            aria-current={request.request_id === highlightId ? 'true' : undefined}
            className={cn('flex items-center gap-3 px-4 py-2.5', request.request_id === highlightId && 'bg-muted')}
          >
            <UserAvatar email={request.requester_email} size="sm" />
            <span className="min-w-0 flex-1">
              <span className="text-foreground block text-sm wrap-anywhere">{request.requester_email}</span>
              <span className="text-muted-foreground block truncate text-xs">
                {request.message ? `${request.message} · ` : ''}
                {t('askedAgo', { time: relativeTime(request.created_at, locale) })}
              </span>
            </span>
            {decide.isPending && decide.variables?.id === request.request_id ? (
              <Loading className="text-muted-foreground size-4 shrink-0" />
            ) : null}
            <Button
              variant="ghost"
              disabled={decide.isPending}
              onClick={() => decide.mutate({ id: request.request_id, approve: false })}
            >
              {t('join.decline')}
            </Button>
            <Button
              variant="outline"
              disabled={decide.isPending}
              onClick={() => decide.mutate({ id: request.request_id, approve: true })}
            >
              {t('approve')}
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
