'use client';

import { useCreateSessionReminder, useFeatureFlag } from '@kortix/sdk/react';
import { ArrowBendUpLeftIcon, ArrowClockwiseIcon, ArrowUpRightIcon, BellSimpleIcon, DotsThreeIcon, LinkSimpleIcon, PencilSimpleIcon, ThumbsDownIcon } from '@phosphor-icons/react';
import { useEffect, useState, type ReactNode } from 'react';

import { AnimatedCopyIcon } from '../../animated-copy-icon';
import { useLocale, useTranslations } from '../../i18n';
import { Copy } from '../../icons/copy';
import { useCopy } from '../../internal/hooks/use-copy';
import { SolidCheckIcon } from '../../internal/icons/solid-check-icon';
import { cn } from '../../lib/utils';
import { genuiCopyText, mayHoldGenui } from '../../markdown/genui/to-markdown';
import { Button } from '../../primitives/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import Hint from '../../primitives/hint';
import { errorToast, successToast } from '../../primitives/toast';
import { useSessionIds } from '../../providers/session-ids';
import { UiLink as Link } from '../../providers/ui-provider';
import { markdownToPlainText } from '../spaces/space-timeline';
import { postWords, replyExcerpt } from './bot-conversation-items';
import { remindPresets, type RemindPreset } from './tasks/task-model';

/** A small round ghost icon button beside a bubble. */
const ACTION = 'text-muted-foreground hover:text-foreground rounded-full';

/**
 * A message as markdown a person can read: its ```openui blocks become tables
 * and lists. Ready before the click, because a clipboard write must start in it.
 */
