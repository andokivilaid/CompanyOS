'use client';

/**
 * Board channels (flag `kortix_v2_ux`): the workspace's topic channels, on the
 * same stored-message model as the 1:1 Agent chat. A channel's messages are
 * `BotMessage`s and its id is their `chat_id`. A message that names an agent
 * of the channel wakes it in the message's thread; the thread's worker is a
 * `BoardChannelWorker`. A worker's live text: `useBotThreadLiveReply(projectId,
 * worker.session_id, …)`, the hook the 1:1 chat uses.
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';

import { ApiError } from '../core/http/api-client';
import {
  createBoardChannel,
  getBoardChannel,
  listBoardChannelMessages,
  listBoardChannels,
  listBoardChannelWorkers,
  postBoardChannelMessage,
  updateBoardChannel,
  type BoardChannel,
  type BoardChannelCreateInput,
  type BoardChannelMessageInput,
  type BoardChannelUpdateInput,
  type BoardChannelWorker,
} from '../core/rest/projects-client/board';
import type { BotMessage } from '../core/rest/projects-client/bots';
import { generateSessionId } from '../platform/session-id';
import { contract } from './query-contracts';
import { qk } from './query-keys';
import {
  insertOptimisticMessage,
  removeOptimisticMessage,
  replaceOptimisticMessage,
  useStoredMessages,
  type BotMessagesView,
  type MessagesSnapshot,
} from './stored-messages';

// Every hook takes `null` ids while the project's `kortix_v2_ux` flag is off: nothing loads.
type Id = string | null | undefined;
type ReadOptions = { enabled?: boolean };

const inventory = contract('inventory');
const selfHeal = inventory.refetchInterval as (query: unknown) => number | false;
/** How often the channel list re-reads: each row's last message stays current. */
const LIST_POLL_MS = 15_000;
/** How often a channel's messages re-read while nothing works: another member's post shows within this. */
const IDLE_MESSAGES_MS = 10_000;
/** How often the workers re-read while one runs, or the host says one is starting (`live`). */
const WORKERS_LIVE_MS = 5_000;

const on = (options: ReadOptions | undefined, ...ids: Id[]) => options?.enabled !== false && ids.every((id) => !!id);
/** A missing channel, or a flag that is off, does not appear on a retry. */
const retryUnlessRefused = (count: number, error: unknown) =>
  !(error instanceof ApiError && (error.status === 403 || error.status === 404)) && count < 2;
// The writes send `showErrors: false`: the caller shows the refusal. A hook-level
// `onError` keeps the QueryClient's default mutation `onError` from adding a generic toast.
const callerShowsError = () => {};

/**
 * The workspace's channels, newest activity first (`GET …/board/channels`). Re-reads every 15 s.
 *
 * @deprecated Channels were removed and the route answers 404. Kept permanently.
 */
export function useBoardChannels(projectId: Id, options?: ReadOptions) {
  return useQuery({
    queryKey: qk.project.boardChannels(projectId ?? ''),
    queryFn: () => listBoardChannels(projectId as string),
    enabled: on(options, projectId),
    ...inventory,
    retry: retryUnlessRefused,
    refetchInterval: LIST_POLL_MS,
  });
}

/**
 * One channel. Opened from the list, it shows the cached list row at once;
 * its own read replaces it. The error is an `ApiError` 404
 * `board_channel_not_found`; it is not retried.
 *
 * @deprecated Channels were removed and the route answers 404. Kept permanently.
 */
export function useBoardChannel(projectId: Id, channelId: Id, options?: ReadOptions) {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: qk.project.boardChannel(projectId ?? '', channelId ?? ''),
    queryFn: () => getBoardChannel(projectId as string, channelId as string),
    enabled: on(options, projectId, channelId),
    ...inventory,
    retry: retryUnlessRefused,
    placeholderData: () =>
      queryClient.getQueryData<BoardChannel[]>(qk.project.boardChannels(projectId ?? ''))?.find((channel) => channel.channel_id === channelId),
  });
}

/**
 * Create a channel. The new channel joins the cached list first and fills its
 * own entry. Rejects with the `ApiError` (409 `board_channel_name_taken`, 400
 * `board_invalid`: a bad name, or an agent that is unknown or the caller may
 * not use); the caller shows it.
 *
 * @deprecated Channels were removed and the route answers 404. Kept permanently.
 */
