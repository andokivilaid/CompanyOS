'use client';

/**
 * Reactions on channel messages and one-tap answers to an agent's question
 * (flag `channels`). The rules are the API's (projects/message-reactions):
 * a reaction never starts a turn, except ✅/👍 or ❌/👎 on an open question
 * whose options read as yes or no, which answers it.
 *
 * One request loads the reactions of every thread on screen
 * (`useMessageReactions`); `ReactionsProvider` shares it with the rows.
 */
import {
  type MessageReactionGroup,
  type SessionAsk,
  reactionsOn,
  tappableAskOptions,
} from '@kortix/sdk';
import { useAnswerSessionAsk, useFeatureFlag, useMessageReactions, useReactToMessage } from '@kortix/sdk/react';
import { SmileyIcon } from '@phosphor-icons/react';
import { createContext, type ReactNode, useCallback, useContext, useMemo, useRef, useState } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { EmojiPicker } from '../../primitives/emoji-picker';
import Hint from '../../primitives/hint';
import { Popover, PopoverContent, PopoverTrigger } from '../../primitives/popover';
import { Separator } from '../../primitives/separator';
import { errorToast, infoToast } from '../../primitives/toast';
import { useUiViewerId } from '../../providers/ui-provider';
import { useMemberNames } from './principal-card';

/** The emoji one click away, in this order. ✅ and ❌ answer a yes/no question. */
export const QUICK_REACTIONS = ['✅', '👀', '👍', '🎉', '❤️', '❌'] as const;

/** How long a tapped answer waits for Undo before it is sent. */
export const ANSWER_UNDO_MS = 5_000;

interface ReactionsValue {
  projectId: string;
  groups: readonly MessageReactionGroup[];
  viewerId: string | null;
  /** `confirm`: on the agent's latest reply, ✅/👍 or ❌/👎 also sends "Yes" or "No". */
  toggle: (sessionId: string, messageKey: string, emoji: string, add: boolean, confirm?: boolean) => void;
}

const ReactionsContext = createContext<ReactionsValue | null>(null);

/** The reactions of `sessionIds` for the rows under it. Renders its children alone while the flag is off. */
export function ReactionsProvider({ projectId, sessionIds, children }: { projectId: string; sessionIds: readonly string[]; children: ReactNode }) {
  const enabled = useFeatureFlag(projectId, 'channels').enabled;
  const viewerId = useUiViewerId() ?? null;
  const list = useMessageReactions(projectId, sessionIds, { enabled });
  const react = useReactToMessage(projectId, viewerId);
  const t = useTranslations('spaces.reactions');
  const toggle = useCallback(
    (sessionId: string, messageKey: string, emoji: string, add: boolean, confirm?: boolean) => {
      react.mutate(
        { sessionId, messageKey, emoji, add, ...(add && confirm ? { confirm: true } : {}) },
        {
          onSuccess: (result) => {
            const answer = result?.answer;
            if (!answer) return;
            if (answer.status === 'voted') infoToast(t('voted', { votes: answer.votes, quorum: answer.quorum }));
            else if (answer.status === 'already_answered') infoToast(t('alreadyAnswered'));
            else if (answer.status === 'not_allowed') errorToast(t('notAllowed'));
            else if (answer.status === 'already_confirmed') infoToast(t('alreadyAnswered'));
          },
          onError: () => errorToast(t('reactFailed')),
        },
      );
    },
    [react, t],
  );
  const value = useMemo<ReactionsValue | null>(
    () => (enabled ? { projectId, groups: list.data ?? [], viewerId, toggle } : null),
    [enabled, projectId, list.data, viewerId, toggle],
  );
  return <ReactionsContext.Provider value={value}>{children}</ReactionsContext.Provider>;
}

/** `ReactionsProvider` for one thread: the thread panel's rows. */
export function SessionReactionsProvider({ projectId, sessionId, children }: { projectId: string; sessionId: string; children: ReactNode }) {
  const ids = useMemo(() => [sessionId], [sessionId]);
  return (
    <ReactionsProvider projectId={projectId} sessionIds={ids}>
      {children}
    </ReactionsProvider>
  );
}

/** The reactions of the rows' threads. Null while the flag is off or outside a provider. */
export function useThreadReactions(): ReactionsValue | null {
  return useContext(ReactionsContext);
}

/**
 * The reaction chips under one message: emoji and count, the viewer's own
 * filled. A click adds or removes the viewer's reaction. Its hint names who
 * reacted. Draws nothing when the message has no reaction.
 */
