'use client';

import type { ApiReviewWork, ApiReviewWorkEvent } from '@kortix/sdk';
import { EyeIcon, HourglassIcon } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import { useLocale, useTranslations } from '../../i18n';
import { useAccountMembers } from '../../internal/account-hub/use-account-members';
import { agentDisplayName } from '@kortix/shared';
import { timeAgo } from '../../internal/lib/relative-time';
import { AgentMark } from '../../internal/components/agent-mark';
import { useBillingAccountId } from '../../internal/stores/billing-account-context';
import { CaretRightSolidIcon } from '../../icons/caret-right-solid';
import { cn } from '../../lib/utils';
import { Avatar, AvatarFallback, AvatarImage } from '../../primitives/avatar';
import { Button } from '../../primitives/button';
import { Disclosure, DisclosureContent, DisclosureTrigger } from '../../primitives/disclosure';
import { Hint } from '../../primitives/hint';
import { useUiViewerId } from '../../providers/ui-provider';
import { ReviewFile } from './review-file';

/** The output a note is on, as its version called it. */
function fileOf(work: ApiReviewWork, event: ApiReviewWorkEvent, path: string) {
  const version = work.events.find((e) => e.revision === event.revision && e.files);
  return version?.files?.find((file) => file.path === path) ?? { path };
}

const ROW = 'flex min-h-[29px] items-center gap-2 text-sm';
const FOLD =
  'focus-visible:ring-ring hover:text-foreground duration-fast min-w-0 cursor-pointer rounded-sm text-start outline-none select-none transition-colors focus-visible:ring-2';

function Caret({ open }: { open: boolean }) {
  return <CaretRightSolidIcon aria-hidden className={cn('text-muted-foreground size-3.5 shrink-0', open && 'rotate-90')} />;
}

/**
 * What has happened to this work, newest first, with what it waits for on top.
 * Each version folds, and so does each line that carries a note.
 */