function useReadable(text: string): string {
  const [read, setRead] = useState<{ source: string; markdown: string } | null>(null);
  useEffect(() => {
    if (!mayHoldGenui(text)) return;
    let cancelled = false;
    genuiCopyText(text).then(
      (markdown) => {
        if (!cancelled) setRead({ source: text, markdown });
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [text]);
  return read?.source === text ? read.markdown : text;
}

/**
 * The hover actions of one chat message, beside its bubble: shown on hover,
 * on keyboard focus and while the More menu is open; transparent, not
 * unmounted, so Tab reaches them. Copy and Reply on every message, in one order:
 * a reply copies with its formatting (Markdown where only plain text goes), a
 * person's message as typed. Copying confirms in place,
 * the icon turns into a check; no toast.
 *
 * The parent row must carry `group/message`.
 */
export function BotMessageActions({
  text,
  reply,
  remind,
  onReply,
  time,
  side = reply ? 'start' : 'end',
  workHref,
  onOpenWork,
  remindSessionId,
  menu = !!reply,
  link,
  onUseAgain,
  onAskAgain,
  onNotRight,
}: {
  text: string;
  /** A Bot reply (markdown): copies with its formatting. Its menu holds only what a person does to it: Ask again, Not right, Copy link, Remind me. */
  reply?: boolean;
  /** The menu adds "Remind me" (a reply only, and only while reminders are on): a reminder on the scope's chat session. */
  remind?: boolean;
  /** Start a reply to this message in the composer. */
  onReply?: () => void;
  /** When the message was sent, shown as the first line of the More menu. */
  time?: ReactNode;
  /** Which side of the bubble the actions sit on: `start` right of it (a reply, someone else's message), `end` left of it (your own). */
  side?: 'start' | 'end';
  /** The page of the session that wrote this reply, or that works on your message: a button. Absent: no such session. */
  workHref?: string;
  /**
   * Opens that session beside the chat, from the same button. Absent: the button goes to its page.
   */
  onOpenWork?: () => void;
  /** The session "Remind me" sets its reminder on. Absent: the scope's session. */
  remindSessionId?: string;
  /** The message has a More menu. A reply always has one. */
  menu?: boolean;
  /** The message's own address: the menu adds "Copy link". */
  link?: string;
  /** Put this message of the person back in the box. */
  onUseAgain?: () => void;
  /** Send the question of this reply once more. */
  onAskAgain?: () => void;
  /** Tell the Agent what is wrong with this reply. */
  onNotRight?: () => void;
}) {
  const t = useTranslations('botPage');
  const remindOn = useRemindSession(remindSessionId);
  const canRemind = !!reply && !!remind && !!remindOn;
  // One copy state for the button and the menu: Copy as Markdown flips the same icon.
  const { copied, copy } = useCopy({ toast: false });
  // Its own state: the Copy button's check is about the words.
  const { copy: copyLink } = useCopy();
  const readable = useReadable(text);
  const label = copied ? t('chat.copied') : t('chat.copy');

  const copyButton = (
    <Hint key="copy" label={label} side="top">
      <Button
        variant="ghost"
        size="icon-xs"
        className={ACTION}
        aria-label={label}
        onClick={() => void (reply ? copy(readable, () => import('./reply-html').then(({ replyHtml }) => replyHtml(readable))) : copy(text))}
      >
        <span className="relative inline-flex size-3.5 shrink-0 items-center justify-center">
          <AnimatedCopyIcon copied={copied}>{copied ? <SolidCheckIcon /> : <Copy className="size-3.5" />}</AnimatedCopyIcon>
        </span>
      </Button>
    </Hint>
  );
  const replyButton = onReply ? (
    <Hint key="reply" label={t('chat.reply')} side="top">
      <Button variant="ghost" size="icon-xs" className={ACTION} aria-label={t('chat.reply')} onClick={onReply}>
        <ArrowBendUpLeftIcon />
      </Button>
    </Hint>
  ) : null;
  const moreMenu = (
    <DropdownMenu key="more">
      <Hint label={t('chat.moreActions')} side="top">
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-xs" className={ACTION} aria-label={t('chat.moreActions')}>
            <DotsThreeIcon />
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent align={reply ? 'start' : 'end'} className="min-w-48">
        {time ? (
          <>
            <DropdownMenuLabel className="text-muted-foreground font-normal tabular-nums">{time}</DropdownMenuLabel>
            <DropdownMenuSeparator />
          </>
        ) : null}
        {reply ? null : (
          <DropdownMenuItem onSelect={() => void copy(text)}>
            <Copy />
            {t('chat.copy')}
          </DropdownMenuItem>
        )}
        {onUseAgain ? (
          <DropdownMenuItem onSelect={onUseAgain}>
            <PencilSimpleIcon />
            {t('chat.useAgain')}
          </DropdownMenuItem>
        ) : null}
        {onAskAgain ? (
          <DropdownMenuItem onSelect={onAskAgain}>
            <ArrowClockwiseIcon />
            {t('chat.askAgain')}
          </DropdownMenuItem>
        ) : null}
        {onNotRight ? (
          <DropdownMenuItem onSelect={onNotRight}>
            <ThumbsDownIcon />
            {t('chat.notRight')}
          </DropdownMenuItem>
        ) : null}
        {reply && (onAskAgain || onNotRight) && (link || canRemind) ? <DropdownMenuSeparator /> : null}
        {link ? (
          <DropdownMenuItem onSelect={() => void copyLink(link)}>
            <LinkSimpleIcon />
            {t('chat.copyLink')}
          </DropdownMenuItem>
        ) : null}
        {canRemind ? <RemindMeSub {...remindOn} text={text} /> : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
  // One order on both sides, so the eye finds the same control in the same place:
  // Copy, Reply, View work, More.
  // A reply opens the work behind it beside the chat, or on its page where the chat has no panel. Debugging only: your own message opens its session's page.
  const workButton =
    reply && onOpenWork ? (
      <Hint key="work" label={t('chat.viewWork')} side="top">
        <Button variant="ghost" size="icon-xs" className={ACTION} aria-label={t('chat.viewWork')} onClick={onOpenWork}>
          <ArrowUpRightIcon />
        </Button>
      </Hint>
    ) : workHref ? (
      <Hint key="work" label={t('chat.viewWork')} side="top">
        <Button asChild variant="ghost" size="icon-xs" className={ACTION}>
          <Link href={workHref} aria-label={t('chat.viewWork')}>
            <ArrowUpRightIcon />
          </Link>
        </Button>
      </Hint>
    ) : null;
  // A reply's menu with nothing in it has no button.
  const hasMenu = menu && (!reply || !!(link || onAskAgain || onNotRight || canRemind));
  const actions = hasMenu ? [copyButton, replyButton, workButton, moreMenu] : [copyButton, replyButton, workButton];
  return (
    <div
      data-slot="message-actions"
      className={cn(
        'pointer-events-none flex shrink-0 flex-col gap-1 opacity-0',
        side === 'start' ? 'items-start' : 'items-end',
        'group-hover/message:pointer-events-auto group-hover/message:opacity-100',
        'group-focus-within/message:pointer-events-auto group-focus-within/message:opacity-100',
        'has-[[data-state=open]]:pointer-events-auto has-[[data-state=open]]:opacity-100',
      )}
    >
      <div className="flex items-center">{actions}</div>
      {/* Announces the copy to a screen reader: the check is visual only. */}
      <span role="status" aria-live="polite" className="sr-only">
        {copied ? t('chat.copied') : ''}
      </span>
    </div>
  );
}

/** The session "Remind me" sets its reminder on: the one that wrote the reply (`own`), else the scope's. Null while the `reminders` flag is off or the scope names no session. */
function useRemindSession(own?: string): { projectId: string; sessionId: string } | null {
  const ids = useSessionIds();
  const projectId = ids.projectId;
  const sessionId = own || ids.sessionId;
  const flag = useFeatureFlag(projectId, 'reminders');
  return projectId && sessionId && flag.enabled ? { projectId, sessionId } : null;
}

/** The longest message excerpt a "Remind me" reminder carries (characters). */
const REMIND_EXCERPT_MAX = 280;

const remindTimeFormatters = new Map<string, Intl.DateTimeFormat>();
function getRemindTimeFormat(locale: string): Intl.DateTimeFormat {
  let formatter = remindTimeFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' });
    remindTimeFormatters.set(locale, formatter);
  }
  return formatter;
}

const remindDayTimeFormatters = new Map<string, Intl.DateTimeFormat>();
function getRemindDayTimeFormat(locale: string): Intl.DateTimeFormat {
  let formatter = remindDayTimeFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
    remindDayTimeFormatters.set(locale, formatter);
  }
  return formatter;
}

/**
 * "Remind me ›": In 1 hour, Later today (before 17:00 only) and Tomorrow
 * (`remindPresets`), each with its absolute local time on the right. It fires
 * as the viewer with "Remind me about: <the message>". The times are read when
 * the submenu opens.
 */
function RemindMeSub({ projectId, sessionId, text }: { projectId: string; sessionId: string; text: string }) {
  const t = useTranslations('botPage.chat');
  const locale = useLocale();
  const create = useCreateSessionReminder(projectId, sessionId);
  const [now, setNow] = useState(() => new Date());
  const time = (at: Date) => getRemindTimeFormat(locale).format(at);
  const dayTime = (at: Date) => getRemindDayTimeFormat(locale).format(at);
  const labels: Record<RemindPreset['id'], string> = { hour: t('remindIn1Hour'), later: t('remindLaterToday'), tomorrow: t('remindTomorrow') };
  const set = (at: Date, shown: string) => {
    const input = { prompt: t('remindPrompt', { text: replyExcerpt(markdownToPlainText(postWords(text)), REMIND_EXCERPT_MAX) }), at: at.toISOString() };
    const send = () =>
      create.mutate(input, {
        onSuccess: () => successToast(t('reminderSet', { time: shown }), { compact: true }),
        onError: () => errorToast(t('reminderFailed'), { actions: [{ label: t('retry'), onClick: send }] }),
      });
    send();
  };
  return (
    <DropdownMenuSub onOpenChange={(open) => open && setNow(new Date())}>
      <DropdownMenuSubTrigger>
        <BellSimpleIcon />
        {t('remindMe')}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent>
        {remindPresets(now).map(({ id, at }) => {
          const shown = id === 'tomorrow' ? dayTime(at) : time(at);
          return (
            <DropdownMenuItem key={id} onSelect={() => set(at, shown)}>
              {labels[id]}
              <DropdownMenuShortcut className="tabular-nums">{shown}</DropdownMenuShortcut>
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}