export function MessageReactions({ sessionId, messageKey, className }: { sessionId: string; messageKey: string; className?: string }) {
  const ctx = useThreadReactions();
  const t = useTranslations('spaces.reactions');
  const names = useMemberNames(ctx?.projectId ?? '');
  if (!ctx) return null;
  const { reactions } = reactionsOn(ctx.groups, sessionId, messageKey, ctx.viewerId);
  if (reactions.length === 0) return null;
  return (
    <div className={cn('flex flex-wrap items-center gap-1', className)} data-slot="message-reactions">
      {reactions.map((reaction) => {
        const who = reaction.user_ids.map((id) => (id === ctx.viewerId ? t('you') : (names.get(id) ?? t('member'))));
        return (
          <Hint key={reaction.emoji} label={t('reactedBy', { names: who.join(', '), emoji: reaction.emoji })} side="top">
            <button
              type="button"
              aria-pressed={reaction.mine}
              aria-label={t('toggle', { emoji: reaction.emoji, count: reaction.count })}
              onClick={() => ctx.toggle(sessionId, messageKey, reaction.emoji, !reaction.mine)}
              className={cn(
                'focus-visible:ring-ring inline-flex h-6 items-center gap-1 rounded-full border px-2 text-xs tabular-nums outline-none focus-visible:ring-2',
                'duration-fast transition-colors motion-safe:active:scale-[0.96]',
                reaction.mine
                  ? 'border-foreground/30 bg-foreground/8 text-foreground'
                  : 'border-border text-muted-foreground hover:bg-hover hover:text-foreground',
              )}
            >
              <span aria-hidden className="text-sm leading-none">{reaction.emoji}</span>
              {reaction.count}
            </button>
          </Hint>
        );
      })}
      <ReactionPicker sessionId={sessionId} messageKey={messageKey} compact />
    </div>
  );
}

/**
 * The "Add reaction" control: the quick row, and every emoji behind "More".
 * `compact`: the small round button after a message's chips; otherwise the
 * toolbar's icon button.
 */
