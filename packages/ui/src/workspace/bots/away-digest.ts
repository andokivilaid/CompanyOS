'use client';

import type { BotMessage, BotRun } from '@kortix/sdk';
import { useEffect, useState } from 'react';

import { useTranslations } from '../../i18n';
import { dmKey } from './bot-conversation-dm';

/** Away this long, the chat says what happened in the meantime (ms). */
export const AWAY_MS = 2 * 3_600_000;
/** A shorter look away marks nothing: the reader still knows where they were (ms). */
const GLANCE_MS = 10_000;
const storageKey = (botId: string) => `kortix:agent-chat-left:v1:${botId}`;

/** What ended between `left` and `back`, when the reader was away: the first answer, and how many tasks the Agent finished. Pure. */
export function awaySince(messages: readonly BotMessage[], runs: readonly BotRun[], left: number, back = Number.POSITIVE_INFINITY): { messageId: string; done: number } | null {
  const meanwhile = (at: string) => Date.parse(at) > left && Date.parse(at) <= back;
  const first = messages.find((message) => message.author === 'agent' && message.source !== 'notice' && meanwhile(message.created_at));
  if (!first) return null;
  const done = runs.filter((run) => run.trigger === 'child' && run.status === 'done' && run.finished_at !== null && meanwhile(run.finished_at)).length;
  return { messageId: first.message_id, done };
}

/**
 * After time away: where the new answers start (`sinceKey`). After a few
 * hours (`AWAY_MS`), also one sentence about them ("While you were away: 3 tasks done, 1 needs you"). This
 * browser remembers when the reader left the chat.
 */
export function useAwayDigest({
  botId,
  messages,
  runs,
  loaded,
  waiting,
}: {
  botId: string;
  messages: readonly BotMessage[];
  runs: readonly BotRun[];
  loaded: boolean;
  /** How many things wait on the person now. */
  waiting: number;
}): { sinceKey: string | null; digest: string | null } {
  const t = useTranslations('botPage.chat.away');
  // When the reader left and came back. An answer that lands later, before their eyes, is no news.
  const [away, setAway] = useState<{ left: number; back: number } | null>(null);
  useEffect(() => {
    const key = storageKey(botId);
    const back = () => {
      try {
        const left = Number(localStorage.getItem(key));
        const now = Date.now();
        if (left > 0 && now - left > GLANCE_MS) setAway({ left, back: now });
      } catch {
        // Storage blocked: the chat opens as it always did.
      }
    };
    const leave = () => {
      try {
        localStorage.setItem(key, String(Date.now()));
      } catch {
        // As above.
      }
    };
    const onVisibility = () => (document.hidden ? leave() : back());
    if (!document.hidden) back();
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', leave);
    return () => {
      leave();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', leave);
    };
  }, [botId]);
  const since = loaded && away !== null ? awaySince(messages, runs, away.left, away.back) : null;
  if (!since || !away) return { sinceKey: null, digest: null };
  const sinceKey = dmKey(since.messageId);
  if (away.back - away.left <= AWAY_MS) return { sinceKey, digest: null };
  const parts = [...(since.done > 0 ? [t('done', { count: since.done })] : []), ...(waiting > 0 ? [t('needsYou', { count: waiting })] : [])];
  return { sinceKey, digest: parts.length > 0 ? t('line', { summary: parts.join(', ') }) : null };
}
