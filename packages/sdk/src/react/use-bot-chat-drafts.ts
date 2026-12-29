'use client';

import { useEffect, useRef, useState } from 'react';

import { adoptChatDrafts, applyChatDraft, type BotChatDrafts, dropChatDrafts, NO_CHAT_DRAFTS } from '../core/bots/chat-drafts';
import { finishedKortixCalls } from '../core/bots/kortix-command';
import type { BotMessage } from '../core/rest/projects-client/bots';
import { openSessionStream, type SessionControlStreamHandle } from '../core/session/control-stream';

const NO_MESSAGES: readonly BotMessage[] = [];

/** How long a posted draft waits for its stored message before it goes (ms): the chat reads its messages several times in it. */
const UNSTORED_MS = 20_000;

/** The runtime events that open or close an ask of a session. */
const ASK_EVENTS: ReadonlySet<string> = new Set([
  'permission.asked',
  'permission.replied',
  'permission.parked',
  'question.asked',
  'question.replied',
  'question.rejected',
  'question.parked',
]);

/**
 * The chat messages the sessions `sessionIds` write now, word by word
 * (`BotChatDrafts`): draw each of `drafts` after the stored messages, and give
 * a stored message in `adopted` the place its draft had.
 *
 * It opens one event stream per session and shares it with the session's
 * other readers, so name only the sessions that work or are about to. A
 * viewer who cannot read a session, and an agent whose computer is older, get
 * no draft: the message shows when it is stored.
 *
 * `messages`: the chat's stored messages (`useBotMessages`).
 * `onPosted`: a post landed on the server. Read the messages again.
 * `onAsked`: a session asks its person something (a permission, a question, a
 * connector approval), an ask was answered, or a `kortix` command finished: it
 * may have opened a change request or a review. Read what waits on them again.
 */
export function useBotChatDrafts(
  projectId: string | null | undefined,
  sessionIds: readonly string[],
  options?: { messages?: readonly BotMessage[]; onPosted?: () => void; onAsked?: () => void },
): BotChatDrafts {
  const messages = options?.messages ?? NO_MESSAGES;
  const onPosted = options?.onPosted;
  const onAsked = options?.onAsked;
  const [state, setState] = useState<BotChatDrafts>(NO_CHAT_DRAFTS);
  // During render, as React allows: the message and its draft are never both on screen, and never both gone.
  const current = adoptChatDrafts(state, messages);
  if (current !== state) setState(current);

  const latest = useRef({ messages, onPosted, onAsked });
  useEffect(() => {
    latest.current = { messages, onPosted, onAsked };
  }, [messages, onPosted, onAsked]);

  const handles = useRef(new Map<string, SessionControlStreamHandle>());
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  // A session that stays keeps its connection while others come and go.
  const wanted = [...new Set(sessionIds)].sort().join(',');
  useEffect(() => {
    const ids = projectId && wanted ? wanted.split(',') : [];
    for (const [id, handle] of handles.current) {
      if (ids.includes(id)) continue;
      handle.close();
      handles.current.delete(id);
    }
    // What a session that stopped had not posted never lands.
    setState((prev) => dropChatDrafts(prev, (draft) => draft.state === 'writing' && !ids.includes(draft.sessionId)));
    for (const sessionId of ids) {
      if (handles.current.has(sessionId)) continue;
      let approvals = 0;
      const finished = new Set<string>();
      const handle = openSessionStream({
        projectId: projectId as string,
        sessionId,
        runtime: true,
        onChatDraft: (frame) => {
          setState((prev) => applyChatDraft(prev, sessionId, frame, latest.current.messages, new Date().toISOString()));
          if (frame.state !== 'sent') return;
          latest.current.onPosted?.();
          const timer = setTimeout(() => {
            timers.current.delete(timer);
            setState((prev) => dropChatDrafts(prev, (draft) => draft.draftId === frame.draftId));
          }, UNSTORED_MS);
          timers.current.add(timer);
        },
        onRuntimeEvent: (event) => {
          // A finished call comes again with every later revision of its message.
          const calls = finishedKortixCalls(event).filter((id) => !finished.has(id));
          for (const id of calls) finished.add(id);
          if (calls.length > 0 || ASK_EVENTS.has(event.type)) latest.current.onAsked?.();
        },
        // A connector approval is the server's: its count comes with the session's audit frame.
        onControl: (frame) => {
          if (frame.type !== 'kortix.control.audit') return;
          const { pending } = (frame.payload ?? {}) as { pending?: unknown };
          if (typeof pending !== 'number' || pending === approvals) return;
          approvals = pending;
          latest.current.onAsked?.();
        },
        onEnded: () => setState((prev) => dropChatDrafts(prev, (draft) => draft.state === 'writing' && draft.sessionId === sessionId)),
      });
      handles.current.set(sessionId, handle);
    }
  }, [projectId, wanted]);
  useEffect(() => {
    const open = handles.current;
    const waiting = timers.current;
    return () => {
      for (const handle of open.values()) handle.close();
      open.clear();
      for (const timer of waiting) clearTimeout(timer);
      waiting.clear();
    };
  }, [projectId]);

  return current;
}