export function ReactionPicker({
  sessionId,
  messageKey,
  compact = false,
  confirm = false,
}: {
  sessionId: string;
  messageKey: string;
  compact?: boolean;
  /** The agent's latest reply: a yes/no emoji also answers (`ReactionsValue.toggle`). */
  confirm?: boolean;
}) {
  const ctx = useThreadReactions();
  const t = useTranslations('spaces.reactions');
  const [open, setOpen] = useState(false);
  const [more, setMore] = useState(false);
  if (!ctx) return null;
  const mine = new Set(reactionsOn(ctx.groups, sessionId, messageKey, ctx.viewerId).reactions.filter((r) => r.mine).map((r) => r.emoji));
  const pick = (emoji: string) => {
    ctx.toggle(sessionId, messageKey, emoji, !mine.has(emoji), confirm);
    setOpen(false);
    setMore(false);
  };
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setMore(false);
      }}
    >
      <Hint label={t('add')} side="top">
        <PopoverTrigger asChild>
          {compact ? (
            <button
              type="button"
              aria-label={t('add')}
              className="border-border text-muted-foreground hover:bg-hover hover:text-foreground focus-visible:ring-ring duration-fast inline-flex h-6 w-7 items-center justify-center rounded-full border outline-none transition-colors focus-visible:ring-2"
            >
              <SmileyIcon className="size-3.5 shrink-0" />
            </button>
          ) : (
            <Button variant="ghost" size="icon" aria-label={t('add')} className="[&_svg]:size-4 [&_svg]:shrink-0">
              <SmileyIcon />
            </Button>
          )}
        </PopoverTrigger>
      </Hint>
      {/* The full picker sizes to its own 12 columns: no panel wider than the grid. */}
      <PopoverContent align="start" className={cn('w-auto', more ? 'p-0' : 'p-1')}>
        {more ? (
          <EmojiPicker className="w-fit" onEmojiSelect={(selection) => pick(selection.emoji)} />
        ) : (
          <div className="flex items-center gap-0.5" role="group" aria-label={t('add')}>
            {QUICK_REACTIONS.map((emoji) => (
              <button
                key={emoji}
                type="button"
                aria-pressed={mine.has(emoji)}
                aria-label={t('reactWith', { emoji })}
                onClick={() => pick(emoji)}
                className={cn(
                  'focus-visible:ring-ring flex size-8 items-center justify-center rounded-lg text-lg leading-none outline-none focus-visible:ring-2',
                  'hover:bg-hover duration-fast transition-colors motion-safe:active:scale-[0.96]',
                  mine.has(emoji) && 'bg-foreground/8',
                )}
              >
                {emoji}
              </button>
            ))}
            <Button variant="ghost" className="text-muted-foreground ml-0.5" onClick={() => setMore(true)}>
              {t('more')}
            </Button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

/** The toolbar's quick reactions, the first three of the picker's row. */
export const TOOLBAR_REACTIONS = ['✅', '👀', '👍'] as const;

/** The quick reactions on the agent's latest reply: yes, no, and "seen". */
export const ANSWER_REACTIONS = ['✅', '❌', '👀'] as const;

/**
 * A message toolbar's reactions (`channels`): three emoji one click away, the
 * picker, and a hairline before the message's own actions. On the agent's
 * latest reply (`confirm`) the set is ✅ ❌ 👀: ✅ answers "Yes" and ❌ "No"
 * (the picker's 👍 and 👎 too).
 * Nothing outside a provider or while the flag is off.
 */
export function QuickReactions({ sessionId, messageKey, confirm = false }: { sessionId: string; messageKey: string; confirm?: boolean }) {
  const ctx = useThreadReactions();
  const t = useTranslations('spaces.reactions');
  if (!ctx) return null;
  const mine = new Set(reactionsOn(ctx.groups, sessionId, messageKey, ctx.viewerId).reactions.filter((r) => r.mine).map((r) => r.emoji));
  const answerOf = (emoji: string) => (emoji === '✅' ? t('yes') : emoji === '❌' ? t('no') : null);
  return (
    <>
      {(confirm ? ANSWER_REACTIONS : TOOLBAR_REACTIONS).map((emoji) => {
        const answer = confirm ? answerOf(emoji) : null;
        const label = answer ? t('answerWith', { answer: `${emoji} ${answer}` }) : t('reactWith', { emoji });
        return (
          <Hint key={emoji} label={label} side="top">
            <Button
              variant="ghost"
              size="icon"
              aria-label={label}
              aria-pressed={mine.has(emoji)}
              onClick={() => ctx.toggle(sessionId, messageKey, emoji, !mine.has(emoji), confirm)}
              className={cn('text-base leading-none', mine.has(emoji) && 'bg-foreground/8')}
            >
              {emoji}
            </Button>
          </Hint>
        );
      })}
      <ReactionPicker sessionId={sessionId} messageKey={messageKey} confirm={confirm} />
      <Separator orientation="vertical" className="mx-0.5 data-[orientation=vertical]:h-4" />
    </>
  );
}

/**
 * One-tap answers under an agent's open question: its options as chips, when
 * it is a single single-choice question. A tap shows "Answering … · Undo" for
 * five seconds, then sends the answer through the ask (`useAnswerSessionAsk`).
 * A quorum question shows each option's votes. Null: the ask needs the full card.
 */
export function QuestionChips({ projectId, sessionId, ask, className }: { projectId: string; sessionId: string; ask: SessionAsk; className?: string }) {
  const t = useTranslations('spaces.reactions');
  const answer = useAnswerSessionAsk(projectId);
  const ctx = useThreadReactions();
  const [pending, setPending] = useState<string | null>(null);
  const undone = useRef(false);
  const tappable = tappableAskOptions(ask);
  if (!tappable || !ctx) return null;
  const picks = reactionsOn(ctx.groups, sessionId, ask.id, ctx.viewerId).picks;
  const send = (option: string) => {
    answer.mutate(
      { askId: ask.id, answer: { answers: [[option]] } },
      {
        onSuccess: (result) => {
          if (result.delivery === 'voted') infoToast(t('voteCounted'));
        },
        onError: (error) => {
          const status = (error as { status?: number }).status;
          errorToast(status === 409 ? t('alreadyAnswered') : status === 403 ? t('notAllowed') : t('answerFailed'));
        },
        onSettled: () => setPending(null),
      },
    );
  };
  const tap = (option: string) => {
    if (pending) return;
    setPending(option);
    undone.current = false;
    infoToast(t(tappable.quorum ? 'voting' : 'answering', { option }), {
      duration: ANSWER_UNDO_MS,
      actions: [{ label: t('undo'), onClick: () => (undone.current = true) }],
      onClose: () => {
        if (undone.current) setPending(null);
        else send(option);
      },
    });
  };
  return (
    <div className={cn('flex flex-wrap items-center gap-1', className)} role="group" aria-label={t('answerGroup', { header: ask.question?.questions[0]?.header ?? ask.title })}>
      {tappable.options.map((option) => {
        const votes = picks.find((p) => p.option === option);
        const chosen = pending === option || !!votes?.mine;
        return (
          <Button
            key={option}
            variant="outline"
            aria-pressed={chosen}
            disabled={pending !== null && pending !== option}
            onClick={() => tap(option)}
            className={cn('max-w-56 tabular-nums motion-safe:active:scale-[0.96]', chosen && 'border-foreground/30 bg-foreground/8 text-foreground')}
          >
            <span className="truncate">{option}</span>
            {tappable.quorum ? (
              <span className="text-muted-foreground shrink-0">{t('votes', { votes: votes?.count ?? 0, quorum: tappable.quorum })}</span>
            ) : null}
          </Button>
        );
      })}
    </div>
  );
}