export function useCreateBoardChannel(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: BoardChannelCreateInput) => createBoardChannel(projectId, input),
    onError: callerShowsError,
    onSuccess: (channel: BoardChannel) => {
      queryClient.setQueryData<BoardChannel[]>(qk.project.boardChannels(projectId), (list) =>
        list ? [channel, ...list.filter((c) => c.channel_id !== channel.channel_id)] : list,
      );
      queryClient.setQueryData(qk.project.boardChannel(projectId, channel.channel_id), channel);
    },
  });
}

/** The channel and its list row, as they were before an optimistic change. */
type ChannelSnapshot = { channel: BoardChannel | undefined; list: BoardChannel[] | undefined };

/**
 * Change a channel's topic or replace its agents. Optimistic: the channel and
 * its list row show the change at once; a refusal puts the old values back and
 * rejects with the `ApiError` (400 `board_invalid`: an agent that is unknown or the caller may not use).
 *
 * @deprecated Channels were removed and the route answers 404. Kept permanently.
 */
export function useUpdateBoardChannel(projectId: string, channelId: string) {
  const queryClient = useQueryClient();
  const channelKey = qk.project.boardChannel(projectId, channelId);
  const listKey = qk.project.boardChannels(projectId);
  const write = (patch: (channel: BoardChannel) => BoardChannel) => {
    queryClient.setQueryData<BoardChannel>(channelKey, (channel) => (channel ? patch(channel) : channel));
    queryClient.setQueryData<BoardChannel[]>(listKey, (list) => list?.map((c) => (c.channel_id === channelId ? patch(c) : c)));
  };
  return useMutation<BoardChannel, unknown, BoardChannelUpdateInput, ChannelSnapshot>({
    mutationFn: (input) => updateBoardChannel(projectId, channelId, input),
    onMutate: async (input) => {
      await queryClient.cancelQueries({ queryKey: channelKey });
      await queryClient.cancelQueries({ queryKey: listKey });
      const snapshot = { channel: queryClient.getQueryData<BoardChannel>(channelKey), list: queryClient.getQueryData<BoardChannel[]>(listKey) };
      write((channel) => ({ ...channel, ...input }));
      return snapshot;
    },
    onError: (_error, _input, snapshot) => {
      if (!snapshot) return;
      queryClient.setQueryData(channelKey, snapshot.channel);
      queryClient.setQueryData(listKey, snapshot.list);
    },
    onSuccess: (channel) => write(() => channel),
  });
}

/**
 * A channel's stored messages (`GET …/board/channels/:id/messages`), oldest
 * first, the way `useBotMessages` reads the 1:1 chat: the newest page first,
 * `loadOlder` for older ones. `threadRootId`: one thread, its root and every
 * reply (`qk.project.boardChannelThreadMessages`). `sessionIds`: the workers'
 * sessions (`useBoardChannelWorkers`); a change in one's log re-reads the
 * messages. `live`: a worker runs or a message waits for one, so the messages
 * re-read every 5 s. Otherwise they re-read every 10 s, so another member's
 * post shows. A refusal (403, 404) is not retried.
 *
 * @deprecated Channels were removed and the route answers 404. Kept permanently.
 */
export function useBoardChannelMessages(
  projectId: Id,
  channelId: Id,
  options?: { enabled?: boolean; threadRootId?: string | null; sessionIds?: readonly string[]; live?: boolean },
): BotMessagesView {
  const threadRootId = options?.threadRootId || null;
  const queryKey = useMemo(
    () =>
      threadRootId
        ? qk.project.boardChannelThreadMessages(projectId ?? '', channelId ?? '', threadRootId)
        : qk.project.boardChannelMessages(projectId ?? '', channelId ?? ''),
    [projectId, channelId, threadRootId],
  );
  return useStoredMessages(queryKey, (query) => listBoardChannelMessages(projectId as string, channelId as string, query), {
    enabled: options?.enabled !== false && !!projectId && !!channelId,
    threadRootId,
    watch: (options?.sessionIds ?? []).join(','),
    live: options?.live === true,
    idleMs: IDLE_MESSAGES_MS,
  });
}

