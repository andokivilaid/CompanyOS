'use client';

import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

import { botThreadLiveReplies, type BotThreadLiveReply } from '../core/bots/live-reply';
import type { BotMessage } from '../core/rest/projects-client/bots';
import { getSessionLogPage } from '../core/rest/projects-client/sessions';
import { qk } from './query-keys';

type Id = string | null | undefined;

/** How often the worker's log is read while it runs. */
const LIVE_LOG_MS = 2_500;
/** The newest log messages read: enough for the turn that writes the reply. */
const LIVE_LOG_LIMIT = 40;

const NO_MESSAGES: readonly BotMessage[] = [];

/**
 * The reply one worker session of a Bot chat writes now (`BotChat.workers`).
 * While `enabled` (the worker runs), it reads the worker's newest log page
 * every 2.5 s (`getSessionLogPage`, `live`) and derives the reply with
 * `botThreadLiveReplies`. When `enabled` turns false it stops reading and
 * keeps the last reply, idle, until a stored post carries it (`postedAs`).
 *
 * `threadRootId`: the thread the worker works on, returned as is.
 * `messages`: the thread's stored messages (`useBotMessages`), so the reply
 * names the post that carries it. Null while there is nothing to draw.
 */
export function useBotThreadLiveReply(
  projectId: Id,
  sessionId: Id,
  options?: { enabled?: boolean; threadRootId?: string | null; messages?: readonly BotMessage[] },
): BotThreadLiveReply | null {
  const running = options?.enabled === true && !!projectId && !!sessionId;
  const threadRootId = options?.threadRootId ?? null;
  const messages = options?.messages ?? NO_MESSAGES;
  const log = useQuery({
    queryKey: qk.project.botThreadLiveLog(projectId ?? '', sessionId ?? ''),
    queryFn: ({ signal }) => getSessionLogPage(projectId as string, sessionId as string, { limit: LIVE_LOG_LIMIT, live: true }, { signal }),
    enabled: running,
    refetchInterval: running ? LIVE_LOG_MS : false,
    retry: false,
  });
  const thread = log.data?.messages ?? null;
  return useMemo(() => {
    if (!sessionId) return null;
    // One worker, as `BotChat.workers` lists it: `running` is busy, a stopped one counts while its log is held.
    const worker = { run_id: '', session_id: sessionId, thread_root_id: threadRootId ?? '', status: running ? ('running' as const) : ('done' as const), created_at: '' };
    const reply = botThreadLiveReplies({ session_id: sessionId, workers: [worker] }, messages, (sid) => (sid === sessionId ? thread : null))[0];
    return reply ? { ...reply, threadRootId } : null;
  }, [sessionId, threadRootId, running, messages, thread]);
}
