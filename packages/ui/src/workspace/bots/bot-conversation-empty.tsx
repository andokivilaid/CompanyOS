'use client';

import { useStandaloneGoals } from '../sidebar/footer/project-goals-nav';
import type { Bot } from '@kortix/sdk';
import { useFeatureFlag } from '@kortix/sdk/react';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { useLocale, useTranslations } from '../../i18n';
import { BotMarkTile } from '../../internal/components/bot-mark';
import { cn } from '../../lib/utils';
import { prefersReducedMotion } from '../../lib/reduced-motion';
import { Bubble } from '../../primitives/bubble';
import { MESSAGE_TEXT_CLASS } from '../../session/turn/message-row';
import { bubbleCorners } from './bot-conversation-items';
import { TimeLine, WorkingLine } from './bot-conversation-rows';
import { BotMessageActions } from './bot-message-actions';
import { BotStarterCards } from './bot-starter-cards';
import { botTemplateOf } from './bot-templates';
import { useWrittenText } from './use-written-text';

/** The screen fades in once, as one piece (no stagger); reduced motion shows it at once. */
const ENTER = 'motion-safe:animate-in motion-safe:fade-in-0 duration-(--duration-normal) ease-out';
/** Bots whose empty chat already faded in on this page: a switch back shows it at once. */
const ENTERED = new Set<string>();

export interface BotConversationEmptyProps {
  bot: Bot;
  /** Nothing follows the hello yet: the starter cards show. */
  empty?: boolean;
  /** Send a message as the person. Absent: the viewer may not post, so there is nothing to start. */
  onStart?: (text: string) => void;
  /** The chat takes sends. */
  ready?: boolean;
}

/**
 * The top of a Bot's chat, before and after the first message. With
 * `kortix_v2_ux`, the agent introduces itself in messages of its own
 * (`Introduction`); without it, a short hello in three bubbles.
 */
export function BotConversationEmpty(props: BotConversationEmptyProps) {
  const v2 = useFeatureFlag(props.bot.project_id, 'kortix_v2_ux').enabled === true;
  return v2 ? <Introduction {...props} /> : <Hello bot={props.bot} />;
}

function Hello({ bot }: { bot: Bot }) {
  const t = useTranslations('botPage');
  const template = botTemplateOf(bot);
  const about = bot.description.trim() || template?.description?.trim() || '';
  const hello = [t('chat.intro.hello', { name: bot.name }), ...(about ? [about] : []), t('chat.intro.ask')];
  const [enter] = useState(() => !ENTERED.has(bot.bot_id));
  useEffect(() => {
    ENTERED.add(bot.bot_id);
  }, [bot.bot_id]);

  return (
    <div className={cn('flex flex-col items-start gap-0.5', enter && ENTER)}>
      {hello.map((line, index) => (
        <Bubble key={index} variant="secondary" className={cn('mr-0 max-w-[80%] min-w-0', bubbleCorners(index, hello.length, 'start'))}>
          <p className={cn(MESSAGE_TEXT_CLASS, 'wrap-break-word whitespace-pre-wrap')}>{line}</p>
        </Bubble>
      ))}
    </div>
  );
}

/** The orb stands this long before the first message (ms). */
const FIRST_BEAT_MS = 650;
/** The pause between two messages, once the one before is written out (ms). */
const NEXT_BEAT_MS = 220;

/** Where this browser keeps when a chat's introduction first arrived: later visits show it at once, with that time. */
const greetedKey = (bot: Pick<Bot, 'project_id' | 'bot_id'>) => `kortix:agent-hello:${bot.project_id}:${bot.bot_id}`;

/** When this browser first showed the introduction; null: never. */
export function readGreeted(bot: Pick<Bot, 'project_id' | 'bot_id'>): string | null {
  try {
    const at = window.localStorage.getItem(greetedKey(bot));
    return at && Number.isFinite(Date.parse(at)) ? at : null;
  } catch {
    return null;
  }
}

