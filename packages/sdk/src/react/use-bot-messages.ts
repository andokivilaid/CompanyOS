'use client';

import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';

import {
  listBotMessages,
  sendBotMessage,
  type BotChat,
  type BotMessage,
  type BotMessageSendInput,
} from '../core/rest/projects-client/bots';
import { generateSessionId } from '../platform/session-id';
import { qk } from './query-keys';
import {
  insertOptimisticMessage,
  removeOptimisticMessage,
  replaceOptimisticMessage,
  useStoredMessages,
  type BotMessagesView,
  type MessagePages,
  type MessagesSnapshot,
} from './stored-messages';

export type { BotMessagesView } from './stored-messages';

// Takes `null` ids while the project's `kortix_v2_ux` flag is off: nothing loads.
type Id = string | null | undefined;

/**
 * The caller's DM with a Bot (`GET …/bots/:botId/messages`): the person's
 * prompts and the Bot's posts, oldest first. The newest page loads first;
 * `loadOlder` reads the page before the oldest `seq`. `threadRootId`: only
 * that thread, its root message and every reply (`qk.project.botThreadMessages`).
 *
 * `sessionId`: the chat's current session. When its log in the sync store
 * says the DM may hold something new (a prompt landed, a tool call finished,
 * a step settled), the DM reads again, and once more a moment later for a
 * turn-end post that lands after the log says the turn ended. A streamed
 * word never re-reads it. `sessionIds`: the same for several sessions (the
 * chat's workers, `BotChat.workers`). `live`: the chat or one of its tasks works, so the
 * DM also re-reads every 5 s (a task's post never shows in the chat's log).
 * Pair it with `botLiveReply` to draw the reply the turn writes until its
 * post lands. A refusal (404, 403) is not retried.
 */
export function useBotMessages(
  projectId: Id,
  botId: Id,
  options?: { enabled?: boolean; sessionId?: string | null; sessionIds?: readonly string[]; live?: boolean; threadRootId?: string | null },
): BotMessagesView {
  const threadRootId = options?.threadRootId || null;
  const queryKey = useMemo(
    () => (threadRootId ? qk.project.botThreadMessages(projectId ?? '', botId ?? '', threadRootId) : qk.project.botMessages(projectId ?? '', botId ?? '')),
    [projectId, botId, threadRootId],
  );
  const sessionId = options?.sessionId ?? null;
  const sessionIdsKey = (options?.sessionIds ?? []).join(',');
  return useStoredMessages(queryKey, (query) => listBotMessages(projectId as string, botId as string, query), {
    enabled: options?.enabled !== false && !!projectId && !!botId,
    threadRootId,
    watch: [...(sessionId ? [sessionId] : []), ...(sessionIdsKey ? [sessionIdsKey] : [])].join(','),
    live: options?.live === true,
  });
}

/** What a send takes. `message_id` is filled in by the hook on the first try. */
export interface BotMessageDraft extends Omit<BotMessageSendInput, 'message_id'> {
  /** Leave unset: the hook writes a new id here, so a retry with the same object repeats the same send (the server keeps one message). */
  message_id?: string;
}

/** The chat's id, from the cached chat or any cached message; `''` while neither is cached. */
function cachedChatId(queryClient: QueryClient, projectId: string, botId: string): string {
  const chat = queryClient.getQueryData<BotChat>(qk.project.botChat(projectId, botId));
  if (chat?.chat_id) return chat.chat_id;
  for (const [, data] of queryClient.getQueriesData<MessagePages>({ queryKey: qk.project.botMessages(projectId, botId) })) {
    const id = data?.pages.flatMap((page) => page.messages).find((message) => message.chat_id)?.chat_id;
    if (id) return id;
  }
  return '';
}

/**
 * Send a person's message to the caller's chat with a Bot (`sendBotMessage`).
 * Optimistic: the message joins the newest page of the whole DM, and of its
 * thread when `thread_root_id` names one, under its own `message_id`, with
 * the next `seq` and `user_id: null`; the stored message replaces it in
 * place when the server answers. With `continue_thread` the optimistic row
 * names no thread: the stored one names the thread the server chose. A
 * refusal takes only that message back out and rejects with the `ApiError` (429
 * `bot_thread_limit`, 409 `message_id_conflict`); the caller shows it. On
 * settle the DM, every thread of it, and the chat (`useBotChat`: its
 * `workers`) read again. Resolves the stored message.
 */
export function useSendBotMessage(projectId: string, botId: string) {
  const queryClient = useQueryClient();
  return useMutation<BotMessage, unknown, BotMessageDraft, MessagesSnapshot>({
    mutationFn: (draft) =>
      sendBotMessage(projectId, botId, {
        message_id: draft.message_id ?? (draft.message_id = generateSessionId()),
        text: draft.text,
        ...(draft.files?.length ? { files: draft.files.map((file) => ({ path: file.path })) } : {}),
        ...(draft.thread_root_id ? { thread_root_id: draft.thread_root_id } : {}),
        ...(draft.continue_thread ? { continue_thread: true } : {}),
      }),
    onMutate: async (draft) => {
      draft.message_id ??= generateSessionId();
      const messageId = draft.message_id;
      await queryClient.cancelQueries({ queryKey: qk.project.botMessages(projectId, botId) });
      const keys = [
        qk.project.botMessages(projectId, botId),
        ...(draft.thread_root_id ? [qk.project.botThreadMessages(projectId, botId, draft.thread_root_id)] : []),
      ];
      const chatId = cachedChatId(queryClient, projectId, botId);
      return insertOptimisticMessage(queryClient, keys, messageId, (all) => ({
        message_id: messageId,
        chat_id: chatId,
        seq: all.reduce((max, message) => Math.max(max, message.seq), 0) + 1,
        author: 'person',
        user_id: null,
        session_id: null,
        run_id: null,
        task_id: null,
        thread_root_id: draft.thread_root_id ?? null,
        text: draft.text,
        files: (draft.files ?? []).map((file) => ({ path: file.path, kind: 'file' })),
        source: 'person',
        created_at: new Date().toISOString(),
      }));
    },
    onSuccess: (message, _draft, snapshot) => replaceOptimisticMessage(queryClient, snapshot, message),
    onError: (_error, draft, snapshot) => removeOptimisticMessage(queryClient, snapshot, draft.message_id),
    onSettled: (): void => {
      void queryClient.invalidateQueries({ queryKey: qk.project.botMessages(projectId, botId) });
      void queryClient.invalidateQueries({ queryKey: qk.project.botChat(projectId, botId) });
    },
  });
}
