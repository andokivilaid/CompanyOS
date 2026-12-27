'use client';

/**
 * Access requests in Review: what a person or an agent asked for, with
 * Approve / Deny on each request the viewer may decide. Approve grants it with the viewer's own authority; when the viewer
 * may not, the API refuses and the row shows that message. The viewer's own
 * requests show "Waiting for a decision" instead. Renders nothing while no
 * request is open. Workspace settings › Members
 * shows only those (`ownOnly`). `highlightId` (the link `?id=request:<id>`)
 * scrolls to that row and marks it.
 */

import type { GrantRequest } from '@kortix/sdk';
import { useGrantRequests } from '@kortix/sdk/react';
import { agentDisplayName } from '@kortix/shared';
import { useEffect, useRef, useState } from 'react';

import { useLocale, useTranslations } from '../../i18n';
import { AgentMark } from '../../internal/components/agent-mark';
import { cn } from '../../internal/lib/utils';
import { relativeTime } from '../../internal/lib/relative-time';
import { Button } from '../../primitives/button';
import { Label } from '../../primitives/label';
import Loading from '../../primitives/loading';
import { successToast } from '../../primitives/toast';
import { UserAvatar } from '../../primitives/user-avatar';
import { useUiViewerId } from '../../providers/ui-provider';

export function GrantRequestsSection({
  workspaceId,
  currentUserId: suppliedUserId,
  personEmail,
  highlightId,
  sessionlessOnly,
  ownOnly,
  className,
}: {
  workspaceId: string;
  /** Only requests no session carries: Review lists a session's requests as its asks already. */
  sessionlessOnly?: boolean;
  /** Only what the viewer asked for: settings shows those, Review decides the rest. */
  ownOnly?: boolean;
  currentUserId?: string | null;
  /** The email of a member, by user id, when the viewer may list members. */
  personEmail?: (userId: string) => string | null | undefined;
  /** The request a link named (`?request=<id>`). */
  highlightId?: string | null;
  className?: string;
}) {
  const t = useTranslations('grantRequests');
  const locale = useLocale();
  const viewerId = useUiViewerId();
  const currentUserId = suppliedUserId ?? viewerId;
  const query = useGrantRequests(workspaceId);
  const isOwn = (request: GrantRequest) =>
    request.requester_type === 'user' && !!currentUserId && request.requester_user_id === currentUserId;
  const requests = (query.data?.requests ?? []).filter(
    (request) => request.status === 'open' && (!sessionlessOnly || !request.session_id) && (!ownOnly || isOwn(request)),
  );
  const [errors, setErrors] = useState<Record<string, string>>({});

  const listRef = useRef<HTMLUListElement>(null);
  const highlighted = highlightId && requests.some((request) => request.request_id === highlightId) ? highlightId : null;
  useEffect(() => {
    if (!highlighted) return;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-request-id="${CSS.escape(highlighted)}"]`)
      ?.scrollIntoView({ block: 'center' });
  }, [highlighted]);

  if (requests.length === 0) return null;

  const decide = (request: GrantRequest, decision: 'allow' | 'deny') => {
    setErrors(({ [request.request_id]: _cleared, ...rest }) => rest);
    query.decide.mutate(
      { requestId: request.request_id, decision },
      {
        onSuccess: (answer) => {
          if (answer.outcome === 'held') successToast(t('held'));
        },
        onError: (error) =>
          setErrors((prev) => ({ ...prev, [request.request_id]: error instanceof Error && error.message ? error.message : t('failed') })),
      },
    );
  };

  const who = (request: GrantRequest) => {
    if (request.requester_type === 'agent') return agentDisplayName(request.agent_name ?? '');
    return (request.requester_user_id && personEmail?.(request.requester_user_id)) || request.requester_name || t('member');
  };

  const resource = (request: GrantRequest) => {
    const type = t(`types.${request.resource_type}`);
    if (request.resource_type !== 'folder') return t('resource', { type, id: request.resource_name || request.resource_id });
    // A folder is `<drive id>:<path>`: the path is what a person recognises.
    const path = request.resource_id.includes(':') ? request.resource_id.slice(request.resource_id.indexOf(':') + 1) : request.resource_id;
    return t('resourceLevel', { type, id: path || '/', level: t(`levels.${request.level}`) });
  };

  return (
    <section className={cn('space-y-2', className)} data-testid="grant-requests">
      <Label>{t('title', { count: requests.length })}</Label>
      <ul ref={listRef} className="bg-popover divide-y rounded-lg border">
        {requests.map((request) => {
          const own = isOwn(request);
          const busy = query.decide.isPending && query.decide.variables?.requestId === request.request_id;
          const error = errors[request.request_id];
          return (
            <li
              key={request.request_id}
              data-request-id={request.request_id}
              aria-current={request.request_id === highlighted ? 'true' : undefined}
              className={cn(
                'flex items-center gap-3 px-4 py-2.5 transition-colors duration-fast',
                request.request_id === highlighted && 'bg-muted',
              )}
            >
              <span className="flex w-5 shrink-0 justify-center">
                {request.requester_type === 'agent' && request.agent_name ? (
                  <AgentMark slug={request.agent_name} size={14} />
                ) : (
                  <UserAvatar email={(request.requester_user_id && personEmail?.(request.requester_user_id)) || ''} size="sm" />
                )}
              </span>
              <span className="min-w-0 flex-1">
                <span className="text-foreground block truncate text-sm">
                  {own ? [t('you'), resource(request)].join(' · ') : t('rowTitle', { who: who(request), resource: resource(request) })}
                </span>
                <span className="text-muted-foreground block truncate text-xs">
                  {request.reason ? `${request.reason} — ` : ''}
                  {t('askedAgo', { time: relativeTime(request.asked_at, locale) })}
                </span>
                {error ? (
                  <span role="alert" className="text-destructive block text-xs">
                    {error}
                  </span>
                ) : null}
              </span>
              {own ? (
                <span className="text-muted-foreground shrink-0 text-xs">{t('waiting')}</span>
              ) : (
                <>
                  {busy ? <Loading className="text-muted-foreground size-4 shrink-0" /> : null}
                  <Button variant="ghost" disabled={query.decide.isPending} onClick={() => decide(request, 'deny')}>
                    {t('deny')}
                  </Button>
                  <Button variant="outline" disabled={query.decide.isPending} onClick={() => decide(request, 'allow')}>
                    {t('approve')}
                  </Button>
                </>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
