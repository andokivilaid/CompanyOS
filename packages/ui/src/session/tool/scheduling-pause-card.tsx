'use client';

/**
 * The paused-scheduling card, drawn in the transcript under the tool call that
 * armed a schedule while the workspace pauses its triggers: the `kortix_schedules`
 * tool, or `kortix loop` / `kortix triggers add` in the shell
 * (`toolCallScheduledTriggers`). A `list` that names this session's own
 * follow-ups or wake-ons draws it too ("Why didn't you remind me?"). The call says which schedules; the live state
 * (`useSchedulingState`) says whether the card shows, so a resume anywhere
 * hides it, also on an old transcript.
 *
 * Two ways out, each shown only to a viewer who holds its right: resume every
 * switch that is on (confirmed first), or let just these schedules run while
 * the rest stays paused. A viewer with neither right reads who can resume and
 * gets a link to the Triggers page. Once exempt, the card is one quiet line.
 *
 * Exported for every chat that renders tool calls (the session transcript, the
 * Bot chat): it needs only the project id.
 */

import type { ScheduledTriggerCall } from '@kortix/sdk';
import { qk, useResumeScheduling, useSchedulingPauseNotice, useTriggerPauseExempt } from '@kortix/sdk/react';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from '../../i18n';
import { HoverPrefetchLink } from '../../internal/components/hover-prefetch-link';
import { triggerHref } from '../../internal/lib/capability-tab-routes';
import { cn } from '../../lib/utils';
import { Alert, AlertActions, AlertContent, AlertDescription, AlertTitle } from '../../primitives/alert';
import { Button } from '../../primitives/button';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import Loading from '../../primitives/loading';
import { errorToast, successToast } from '../../primitives/toast';

const NO_IDS: ReadonlySet<string> = new Set();

export function SessionSchedulingPauseCard({
  projectId,
  triggers,
  className,
}: {
  projectId: string;
  /** The schedules one tool call armed (`toolCallScheduledTriggers(call)`). */
  triggers: readonly ScheduledTriggerCall[];
  className?: string;
}) {
  const t = useTranslations('schedulingPause');
  const queryClient = useQueryClient();
  const resume = useResumeScheduling(projectId);
  const exempt = useTriggerPauseExempt(projectId);
  const [exemptIds, setExemptIds] = useState<ReadonlySet<string>>(NO_IDS);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const notice = useSchedulingPauseNotice(projectId, triggers, exemptIds);

  if (notice.kind === 'hidden') return null;

  if (notice.kind === 'exempt') {
    return <p className={cn('text-muted-foreground text-xs', className)}>{t('exempt')}</p>;
  }

  const { pending, canResume, canExempt } = notice;
  // An owner or admin lifts the account's Pause all triggers; a manager can lift the project's own pause.
  const askWho = notice.resume.account ? t('askOwner') : t('askManager');
  const busy = resume.isPending || exempt.isPending;
  const body =
    pending.length > 1 ? t('bodyMany') : pending[0]?.kind === 'reminder' ? t('bodyReminder') : t('bodyTrigger');
  const manageHref = !canResume && !canExempt && pending[0] ? triggerHref(projectId, pending[0].id) : null;

  const onResume = () =>
    resume.mutate(notice.resume, {
      onSuccess: (state) => {
        // The state after the resume hides the card now, not after the refetch.
        queryClient.setQueryData(qk.project.schedulingState(projectId), state);
        // The workspace settings switch reads the account switch under its own key.
        void queryClient.invalidateQueries({ queryKey: ['account-automations'] });
        successToast(t('resumedToast'));
        setConfirmOpen(false);
      },
      onError: () => errorToast(t('resumeFailed')),
    });

  const onExempt = async () => {
    try {
      for (const trigger of pending) {
        await exempt.mutateAsync({ ref: trigger, exempt: true });
        setExemptIds((ids) => new Set([...ids, trigger.id]));
      }
    } catch {
      errorToast(t('exemptFailed'));
    }
  };

  return (
    <>
      <Alert variant="warning" className={className}>
        {/* The actions sit in the text column, under the sentence: full-size buttons that wrap on a
            narrow column, never beside the text where they would squeeze it. */}
        <AlertContent>
          <AlertTitle>{t('title')}</AlertTitle>
          <AlertDescription>
            {body}
            {!canResume && !canExempt ? ` ${askWho}` : null}
          </AlertDescription>
          {canResume || canExempt ? (
            <AlertActions className="mt-2.5 flex-wrap self-start">
              {canExempt ? (
                // The narrow, safe action for this task leads: only this schedule runs.
                <Button variant="default" disabled={busy} onClick={() => void onExempt()}>
                  {exempt.isPending ? <Loading className="size-3.5 shrink-0" /> : null}
                  {pending.length > 1 ? t('runThese') : t('runThisOne')}
                </Button>
              ) : null}
              {canResume ? (
                // The wide action is part of the warning surface: a warning tint, no white box, no border.
                <Button
                  variant="ghost"
                  className="bg-kortix-orange/15"
                  disabled={busy}
                  onClick={() => setConfirmOpen(true)}
                >
                  {t('resume')}
                </Button>
              ) : null}
            </AlertActions>
          ) : manageHref ? (
            <HoverPrefetchLink
              href={manageHref}
              className="text-foreground mt-1 w-fit text-sm font-medium underline-offset-2 hover:underline"
            >
              {t('viewTriggers')}
            </HoverPrefetchLink>
          ) : null}
        </AlertContent>
      </Alert>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={(open) => {
          if (!resume.isPending) setConfirmOpen(open);
        }}
        title={t('confirmTitle')}
        description={t('confirmDescription')}
        confirmLabel={t('confirmAction')}
        isPending={resume.isPending}
        onConfirm={onResume}
      />
    </>
  );
}
