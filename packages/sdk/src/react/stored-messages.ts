'use client';

/**
 * The stored-message read and the optimistic post that the 1:1 Agent chat
 * (`useBotMessages`, `useSendBotMessage`) and a Board channel
 * (`useBoardChannelMessages`, `usePostBoardChannelMessage`) share. Both read
 * `BotMessage` pages, newest first, and draw them oldest first. Internal: not
 * exported from `@kortix/sdk/react`.
 */

import { useInfiniteQuery, useQueryClient, type InfiniteData, type QueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef } from 'react';

import { useSyncStore } from '../browser/stores/sync-store';
import { botChatRefreshMark } from '../core/bots/live-reply';
import { ApiError } from '../core/http/api-client';
import type { BotMessage, BotMessageListOptions, BotMessagesResponse } from '../core/rest/projects-client/bots';
import { selectSessionLogThread, type SessionLogState } from '../core/session-log/store';
import { contract } from './query-contracts';

/** Messages one page reads (the server's default page). */
const PAGE_SIZE = 50;
/** How often the messages re-read while something works (`live`). */
const LIVE_MS = 5_000;
/** A burst of log changes (a step that ends, a tool call that finishes) is one re-read, this long after the last. */
const SETTLE_MS = 300;
/** The turn-end post can land after the log says the turn ended: one more re-read this long after a change. */
const LATE_POST_MS = 2_500;

const inventory = contract('inventory');
const selfHeal = inventory.refetchInterval as (query: unknown) => number | false;
/** A chat that does not exist (or a flag that is off) does not appear on a retry. */
const retryUnlessRefused = (count: number, error: unknown) =>
  !(error instanceof ApiError && (error.status === 403 || error.status === 404)) && count < 2;

/** Stored messages as `useBotMessages` and `useBoardChannelMessages` serve them. */
export interface BotMessagesView {
  /** Every message read so far, oldest first, each once. */
  messages: BotMessage[];
  /** Older messages exist: `loadOlder` reads the next page. */
  hasOlder: boolean;
  /** Read the next older page. One read at a time; a no-op when none is left. */
  loadOlder: () => Promise<void>;
  isLoadingOlder: boolean;
  /** The first page has not answered yet. False while the read is disabled. */
  isLoading: boolean;
  /** No cached page yet while enabled, including offline-paused reads. False while disabled. */
  isPending?: boolean;
  /** The read failed: an `ApiError` 404 `bot_not_found` when the flag is off or the caller has no chat with the Bot. */
  isError: boolean;
  error: unknown;
  /** Read every loaded page again (after a send: the prompt is stored when it is accepted). */
  refetch: () => Promise<void>;
}

/** Each session log's mark, computed once per log state: the store changes on every streamed word. */
const marks = new WeakMap<SessionLogState, string>();
function markOf(log: SessionLogState | undefined): string {
  if (!log) return '';
  let mark = marks.get(log);
  if (mark === undefined) {
    mark = botChatRefreshMark(selectSessionLogThread(log)?.messages ?? []);
    marks.set(log, mark);
  }
  return mark;
}

/** Each mark of `sessionIds`, joined: one string, so the store selector stays cheap and stable. */
function marksOf(logs: Record<string, SessionLogState | undefined>, sessionIds: readonly string[]): string {
  return sessionIds.map((id) => markOf(logs[id])).join('|');
}

/** The pages (newest first) as one list, oldest first, each message once. */
function oldestFirst(pages: readonly BotMessagesResponse[] | undefined): BotMessage[] {
  if (!pages) return [];
  const byId = new Map<string, BotMessage>();
  for (const page of [...pages].reverse()) for (const message of page.messages) byId.set(message.message_id, message);
  return [...byId.values()].sort((a, b) => a.seq - b.seq);
}

/**
 * Read stored messages under `queryKey` with `read`: the newest page first,
 * `loadOlder` for the page before the oldest `seq`. A change in the log of a
 * watched session (`watch`, comma-joined ids) re-reads it after 300 ms and
 * once more after 2.5 s. `live` re-reads every 5 s; otherwise every `idleMs`
 * when given, else only the inventory contract's error self-heal. A refusal
 * (403, 404) is not retried.
 */
