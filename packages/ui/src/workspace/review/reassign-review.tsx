'use client';

import { actReviewItem, getReviewItem, type ApiReviewWork } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CaretDownIcon } from '@phosphor-icons/react';
import { useState } from 'react';
import { useTranslations } from '../../i18n';
import { AgentMark } from '../../internal/components/agent-mark';
import { useAccountMembers } from '../../internal/account-hub/use-account-members';
import { useBillingAccountId } from '../../internal/stores/billing-account-context';
import { useUiViewerId } from '../../providers/ui-provider';
import { Avatar, AvatarFallback, AvatarImage } from '../../primitives/avatar';
import { Button } from '../../primitives/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import { invalidateReviewInbox } from '../../files/project/hooks/use-review-items';

const MAX_CANDIDATES = 60;

/** How long an agent takes at most to look at a version. After that the review reads as the person's again. */
const AGENT_LOOKS_MS = 3 * 60_000;

/** The agent looking at this version right now, or null. */
export function agentLooking(work: ApiReviewWork, status: string, now = Date.now()) {
  if (status !== 'needs_you' || !work.agent_reviewer) return null;
  const asked = work.events.findLast((event) => event.kind === 'submitted' || event.kind === 'assign_agent');
  return asked && now - new Date(asked.at).getTime() < AGENT_LOOKS_MS ? work.agent_reviewer : null;
}

export function ReassignReview({
  projectId,
  itemId,
  work,
  status,
  editable,
  disabled,
}: {
  projectId: string;
  itemId: string;
  work: ApiReviewWork;
  status: string;
  editable: boolean;
  disabled?: boolean;
}) {
  const t = useTranslations('hardcodedUi.reviewWork');
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const viewer = useUiViewerId();
  const { emailByUserId, avatarByUserId } = useAccountMembers(useBillingAccountId());
  // At most 60 candidates (3 checks of 20): each one is a full permission check on the server.
  const members = [...emailByUserId.keys()].filter((id) => id !== work.reviewer_id).slice(0, MAX_CANDIDATES);
  const reviewers = useQuery({
    queryKey: ['reviewers', projectId, itemId, work.revision, work.reviewer_id, members],
    enabled: open && editable && !!work.can_act,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }) => {
      const eligible = { people: [] as string[], agents: [] as { id: string; name: string }[] };
      // One read even with no other member: the agents come with it.
      for (let i = 0; i === 0 || i < members.length; i += 20) {
        signal.throwIfAborted();
        const { review_item } = await getReviewItem(projectId, itemId, {
          reviewerIds: members.slice(i, i + 20),
        });
        eligible.people.push(...(review_item.metadata.work?.eligible_reviewer_ids ?? []));
        eligible.agents = review_item.metadata.work?.eligible_reviewer_agents ?? [];
      }
      return eligible;
    },
  });
  const assign = useMutation({
    mutationFn: (to: { reviewer_id: string } | { reviewer_agent: string }) =>
      actReviewItem(projectId, itemId, {
        verdict: 'reviewer_id' in to ? 'reassign' : 'assign_agent',
        revision: work.revision,
        ...to,
        key: crypto.randomUUID(),
      }),
    onSuccess: (row) => {
      qc.setQueryData([...qk.project.reviewItemsScope(projectId), 'item', itemId], row);
    },
    onSettled: () => invalidateReviewInbox(qc, projectId),
  });
  const email = emailByUserId.get(work.reviewer_id);
  const avatar = avatarByUserId.get(work.reviewer_id);
  const name = viewer === work.reviewer_id ? t('you') : email?.split('@')[0];
  const { agents = [], people = [] } = reviewers.data ?? {};
  const looking = agentLooking(work, status);
  const canAssign = editable && work.can_act;
  if (!name && !canAssign) return null;
  const identity = (
    <>
      <span className="text-muted-foreground">{t('reviewer')}</span>
      {looking ? (
        <>
          <AgentMark slug={looking.id} size={14} hint={false} />
          <span className="text-foreground max-w-40 truncate">{looking.name}</span>
        </>
      ) : name && (
        <>
          <Avatar aria-hidden className="size-5">
            {avatar && <AvatarImage src={avatar} alt="" />}
            <AvatarFallback className="text-xs">{(email || name).slice(0, 1).toUpperCase()}</AvatarFallback>
          </Avatar>
          <span className="text-foreground max-w-40 truncate" title={email}>{name}</span>
        </>
      )}
    </>
  );
  if (!canAssign) {
    return (
      <span role="group" aria-label={t('reviewer')} className="ms-2 inline-flex min-w-0 items-center gap-1.5">
        {identity}
      </span>
    );
  }
  return (
    <>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            className="min-w-0 gap-1.5"
            aria-label={[t('reassign'), t('reviewer'), name].filter(Boolean).join(' ')}
            title={t('reassign')}
            disabled={disabled || assign.isPending}
          >
            {identity}
            <CaretDownIcon className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          {reviewers.isFetching || reviewers.isError || !(agents.length + people.length) ? (
            <DropdownMenuItem disabled>
              {t(reviewers.isFetching ? 'checkingReviewers' : reviewers.isError ? 'reassignFailed' : 'noReviewers')}
            </DropdownMenuItem>
          ) : (
            <>
              {agents.length > 0 && (
                <DropdownMenuGroup>
                  <DropdownMenuLabel>{t('agents')}</DropdownMenuLabel>
                  {agents.map((agent) => (
                    <DropdownMenuItem
                      key={agent.id}
                      disabled={disabled || assign.isPending}
                      onSelect={() => assign.mutate({ reviewer_agent: agent.id })}
                    >
                      <AgentMark slug={agent.id} size={14} hint={false} />
                      {agent.name}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuGroup>
              )}
              {people.length > 0 && (
                <DropdownMenuGroup>
                  <DropdownMenuLabel>{t('people')}</DropdownMenuLabel>
                  {people.map((id) => (
                    <DropdownMenuItem key={id} disabled={disabled || assign.isPending} onSelect={() => assign.mutate({ reviewer_id: id })}>
                      <Avatar aria-hidden className="size-3.5">
                        {avatarByUserId.get(id) && <AvatarImage src={avatarByUserId.get(id)!} alt="" />}
                        <AvatarFallback className="text-xs">{(emailByUserId.get(id) ?? '?').slice(0, 1).toUpperCase()}</AvatarFallback>
                      </Avatar>
                      {emailByUserId.get(id)}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuGroup>
              )}
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {assign.isError && (
        <span role="alert" className="text-destructive text-sm">
          {t('reassignFailed')}
        </span>
      )}
    </>
  );
}
