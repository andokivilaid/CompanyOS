'use client';

import type { BotTask } from '@kortix/sdk';
import { BOT_SUGGESTIONS_WAIT_MS } from '@kortix/sdk/react';
import { useEffect, useRef, useState, type MouseEvent } from 'react';

import { useTranslations } from '../../../i18n';
import { Close } from '../../../icons/close';
import { cn } from '../../../lib/utils';
import { plainTextFromMarkdown } from '../../../markdown/inline-code-text';
import { Button } from '../../../primitives/button';
import { botAnsweredSince, suggestionReason, suggestionWaitOver, type BotPostMark } from './task-model';
import { LEAD, ROW, ROW_OPEN } from './task-row';
import { TaskStatusGlyph } from './task-status';

/** How often the wait checks whether it is over. */
const ASK_TICK_MS = 1_000;

export interface SuggestionWait {
  /** The Bot looks for suggestions right now. */
  waiting: boolean;
  /** The last request of this page ended with no new suggestion. */
  foundNone: boolean;
}

/**
 * The wait for the suggestions this page asked for. `requestedAt` is when it
 * asked (`useBotSuggestionsRequestedAt`; the SDK re-reads the list every 5 s
 * from then). The wait ends `SUGGESTION_QUIET_MS` after the last new
 * suggestion, or `BOT_SUGGESTIONS_WAIT_MS` after the request with none: then
 * `foundNone` says so until the next request. `count` is the number of
 * suggestions on screen. `post`: the Bot's newest post in its chat, where the
 * chat is on screen: its answer to the request ends the wait one list read
 * later, so a Bot that found nothing does not keep the page waiting.
 */
export function useSuggestionWait(requestedAt: number | null, count: number, post: BotPostMark | null = null): SuggestionWait {
  // A request older than the wait when this view mounts is over: no "looking" line flashes.
  const [mountedAt] = useState(() => Date.now());
  const [ended, setEnded] = useState<{ requestedAt: number; grew: boolean } | null>(null);
  const seen = useRef({ count, grewAt: 0 });
  useEffect(() => {
    if (count > seen.current.count) seen.current.grewAt = Date.now();
    seen.current.count = count;
  }, [count]);
  // The Bot's newest post when this page asked, and when a later one was first seen.
  const answer = useRef({ requestedAt, baseSeq: post?.seq ?? 0, at: 0 });
  useEffect(() => {
    if (answer.current.requestedAt !== requestedAt) answer.current = { requestedAt, baseSeq: post?.seq ?? 0, at: 0 };
    else if (requestedAt !== null && !answer.current.at && botAnsweredSince(post, answer.current.baseSeq, requestedAt)) answer.current.at = Date.now();
  }, [requestedAt, post]);
  const over = requestedAt !== null && ended?.requestedAt === requestedAt;
  const waiting = requestedAt !== null && !over && !suggestionWaitOver(requestedAt, 0, mountedAt, BOT_SUGGESTIONS_WAIT_MS);
  useEffect(() => {
    if (!waiting || requestedAt === null) return;
    const timer = setInterval(() => {
      const answeredAt = answer.current.requestedAt === requestedAt ? answer.current.at : 0;
      if (suggestionWaitOver(requestedAt, seen.current.grewAt, Date.now(), BOT_SUGGESTIONS_WAIT_MS, answeredAt)) setEnded({ requestedAt, grew: seen.current.grewAt > requestedAt });
    }, ASK_TICK_MS);
    return () => clearInterval(timer);
  }, [waiting, requestedAt]);
  return { waiting, foundNone: over && !ended.grew };
}

/**
 * One suggestion, on the task row's grid: the task, then why. The row opens
 * its plan; Start starts it without opening it. The dismiss shows on hover, on
 * focus and on touch, in a slot of its own, so nothing moves. After Start or
 * dismiss, focus moves to the next suggestion (else the one before).
 */
export function SuggestionRow({
  task,
  onOpen,
  onPrefetch,
  onStart,
  onDismiss,
}: {
  task: BotTask;
  onOpen: (task: BotTask) => void;
  onPrefetch: (taskId: string) => void;
  onStart: (task: BotTask) => void;
  onDismiss: (task: BotTask) => void;
}) {
  const t = useTranslations('botTasks.suggested');
  const act = (action: (task: BotTask) => void) => (event: MouseEvent<HTMLButtonElement>) => {
    // A double-click's second press lands on the row that moved up: it is not a second choice.
    if (event.detail > 1) return;
    // Before the row leaves: its neighbour takes the focus this button holds.
    const row = event.currentTarget.closest('li');
    const neighbour = row?.nextElementSibling ?? row?.previousElementSibling;
    neighbour?.querySelector<HTMLElement>('[data-row-focus]')?.focus({ preventScroll: true });
    action(task);
  };
  return (
    <li data-task-id={task.task_id} className={cn(ROW, 'hover:bg-hover')} onPointerEnter={() => onPrefetch(task.task_id)}>
      <span className={LEAD}>
        <TaskStatusGlyph task={task} />
      </span>
      <button type="button" onClick={() => onOpen(task)} onFocus={() => onPrefetch(task.task_id)} className={ROW_OPEN}>
        <span className="text-foreground truncate text-sm leading-5">{task.title}</span>
        <span className="text-muted-foreground min-h-4 truncate text-xs leading-4">{plainTextFromMarkdown(suggestionReason(task) ?? '')}</span>
      </button>
      <span className="relative z-10 flex shrink-0 items-center gap-1 self-center">
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={t('dismiss', { title: task.title })}
          className="opacity-0 group-focus-within/row:opacity-100 group-hover/row:opacity-100 pointer-coarse:opacity-100"
          onClick={act(onDismiss)}
        >
          <Close />
        </Button>
        <Button data-row-focus variant="secondary" size="xs" aria-label={t('startTask', { title: task.title })} onClick={act(onStart)}>
          {t('start')}
        </Button>
      </span>
    </li>
  );
}