/**
 * The agent's first messages: the time, centred as over any other run (left
 * out where this browser never saw the chat empty: nothing says when it was),
 * then who it is,
 * what it does and a question, one bubble each. The first time a new chat
 * opens the orb stands first, then the messages are written out one after the
 * other, as a reply is (`useWrittenText`); any click, key or scroll shows the
 * rest. Every message holds its place from the start, so nothing below it
 * moves. The starter card follows while the chat is empty.
 */
function Introduction({ bot, empty = false, onStart, ready = false }: BotConversationEmptyProps) {
  const lines = useIntroduction(bot);
  const [greeted] = useState(() => {
    const before = readGreeted(bot);
    return { at: before ?? (empty ? new Date().toISOString() : null), first: empty && !before };
  });
  useEffect(() => {
    if (!greeted.first || !greeted.at) return;
    try {
      window.localStorage.setItem(greetedKey(bot), greeted.at);
    } catch {
      // No storage: the introduction arrives again on the next visit.
    }
  }, [greeted, bot]);

  const arrival = useArrival(greeted.first, lines.length);
  // A message sent meanwhile ends it: the orb is then the reply's.
  const sent = empty ? arrival.sent : Infinity;
  const arriving = sent < lines.length;

  return (
    <div className="flex flex-col gap-4">
      {greeted.at ? <TimeLine at={greeted.at} /> : null}
      <div data-testid="agent-introduction" className="flex flex-col items-start gap-0.5">
        {lines.map((line, index) => (
          <IntroductionLine
            key={index}
            id={`${greetedKey(bot)}:${index}`}
            bot={bot}
            line={line}
            corners={bubbleCorners(index, lines.length, 'start')}
            state={index < sent ? 'sent' : index === 0 ? 'orb' : 'waiting'}
            newest={index === Math.min(sent, lines.length) - 1}
            fresh={arrival.live}
            index={index}
            onWritten={arrival.written}
          />
        ))}
      </div>
      {empty && onStart ? (
        // The card keeps its place while the messages arrive, then fades in.
        <div inert={arriving} className={cn('transition-opacity duration-(--duration-moderate) ease-out motion-reduce:transition-none', arriving && 'opacity-0')}>
          <BotStarterCards bot={bot} disabled={!ready} onStart={onStart} />
        </div>
      ) : null}
    </div>
  );
}

/**
 * One message of the introduction. Its full text stands invisible under it and
 * holds its place; the bubble over it grows as the words are written. The mark
 * stands beside the newest message, or beside the orb before the first one.
 */
function IntroductionLine({
  id,
  bot,
  line,
  corners,
  state,
  newest,
  fresh,
  index,
  onWritten,
}: {
  id: string;
  bot: Bot;
  line: string;
  corners: string;
  /** `orb`: the agent is about to write it. `waiting`: a message before it comes first. */
  state: 'sent' | 'orb' | 'waiting';
  newest: boolean;
  /** It arrives while the person watches: its words are written out. */
  fresh: boolean;
  index: number;
  /** All its words stand. */
  onWritten: (index: number) => void;
}) {
  const bubble = cn('col-start-1 row-start-1 mr-0 min-w-0', corners);
  const words = cn(MESSAGE_TEXT_CLASS, 'wrap-break-word whitespace-pre-wrap');
  return (
    <div data-sent={state === 'sent'} className="group/message relative flex w-full items-end gap-1">
      <div className="relative grid max-w-[80%] min-w-0 justify-items-start items-start">
        <Bubble aria-hidden variant="secondary" className={cn(bubble, 'invisible max-w-full')}>
          <p className={words}>{line}</p>
        </Bubble>
        {state === 'sent' ? <WrittenBubble id={id} line={line} fresh={fresh} bubbleClass={bubble} wordsClass={words} index={index} onWritten={onWritten} mark={newest ? bot : null} /> : null}
      </div>
      {state === 'sent' ? <BotMessageActions text={line} side="start" /> : null}
      {state === 'orb' ? (
        <div className="absolute inset-y-0 left-0 flex items-center">
          <BotMarkTile bot={bot} size={21} className="absolute right-full mr-2.5 hidden @4xl/botchat:inline-flex" />
          <WorkingLine quiet name={bot.name} />
        </div>
      ) : null}
    </div>
  );
}