export function WorkActivity({ work, agent, now: waitingFor, viewing, titled = true, onOpen, onResend, describe }: {
  work: ApiReviewWork;
  agent: string;
  /** What the work waits for now. Absent: it is decided. */
  now?: string;
  /** The version on screen. */
  viewing: number;
  /** False in a side panel, which has its name on top already. */
  titled?: boolean;
  onOpen: (event: Pick<ApiReviewWorkEvent, 'revision' | 'anchor'>) => void;
  /** Sends the answer the agent never got again. Only the reviewer is offered it. */
  onResend?: () => void;
  describe: (anchor: NonNullable<ApiReviewWorkEvent['anchor']>) => string;
}) {
  const t = useTranslations('hardcodedUi.reviewWork');
  const locale = useLocale();
  const viewer = useUiViewerId();
  const { emailByUserId, avatarByUserId } = useAccountMembers(useBillingAccountId());
  const events = work.events.slice().reverse();
  const versions = [...new Set(events.map((event) => event.revision))].sort((a, b) => b - a);
  // What the person folded or opened, by version and by event. The rest keeps its default: the latest version, and the latest note with the version it is on.
  const [folds, setFolds] = useState<Record<string, boolean>>({});
  const latestNote = events.find((event) => event.feedback);
  const fold = (key: string, start: boolean) => ({
    open: folds[key] ?? start,
    onOpenChange: (open: boolean) => setFolds((prev) => ({ ...prev, [key]: open })),
  });
  // The ages move on by themselves while the page stays open.
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 60_000);
    return () => clearInterval(timer);
  }, []);
  const name = (id: string) => emailByUserId.get(id)?.split('@')[0] || (viewer === id ? t('you') : t('reviewer'));

  const line = (event: ApiReviewWorkEvent) => {
    const bot = event.agent_name || (event.kind === 'submitted' ? agent : undefined);
    const actor = bot ? agentDisplayName(bot) : name(event.actor_id);
    const avatar = !bot && avatarByUserId.get(event.actor_id);
    const to =
      event.kind === 'reassign' && event.reviewer_id ? name(event.reviewer_id)
      : event.kind === 'assign_agent' && event.reviewer_agent ? agentDisplayName(event.reviewer_agent)
      : null;
    const did = t(`did.${event.kind}`) + (to ? ` → ${to}` : '');
    const place = event.anchor && describe(event.anchor);
    const opens = !!(event.feedback || event.anchor);
    const state = fold(event.id, event.id === latestNote?.id);
    const words = (
      <>
        <span className="min-w-0 text-pretty wrap-anywhere" title={`${(!bot && emailByUserId.get(event.actor_id)) || actor} ${did}`}>
          <span className="text-foreground">{actor}</span> {did}
        </span>
        {opens ? <Caret open={state.open} /> : null}
      </>
    );
    return (
      <li key={event.id} className="text-muted-foreground">
        <Disclosure {...state}>
          <div className={ROW}>
            <span className="flex size-6 shrink-0 items-center justify-center">
              {bot ? <AgentMark slug={bot} hint={false} /> : (
                <Avatar size="sm">
                  {avatar && <AvatarImage src={avatar} alt="" />}
                  <AvatarFallback className="text-xs">{actor.slice(0, 1).toUpperCase()}</AvatarFallback>
                </Avatar>
              )}
            </span>
            {opens ? (
              <DisclosureTrigger>
                <button type="button" className={cn(FOLD, 'flex flex-1 items-center gap-1')}>{words}</button>
              </DisclosureTrigger>
            ) : (
              <span className="flex min-w-0 flex-1">{words}</span>
            )}
            <time className="shrink-0 text-xs tabular-nums" dateTime={event.at} title={new Date(event.at).toLocaleString(locale)}>{timeAgo(event.at, locale)}</time>
          </div>
          <DisclosureContent>
            <div className="text-foreground space-y-2 ps-8 pt-0.5 pb-3 text-sm wrap-anywhere">
              {event.feedback ? <p className="text-pretty whitespace-pre-wrap">{event.feedback}</p> : null}
              {event.anchor ? (
                <Button variant="secondary" size="sm" className="max-w-full text-xs" onClick={() => onOpen(event)}>
                  <ReviewFile file={fileOf(work, event, event.anchor.path)} />
                  {place && <span className="max-w-1/2 truncate">{place}</span>}
                </Button>
              ) : null}
            </div>
          </DisclosureContent>
        </Disclosure>
        {/* A note that arrived needs no line; one that waits or failed does, folded or not. */}
        {event.delivery && event.delivery !== 'sent' && !(event.delivery === 'pending' && event.revision < work.revision) ? (
          <p className="flex items-center gap-2 ps-8 pb-2 text-xs">
            {t(`delivery.${event.delivery}`)}
            {/* A rejection can be kept from the agent on purpose: nothing was queued, so nothing can go again. */}
            {event.delivery === 'failed' && event.kind !== 'reject' && event.revision === work.revision && viewer === work.reviewer_id && onResend ? (
              <Button variant="outline" size="xs" onClick={onResend}>{t('delivery.resend')}</Button>
            ) : null}
          </p>
        ) : null}
      </li>
    );
  };

  return (
    <section aria-label={t('history')} data-testid="work-activity" className={cn('max-w-2xl', titled && 'pt-3')}>
      {titled ? <h2 className="pb-1 text-sm font-medium">{t('history')}</h2> : null}
      {waitingFor ? (
        <p data-testid="work-activity-now" className={cn(ROW, 'text-muted-foreground')}>
          <span className="flex size-6 shrink-0 items-center justify-center"><HourglassIcon className="size-4" /></span>
          {waitingFor}
        </p>
      ) : null}
      {versions.map((number) => {
        const state = fold(`v${number}`, number === work.revision || number === latestNote?.revision);
        const label = t('version', { number });
        const view = t('viewVersion', { number });
        return (
          <Disclosure key={number} {...state} className="group/version pt-2">
            <div className={cn(ROW, 'justify-between')}>
              <DisclosureTrigger>
                <button type="button" className={cn(FOLD, 'text-foreground flex items-center gap-1 font-medium')}>
                  {label}
                  <Caret open={state.open} />
                </button>
              </DisclosureTrigger>
              {number === viewing ? null : (
                <Hint label={view} side="top">
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={view}
                    onClick={() => onOpen({ revision: number })}
                    className="text-muted-foreground md:opacity-0 md:group-hover/version:opacity-100 md:focus-visible:opacity-100"
                  >
                    <EyeIcon />
                  </Button>
                </Hint>
              )}
            </div>
            <DisclosureContent>
              <ol className="pt-0.5">{events.filter((event) => event.revision === number).map(line)}</ol>
            </DisclosureContent>
          </Disclosure>
        );
      })}
    </section>
  );
}