/** What a post takes. `message_id` is filled in by the hook on the first try. */
export interface BoardChannelMessageDraft extends Omit<BoardChannelMessageInput, 'message_id'> {
  /** Leave unset: the hook writes a new id here, so a retry with the same object repeats the same post (the server keeps one message). */
  message_id?: string;
}

/**
 * Post a person's message to a channel (`postBoardChannelMessage`).
 * Optimistic, like `useSendBotMessage`: the message joins the newest page of
 * the channel, and of its thread when `thread_root_id` names one, with the
 * next `seq`, `user_id: null` and the draft's `agent_name`; the stored message
 * replaces it. A refusal takes only that message back out and rejects with
 * the `ApiError` (409 `board_thread_agent`, 403 `board_agent_forbidden`, 429
 * `bot_thread_limit`); the caller shows it. On settle the messages, the
 * workers and the channel list read again. Resolves the stored message.
 *
 * @deprecated Channels were removed and the route answers 404. Kept permanently.
 */
export function usePostBoardChannelMessage(projectId: string, channelId: string) {
  const queryClient = useQueryClient();
  return useMutation<BotMessage, unknown, BoardChannelMessageDraft, MessagesSnapshot>({
    mutationFn: (draft) =>
      postBoardChannelMessage(projectId, channelId, {
        message_id: draft.message_id ?? (draft.message_id = generateSessionId()),
        text: draft.text,
        ...(draft.files?.length ? { files: draft.files.map((file) => ({ path: file.path })) } : {}),
        ...(draft.thread_root_id ? { thread_root_id: draft.thread_root_id } : {}),
        ...(draft.agent_name ? { agent_name: draft.agent_name } : {}),
      }),
    onMutate: async (draft) => {
      draft.message_id ??= generateSessionId();
      const messageId = draft.message_id;
      await queryClient.cancelQueries({ queryKey: qk.project.boardChannelMessages(projectId, channelId) });
      const keys = [
        qk.project.boardChannelMessages(projectId, channelId),
        ...(draft.thread_root_id ? [qk.project.boardChannelThreadMessages(projectId, channelId, draft.thread_root_id)] : []),
      ];
      return insertOptimisticMessage(queryClient, keys, messageId, (all) => ({
        message_id: messageId,
        chat_id: channelId,
        seq: all.reduce((max, message) => Math.max(max, message.seq), 0) + 1,
        author: 'person',
        user_id: null,
        session_id: null,
        run_id: null,
        task_id: null,
        thread_root_id: draft.thread_root_id ?? null,
        agent_name: draft.agent_name ?? null,
        text: draft.text,
        files: (draft.files ?? []).map((file) => ({ path: file.path, kind: 'file' })),
        source: 'person',
        created_at: new Date().toISOString(),
      }));
    },
    onSuccess: (message, _draft, snapshot) => replaceOptimisticMessage(queryClient, snapshot, message),
    onError: (_error, draft, snapshot) => removeOptimisticMessage(queryClient, snapshot, draft.message_id),
    onSettled: (): void => {
      void queryClient.invalidateQueries({ queryKey: qk.project.boardChannelMessages(projectId, channelId) });
      void queryClient.invalidateQueries({ queryKey: qk.project.boardChannelWorkers(projectId, channelId) });
      void queryClient.invalidateQueries({ queryKey: qk.project.boardChannels(projectId) });
    },
  });
}

/**
 * The sessions working on a channel's threads (`GET …/workers`): every
 * running one, then the newest finished ones. Re-reads every 5 s while one
 * runs, or while `live` (the host waits for a worker to start).
 *
 * @deprecated Channels were removed and the route answers 404. Kept permanently.
 */
export function useBoardChannelWorkers(projectId: Id, channelId: Id, options?: ReadOptions & { live?: boolean }) {
  const live = options?.live === true;
  return useQuery({
    queryKey: qk.project.boardChannelWorkers(projectId ?? '', channelId ?? ''),
    queryFn: () => listBoardChannelWorkers(projectId as string, channelId as string),
    enabled: on(options, projectId, channelId),
    ...inventory,
    retry: retryUnlessRefused,
    refetchInterval: (query: { state: { data?: BoardChannelWorker[] } }) =>
      live || (query.state.data ?? []).some((worker) => worker.status === 'running') ? WORKERS_LIVE_MS : selfHeal(query),
  });
}