export function useStoredMessages(
  queryKey: readonly unknown[],
  read: (options: BotMessageListOptions) => Promise<BotMessagesResponse>,
  options: { enabled: boolean; threadRootId: string | null; watch: string; live: boolean; idleMs?: number },
): BotMessagesView {
  const queryClient = useQueryClient();
  const { enabled, threadRootId, watch, live, idleMs } = options;
  const query = useInfiniteQuery({
    queryKey,
    queryFn: ({ pageParam }: { pageParam: number | undefined }) =>
      read({
        ...(pageParam === undefined ? {} : { before: pageParam }),
        limit: PAGE_SIZE,
        ...(threadRootId ? { thread_root_id: threadRootId } : {}),
      }),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (last: BotMessagesResponse) => (last.has_more && last.messages.length > 0 ? last.messages[0]!.seq : undefined),
    enabled,
    ...inventory,
    retry: retryUnlessRefused,
    refetchInterval: (q) => (live ? LIVE_MS : idleMs !== undefined && q.state.status !== 'error' ? idleMs : selfHeal(q)),
  });

  const watched = useMemo(() => (watch ? watch.split(',') : []), [watch]);
  const mark = useSyncStore((state) => (watched.length > 0 ? marksOf(state.sessionLogs, watched) : ''));
  const seen = useRef(mark);
  useEffect(() => {
    if (!enabled || seen.current === mark) return;
    seen.current = mark;
    const refresh = () => void queryClient.invalidateQueries({ queryKey, exact: true });
    const soon = setTimeout(refresh, SETTLE_MS);
    const late = setTimeout(refresh, LATE_POST_MS);
    return () => {
      clearTimeout(soon);
      clearTimeout(late);
    };
  }, [mark, enabled, queryClient, queryKey]);

  const pages = query.data?.pages;
  const messages = useMemo(() => oldestFirst(pages), [pages]);
  const { hasNextPage, isFetchingNextPage, fetchNextPage, refetch: refetchPages, isLoading, isError, error } = query;
  const isPending = enabled && query.isPending;
  const loadOlder = useCallback(async () => {
    if (hasNextPage && !isFetchingNextPage) await fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);
  const refetch = useCallback(async () => {
    await refetchPages();
  }, [refetchPages]);
  return useMemo(
    () => ({ messages, hasOlder: !!hasNextPage, loadOlder, isLoadingOlder: isFetchingNextPage, isLoading, isPending, isError, error, refetch }),
    [messages, hasNextPage, loadOlder, isFetchingNextPage, isLoading, isPending, isError, error, refetch],
  );
}

export type MessagePages = InfiniteData<BotMessagesResponse, number | undefined>;
/** The cached lists an optimistic insert wrote to, with what they held before. */
export type MessagesSnapshot = (readonly [readonly unknown[], MessagePages])[];

/** Change one cached message list when it is loaded. Returns what it held before. */
function editPages(queryClient: QueryClient, key: readonly unknown[], edit: (data: MessagePages) => MessagePages): MessagePages | undefined {
  const data = queryClient.getQueryData<MessagePages>(key);
  if (data && data.pages.length > 0) queryClient.setQueryData<MessagePages>(key, edit(data));
  return data;
}

/**
 * Add a person's message to the newest page of each loaded list in `keys`,
 * once per `messageId`. `make` builds it from the list's messages (for the
 * next `seq`). Returns the lists it wrote to.
 */
export function insertOptimisticMessage(
  queryClient: QueryClient,
  keys: readonly (readonly unknown[])[],
  messageId: string,
  make: (all: readonly BotMessage[]) => BotMessage,
): MessagesSnapshot {
  const snapshot: MessagesSnapshot = [];
  for (const key of keys) {
    const before = editPages(queryClient, key, (data) => {
      const all = data.pages.flatMap((page) => page.messages);
      if (all.some((message) => message.message_id === messageId)) return data;
      const [newest, ...older] = data.pages;
      return { ...data, pages: [{ ...newest!, messages: [...newest!.messages, make(all)] }, ...older] };
    });
    if (before) snapshot.push([key, before]);
  }
  return snapshot;
}

/** The stored message replaces its optimistic row in each list the insert wrote to. */
export function replaceOptimisticMessage(queryClient: QueryClient, snapshot: MessagesSnapshot | undefined, message: BotMessage): void {
  for (const [key] of snapshot ?? []) {
    editPages(queryClient, key, (data) => ({
      ...data,
      pages: data.pages.map((page) => ({ ...page, messages: page.messages.map((m) => (m.message_id === message.message_id ? message : m)) })),
    }));
  }
}

/** Only this message comes back out: another send in flight keeps its own row. */
export function removeOptimisticMessage(queryClient: QueryClient, snapshot: MessagesSnapshot | undefined, messageId: string | undefined): void {
  for (const [key] of snapshot ?? []) {
    editPages(queryClient, key, (data) => ({
      ...data,
      pages: data.pages.map((page) => ({ ...page, messages: page.messages.filter((m) => m.message_id !== messageId) })),
    }));
  }
}
