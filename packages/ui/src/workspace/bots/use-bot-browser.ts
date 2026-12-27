'use client';

import type { BotChatWorker, BotChatWorkerStatus } from '@kortix/sdk';
import { useFeatureFlag, useSessionBrowser } from '@kortix/sdk/react';

/** A session of the chat whose computer can run a browser. */
export type BotChatSessionRef = Pick<BotChatWorker, 'session_id' | 'created_at'> & { status: BotChatWorkerStatus };

/** The browser states with a page to look at, now or in a moment. */
const SHOWN: ReadonlySet<string> = new Set(['running', 'unresponsive', 'resuming', 'starting']);

/** The session whose browser the header offers: one that works now, else the newest (pure). */
export function browserSession(sessions: readonly BotChatSessionRef[]): BotChatSessionRef | null {
  const newest = (list: readonly BotChatSessionRef[]) =>
    list.reduce<BotChatSessionRef | null>((best, item) => (!best || Date.parse(item.created_at) > Date.parse(best.created_at) ? item : best), null);
  return newest(sessions.filter((session) => session.status === 'running')) ?? newest(sessions);
}

/**
 * The session whose live browser this chat can show, or null: no session, no
 * browser, or a stopped one. Only the browser's status is read, which wakes
 * neither the computer nor a paused browser. It is re-read while the session
 * works or its browser runs; otherwise once is enough.
 */
export function useBotBrowser(projectId: string, sessions: readonly BotChatSessionRef[], enabled: boolean): string | null {
  const flag = useFeatureFlag(projectId, 'platinum_browser').enabled === true;
  const session = enabled && flag ? browserSession(sessions) : null;
  const sessionId = session?.session_id ?? null;
  // A disabled read still answers from the cache: a resting session with no browser is asked once.
  const cached = useSessionBrowser(projectId, sessionId, { enabled: false });
  const shown = SHOWN.has(cached.data?.browser?.state ?? '');
  const status = useSessionBrowser(projectId, sessionId, { enabled: session?.status === 'running' || shown || (!cached.isFetched && !cached.isError) });
  const state = status.data?.browser?.state;
  return sessionId && state && SHOWN.has(state) ? sessionId : null;
}