/** The bubble of a sent message, with the words written so far. */
function WrittenBubble({
  id,
  line,
  fresh,
  bubbleClass,
  wordsClass,
  index,
  onWritten,
  mark,
}: {
  id: string;
  line: string;
  fresh: boolean;
  bubbleClass: string;
  wordsClass: string;
  index: number;
  onWritten: (index: number) => void;
  mark: Bot | null;
}) {
  const written = useWrittenText(id, line, { live: false, fresh });
  const done = written === null;
  useEffect(() => {
    if (done) onWritten(index);
  }, [done, onWritten, index]);
  return (
    <Bubble variant="secondary" className={cn(bubbleClass, 'max-w-full', fresh && ENTER)}>
      <p className={wordsClass}>{written ?? line}</p>
      {/* A wide chat has a margin: the mark stands there, level with the newest line. */}
      {mark ? <BotMarkTile bot={mark} size={21} className="absolute right-full bottom-2 mr-2.5 hidden @4xl/botchat:inline-flex" /> : null}
    </Bubble>
  );
}

/**
 * How many of the introduction's messages are sent: all, or one after the
 * other from mount until the person does anything. The next one comes a short
 * pause after the one before is written out (`written`). Never under reduced
 * motion. `live`: they arrive while the person watches; false once the person
 * did something, so what is left stands at once.
 */
function useArrival(first: boolean, count: number): { sent: number; live: boolean; written: (index: number) => void } {
  const [live, setLive] = useState(() => first && !prefersReducedMotion());
  const [sent, setSent] = useState(() => (live ? 0 : Infinity));
  // The messages whose words all stand.
  const [stand, setStand] = useState(0);
  const arriving = sent < count;
  const due = arriving && (sent === 0 || stand >= sent);
  useEffect(() => {
    if (!due) return;
    const timer = setTimeout(() => setSent((now) => now + 1), sent === 0 ? FIRST_BEAT_MS : NEXT_BEAT_MS);
    return () => clearTimeout(timer);
  }, [due, sent]);
  useEffect(() => {
    if (!arriving) return;
    const end = () => {
      setLive(false);
      setSent(Infinity);
    };
    const inputs = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;
    for (const input of inputs) window.addEventListener(input, end, { passive: true });
    return () => {
      for (const input of inputs) window.removeEventListener(input, end);
    };
  }, [arriving]);
  const written = useCallback((index: number) => setStand((now) => Math.max(now, index + 1)), []);
  return { sent, live, written };
}

/**
 * The introduction, one message each: the name, what the agent is for (its
 * description, else its template's, else what it can do in this workspace) and
 * the question. Only abilities the loaded data confirms are named.
 */
function useIntroduction(bot: Bot): string[] {
  const t = useTranslations('botPage.chat.intro');
  const locale = useLocale();
  const goals = useStandaloneGoals(bot.project_id);
  const artifacts = useFeatureFlag(bot.project_id, 'artifacts').enabled;
  const browser = bot.capabilities?.includes('browser') === true;
  const about = bot.description.trim() || botTemplateOf(bot)?.description.trim() || '';
  return useMemo(() => {
    const can = [...(goals ? [t('canGoals')] : []), ...(artifacts ? [t('canDocuments')] : []), t('canApps'), t('canChecks'), ...(browser ? [t('canBrowse')] : [])];
    const list = new Intl.ListFormat(locale, { type: 'conjunction' }).format(can);
    return [t('hello', { name: bot.name }), about || t('can', { list }), t('ask')];
  }, [t, locale, goals, artifacts, browser, bot.name, about]);
}
