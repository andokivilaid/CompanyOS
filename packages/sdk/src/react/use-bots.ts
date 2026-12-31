'use client';

import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { ApiError } from '../core/http/api-client';
import {
  addBotChannel,
  addBotMember,
  archiveBot,
  createBot,
  createBotImessagePairing,
  deleteBot,
  getBot,
  getNeedsYou,
  listAllBotRuns,
  listBotChannels,
  listBotImessageHandles,
  listBotInbox,
  listBotMembers,
  listBotRuns,
  listBots,
  markBotRead,
  markBotUnread,
  openBotChat,
  removeBotChannel,
  removeBotImessageHandle,
  removeBotMember,
  resolveBotInboxItem,
  setBotTabs,
  unarchiveBot,
  updateBot,
  type Bot,
  type BotCreateInput,
  type BotDeleteResponse,
  type BotImessageHandleList,
  type BotInboxItem,
  type BotInboxStatus,
  type BotMemberPrincipalType,
  type BotRun,
  type BotTab,
  type BotTabsResponse,
  type BotUpdateInput,
} from '../core/rest/projects-client';
import { addWorkspaceMemoryNote } from '../core/rest/projects-client/memory';
import { stopSessions } from './stop-sessions';
import { prefetchSessionOpen } from './prefetch-session-open';
import { contract } from './query-contracts';
import { invalidateProject } from './invalidate-project';
import { qk } from './query-keys';

// Every hook takes `null` ids while the project's `kortix_v2_ux` flag is off: nothing loads.
type Id = string | null | undefined;
type ReadOptions = { enabled?: boolean };

const inventory = contract('inventory');
/** How often the needs-you feed and the Bot reads re-read (`useNeedsYou`, `useBots`, `useBot`). */
const NEEDS_YOU_POLL_MS = 15_000;
/** The poll stops while the page is hidden: coming back to it reads at once, not at the next tick. */
const feedReads = { refetchInterval: NEEDS_YOU_POLL_MS, refetchOnWindowFocus: 'always' } as const;
const on = (options: ReadOptions | undefined, ...ids: Id[]) => options?.enabled !== false && ids.every((id) => !!id);
/** A missing or forbidden Bot does not appear on a retry. */
const retryUnlessRefused = (count: number, error: unknown) =>
  !(error instanceof ApiError && (error.status === 403 || error.status === 404)) && count < 2;

// These writes send `showErrors: false`: the caller shows the refusal (`bot_forbidden`, `bot_invalid`).
// A hook-level `onError` keeps the QueryClient's default mutation `onError` from adding a generic toast.
const callerShowsError = () => {};

/** Every cached copy of one Bot: its own entry and its row in each list. */
function botCopies(queryClient: QueryClient, projectId: string, botId: string) {
  return [
    [qk.project.bot(projectId, botId), queryClient.getQueryData<Bot>(qk.project.bot(projectId, botId))] as const,
    ...queryClient.getQueriesData<Bot[]>({ queryKey: qk.project.botLists(projectId) }),
  ];
}

/** Cache entries as they were before an optimistic write. */
type Snapshot = (readonly [readonly unknown[], unknown])[];

/** Patch every cached copy of one Bot; returns what was there, for `restore`. */
function patchBot(queryClient: QueryClient, projectId: string, botId: string, patch: (bot: Bot) => Bot): Snapshot {
  const before = botCopies(queryClient, projectId, botId);
  queryClient.setQueryData<Bot>(qk.project.bot(projectId, botId), (bot) => (bot ? patch(bot) : bot));
  queryClient.setQueriesData<Bot[]>({ queryKey: qk.project.botLists(projectId) }, (list) =>
    list?.map((bot) => (bot.bot_id === botId ? patch(bot) : bot)),
  );
  return before;
}

/** Put back cache entries a snapshot holds (an optimistic write the server refused). */
function restore(queryClient: QueryClient, snapshot: Snapshot | undefined) {
  for (const [key, data] of snapshot ?? []) queryClient.setQueryData(key, data);
}

/** A list read that runs in the background: a write's pending state never waits for it. */
const refresh = (queryClient: QueryClient, ...keys: (readonly unknown[])[]) => {
  for (const queryKey of keys) void queryClient.invalidateQueries({ queryKey });
};

/**
 * The Bots the caller can use (`GET /projects/:id/bots`). `archived: true` adds the archived ones the caller can configure.
 * Re-reads on the needs-you poll while the page is in front, so each row's unread dot, count and status stay current.
 * A reader that mounts on a list that failed less than one poll ago does not read again: a refetch turns the error back
 * into loading, so a reader that only the error state mounts would restart the read each time it fails.
 */
export function useBots(projectId: Id, options?: ReadOptions & { archived?: boolean; poll?: boolean }) {
  const archived = options?.archived === true;
  const poll = options?.poll !== false;
  return useQuery({
    queryKey: qk.project.botList(projectId ?? '', archived),
    queryFn: async () => withoutDeleted(projectId as string, await listBots(projectId as string, { archived })),
    enabled: on(options, projectId),
    ...inventory,
    ...(poll ? feedReads : { refetchInterval: false as const }),
    retryOnMount: (query) => inventory.retryOnMount(query) && Date.now() - query.state.errorUpdatedAt >= NEEDS_YOU_POLL_MS,
  });
}

/** One Bot. The error is an `ApiError`: 404 `bot_not_found`, 403 `bot_forbidden`; neither is retried. */
export function useBot(projectId: Id, botId: Id, options?: ReadOptions) {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: qk.project.bot(projectId ?? '', botId ?? ''),
    queryFn: () => getBot(projectId as string, botId as string),
    enabled: on(options, projectId, botId),
    ...inventory,
    refetchInterval: NEEDS_YOU_POLL_MS,
    retry: retryUnlessRefused,
    // Opened from a list or the sidebar, the Bot shows at once; its own read replaces it.
    placeholderData: () =>
      queryClient
        .getQueriesData<Bot[]>({ queryKey: qk.project.botLists(projectId ?? '') })
        .flatMap(([, list]) => list ?? [])
        .find((bot) => bot.bot_id === botId),
  });
}

/**
 * The caller's one-to-one chat with a Bot: `POST …/bots/:botId/chat?threads=1`
 * on mount, which gets or creates it and creates no session (`openBotChat`,
 * `threads: true`). `data.workers` lists the sessions that work on its
 * threads. An API from before threads ignores the query and returns no
 * `workers`: pass `data.session_id` to `useSession`. Each new
 * mount asks again, so a session the API replaced (`generation` + 1) is
 * picked up; a window refocus does not, so an open thread never switches
 * sessions under the reader.
 */
export function useBotChat(projectId: Id, botId: Id, options?: ReadOptions) {
  return useQuery({
    queryKey: qk.project.botChat(projectId ?? '', botId ?? ''),
    queryFn: () => openBotChat(projectId as string, botId as string, { threads: true }),
    enabled: on(options, projectId, botId),
    ...inventory,
    staleTime: 0,
    refetchOnWindowFocus: false,
    retry: retryUnlessRefused,
  });
}

/**
 * Start a Bot's reads on intent to open it (hover or focus on its row), so
 * the page paints from cache. Returns `(botId, also?) => void`. It reads the
 * Bot, and when the Bot's chat is cached, starts that chat session's open
 * read (`prefetchSessionOpen`). It never opens the chat: that route is a POST
 * that gets or creates one. `also` adds the reads one surface needs before it
 * opens: `members` and `channels` (settings), `inbox` (the open inbox). Each
 * read is skipped while its cache is fresh and never rejects.
 */
export function usePrefetchBot(projectId: Id): PrefetchBot {
  const queryClient = useQueryClient();
  // One function per client and project: a host can key a memo or an effect on it.
  let byProject = prefetchers.get(queryClient);
  if (!byProject) prefetchers.set(queryClient, (byProject = new Map()));
  const key = projectId ?? '';
  let prefetch = byProject.get(key);
  if (!prefetch) byProject.set(key, (prefetch = makePrefetchBot(queryClient, projectId)));
  return prefetch;
}

type PrefetchBot = (botId: string, also?: { members?: boolean; channels?: boolean; inbox?: boolean }) => void;
const prefetchers = new WeakMap<QueryClient, Map<string, PrefetchBot>>();

function makePrefetchBot(queryClient: QueryClient, projectId: Id): PrefetchBot {
  return (botId, also) => {
    if (!projectId || !botId) return;
    const staleTime = inventory.staleTime;
    void queryClient.prefetchQuery({ queryKey: qk.project.bot(projectId, botId), queryFn: () => getBot(projectId, botId), staleTime });
    const chat = queryClient.getQueryData<{ session_id?: string }>(qk.project.botChat(projectId, botId));
    if (chat?.session_id) void prefetchSessionOpen(queryClient, projectId, chat.session_id);
    if (also?.members) {
      void queryClient.prefetchQuery({ queryKey: qk.project.botMembers(projectId, botId), queryFn: () => listBotMembers(projectId, botId), staleTime });
    }
    if (also?.channels) {
      void queryClient.prefetchQuery({ queryKey: qk.project.botChannels(projectId, botId), queryFn: () => listBotChannels(projectId, botId), staleTime });
    }
    if (also?.inbox) {
      void queryClient.prefetchQuery({
        queryKey: qk.project.botInbox(projectId, botId, 'open'),
        queryFn: () => listBotInbox(projectId, botId, { status: 'open' }),
        staleTime,
      });
    }
  };
}

/**
 * One Bot's runs: the caller's own and channel runs, or all of them for a person who can configure it.
 * `live`: the host knows the Bot is mid-turn and may start a task, so the list re-reads every 5 s
 * even before one runs.
 */
export function useBotRuns(projectId: Id, botId: Id, options?: ReadOptions & { live?: boolean; poll?: boolean }) {
  const live = options?.live === true;
  const poll = options?.poll !== false;
  return useQuery({
    queryKey: qk.project.botRuns(projectId ?? '', botId ?? ''),
    queryFn: () => listBotRuns(projectId as string, botId as string),
    enabled: on(options, projectId, botId),
    ...inventory,
    // While the Bot's turn is busy (`live`), or a task it started runs (a run
    // other than the chat), the list re-reads every 5 s, so a new task, its
    // steps, status and time move on screen; otherwise the inventory
    // contract's error self-heal applies. `poll: false` pauses the interval.
    refetchInterval: (query) => {
      if (!poll) return false;
      return live || (query.state.data ?? []).some((run) => run.trigger !== 'chat' && run.status === 'running')
        ? BOT_RUNS_LIVE_MS
        : (inventory.refetchInterval as (q: typeof query) => number | false)(query);
    },
  });
}

/** How often a Bot's runs re-read while one of its tasks runs (`useBotRuns`). */
const BOT_RUNS_LIVE_MS = 5_000;

/** How often the caller's runs re-read when none of them runs (`useAllBotRuns`). */
const ALL_BOT_RUNS_IDLE_MS = 60_000;

/**
 * The working sessions of all the caller's Bot chats, newest first
 * (`GET /workspaces/:id/bot-runs`). Re-reads every 5 s while any of them
 * runs, every 60 s otherwise.
 */
export function useAllBotRuns(projectId: Id, options?: ReadOptions) {
  return useQuery({
    queryKey: qk.project.botAllRuns(projectId ?? ''),
    queryFn: () => listAllBotRuns(projectId as string),
    enabled: on(options, projectId),
    ...inventory,
    refetchInterval: (query: { state: { data?: BotRun[] } }) =>
      (query.state.data ?? []).some((run) => run.status === 'running') ? BOT_RUNS_LIVE_MS : ALL_BOT_RUNS_IDLE_MS,
  });
}

/**
 * What waits on the caller across the workspace (`GET /workspaces/:id/needs-you`):
 * `{ items, resolved_today, by_bot }`. `bot` keeps one Bot's items (its slug).
 * Re-reads every 15 s, and when the page comes back to the front. Each item resolves at its own `href`; this read never
 * resolves anything.
 */
export function useNeedsYou(projectId: Id, options?: ReadOptions & { bot?: string; poll?: boolean }) {
  const bot = options?.bot || undefined;
  const poll = options?.poll !== false;
  return useQuery({
    queryKey: qk.project.needsYou(projectId ?? '', bot),
    // The caller's IANA zone: "Resolved today" starts at their midnight, not UTC's.
    queryFn: () => getNeedsYou(projectId as string, { ...(bot ? { bot } : {}), ...localTimeZone() }),
    enabled: on(options, projectId),
    ...inventory,
    ...(poll ? feedReads : { refetchInterval: false as const }),
  });
}

/** The runtime's IANA time zone, when it reports one. */
function localTimeZone(): { tz?: string } {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return tz ? { tz } : {};
  } catch {
    return {};
  }
}

/**
 * One Bot's inbox items the caller can see; `status` keeps only `open` or `resolved` ones.
 * @deprecated Bots v1 retired this route (410 bot_route_retired). Kept permanently. Read `useNeedsYou`.
 */
export function useBotInbox(projectId: Id, botId: Id, options?: ReadOptions & { status?: BotInboxStatus }) {
  const status = options?.status;
  return useQuery({
    queryKey: qk.project.botInbox(projectId ?? '', botId ?? '', status),
    queryFn: () => listBotInbox(projectId as string, botId as string, status ? { status } : undefined),
    enabled: on(options, projectId, botId),
    ...inventory,
  });
}

/**
 * The Channels one Bot is a member of.
 * @deprecated Bots v1 retired this route (410 bot_route_retired). Kept permanently.
 */
export function useBotChannels(projectId: Id, botId: Id, options?: ReadOptions) {
  return useQuery({
    queryKey: qk.project.botChannels(projectId ?? '', botId ?? ''),
    queryFn: () => listBotChannels(projectId as string, botId as string),
    enabled: on(options, projectId, botId),
    ...inventory,
  });
}

/**
 * After a Bot write: the Bot the server returned into its entry and its list
 * rows, then the lists read again in the background. `refetchChat`: the chat
 * too, for a write that changes who is in it (`visibility` → `member_count`)
 * or whether it opens (archive, unarchive). Returns nothing, so the write's
 * pending state ends with the server's answer, not with the refetches.
 */
function useBotWritten(projectId: string) {
  const queryClient = useQueryClient();
  return (bot: Bot, refetchChat = false): void => {
    patchBot(queryClient, projectId, bot.bot_id, () => bot);
    queryClient.setQueryData(qk.project.bot(projectId, bot.bot_id), bot);
    refresh(queryClient, qk.project.botLists(projectId), ...(refetchChat ? [qk.project.botChat(projectId, bot.bot_id)] : []));
  };
}

/**
 * Mark the caller's chat with a Bot read, by Bot id (its slug). Optimistic:
 * the Bot's `unread` turns false in its entry and in every list at once, and
 * a refusal puts the old value back. A read of the Bot or a list already in
 * flight is stopped first, so it cannot bring the dot back; the lists read
 * again when the write settles.
 */
export function useMarkBotRead(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation<void, unknown, string, Snapshot>({
    mutationFn: (botId) => markBotRead(projectId, botId),
    onMutate: async (botId) => {
      await Promise.all([
        queryClient.cancelQueries({ queryKey: qk.project.bot(projectId, botId) }),
        queryClient.cancelQueries({ queryKey: qk.project.botLists(projectId) }),
      ]);
      return patchBot(queryClient, projectId, botId, (bot) => ({ ...bot, unread: false }));
    },
    onError: (_error, _botId, snapshot) => restore(queryClient, snapshot),
    onSettled: (): void => refresh(queryClient, qk.project.botLists(projectId)),
  });
}

/** Mark the caller's chat with a Bot unread, to come back to it later. The dot shows at once and goes when the server refuses. */
export function useMarkBotUnread(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation<void, unknown, string, Snapshot>({
    mutationFn: (botId) => markBotUnread(projectId, botId),
    onMutate: async (botId) => {
      await Promise.all([
        queryClient.cancelQueries({ queryKey: qk.project.bot(projectId, botId) }),
        queryClient.cancelQueries({ queryKey: qk.project.botLists(projectId) }),
      ]);
      return patchBot(queryClient, projectId, botId, (bot) => ({ ...bot, unread: true }));
    },
    onError: (_error, _botId, snapshot) => restore(queryClient, snapshot),
    onSettled: (): void => refresh(queryClient, qk.project.botLists(projectId)),
  });
}

/** Create a Bot; the caller owns it. Resolves the new Bot. */
export function useCreateBot(projectId: string) {
  const queryClient = useQueryClient();
  const written = useBotWritten(projectId);
  return useMutation({
    mutationFn: (input: BotCreateInput) => createBot(projectId, input),
    onError: callerShowsError,
    onSuccess: (bot: Bot) => {
      deletedBots(projectId).delete(bot.bot_id);
      // The new Bot joins every cached list at once (newest first), after My Kortix, which the server lists first.
      queryClient.setQueriesData<Bot[]>({ queryKey: qk.project.botLists(projectId) }, (list) => {
        if (!list) return list;
        const rest = list.filter((b) => b.bot_id !== bot.bot_id);
        const at = rest.findIndex((b) => !b.builtin);
        return at < 0 ? [...rest, bot] : [...rest.slice(0, at), bot, ...rest.slice(at)];
      });
      written(bot);
    },
  });
}

/**
 * The Bots this client deletes, per project: `running` while the request is
 * out, then `gone`. A list read that started earlier, or one that a server
 * answers from an older config, still names them: `withoutDeleted` takes them
 * out, so a deleted Bot never comes back for a moment.
 */
const deletions = new Map<string, Map<string, 'running' | 'gone'>>();
function deletedBots(projectId: string) {
  let bots = deletions.get(projectId);
  if (!bots) deletions.set(projectId, (bots = new Map()));
  return bots;
}
const withoutDeleted = (projectId: string, list: Bot[]): Bot[] => {
  const deleted = deletedBots(projectId);
  return deleted.size > 0 ? list.filter((bot) => !deleted.has(bot.bot_id)) : list;
};
/** How long a deleted Bot stays out of the lists after the server's answer. After that the server's list decides. */
const DELETED_BOT_HIDDEN_MS = 60_000;

/**
 * Delete a Bot, by Bot id (its slug); needs `access.configure`. The Bot leaves
 * every list at once. Several deletes in a row run side by side, and the
 * server saves them together; a refused one puts back only its own Bot. A Bot
 * that is gone already counts as deleted. The caller shows the refusal
 * (`bot_is_default`, `bot_triggers_need_delete`, `bot_forbidden`).
 */
export function useDeleteBot(projectId: string) {
  const queryClient = useQueryClient();
  const lists = { queryKey: qk.project.botLists(projectId) };
  return useMutation<BotDeleteResponse, unknown, string, Snapshot>({
    mutationFn: async (botId) => {
      try {
        return await deleteBot(projectId, botId);
      } catch (error) {
        if (error instanceof ApiError && error.status === 404 && error.code === 'bot_not_found') return { bot_id: botId, removed_triggers: [] };
        throw error;
      }
    },
    onMutate: async (botId) => {
      deletedBots(projectId).set(botId, 'running');
      const before = queryClient.getQueriesData<Bot[]>(lists);
      queryClient.setQueriesData<Bot[]>(lists, (list) => list?.filter((bot) => bot.bot_id !== botId));
      return before;
    },
    onError: (_error, botId, before) => {
      deletedBots(projectId).delete(botId);
      // Only this Bot returns, before the first Bot that followed it and is still listed: other deletes may still run.
      for (const [key, list] of before ?? []) {
        const old = list as Bot[] | undefined;
        const at = old?.findIndex((bot) => bot.bot_id === botId) ?? -1;
        if (!old || at < 0) continue;
        queryClient.setQueryData<Bot[]>(key, (now) => {
          if (!now || now.some((bot) => bot.bot_id === botId)) return now;
          const next = old.slice(at + 1).map((bot) => now.findIndex((entry) => entry.bot_id === bot.bot_id)).find((i) => i >= 0) ?? now.length;
          return [...now.slice(0, next), old[at]!, ...now.slice(next)];
        });
      }
    },
    onSuccess: (_answer, botId) => {
      const deleted = deletedBots(projectId);
      deleted.set(botId, 'gone');
      setTimeout(() => {
        if (deleted.get(botId) === 'gone') deleted.delete(botId);
      }, DELETED_BOT_HIDDEN_MS);
      queryClient.removeQueries({ queryKey: qk.project.bot(projectId, botId) });
    },
    onSettled: (): void => {
      // The last delete of a burst reads the workspace again, once for all of them.
      if ([...deletedBots(projectId).values()].includes('running')) return;
      refresh(queryClient, qk.project.botLists(projectId));
      void invalidateProject(queryClient, projectId);
    },
  });
}

/**
 * Change a Bot: `{ botId, input }`. Optimistic: every cached copy of the Bot
 * shows the change at once, and a refusal puts the old values back.
 * `visibility` needs `access.share`; the server derives `access` and
 * `member_count` from it, so that change waits for the answer and also
 * refreshes the chat. A change to the name, instructions, model or Drive
 * also refreshes the chat: the server may replace its session (a new
 * `generation`), and a send must never go to the replaced one.
 */
export function useUpdateBot(projectId: string) {
  const queryClient = useQueryClient();
  const written = useBotWritten(projectId);
  return useMutation<Bot, unknown, { botId: string; input: BotUpdateInput }, { snapshot?: Snapshot; seq: number }>({
    mutationFn: (args) => updateBot(projectId, args.botId, args.input),
    onMutate: async (args) => {
      const seq = nextEdit(projectId, args.botId);
      const { visibility: _derived, ...input } = args.input;
      if (Object.keys(input).length === 0) return { seq };
      await queryClient.cancelQueries({ queryKey: qk.project.bot(projectId, args.botId) });
      return { seq, snapshot: patchBot(queryClient, projectId, args.botId, (bot) => ({ ...bot, ...input }) as Bot) };
    },
    // Only the latest edit to a Bot writes its answer. An older reply or
    // refusal would overwrite the newer value on screen, so it reads the Bot
    // again instead, and the latest edit's answer settles it.
    onError: (_error, args, context) => {
      if (context && isLatestEdit(projectId, args.botId, context.seq)) restore(queryClient, context.snapshot);
      else refresh(queryClient, qk.project.botLists(projectId));
    },
    onSuccess: (bot, args, context) => {
      const chatChanged = CHAT_FIELDS.some((field) => args.input[field] !== undefined);
      if (!context || isLatestEdit(projectId, args.botId, context.seq)) written(bot, chatChanged);
      // An older edit that answers after a newer one may still have replaced the chat's session: the chat reads again too.
      else refresh(queryClient, qk.project.botLists(projectId), ...(chatChanged ? [qk.project.botChat(projectId, args.botId)] : []));
    },
  });
}

/**
 * The mutation of `useSetBotTabs` (not exported from `./react`). Optimistic: every
 * cached copy of the Bot (its entry and its row in each list) shows the new
 * tabs at once; a refusal puts the earlier ones back; the answer writes the
 * tabs as stored. A read of the Bot already in flight is stopped first, so it
 * cannot bring the old tabs back. Only the latest change to a Bot's tabs
 * settles them: an older answer reads the Bot again instead.
 */
export function setBotTabsMutation(queryClient: QueryClient, projectId: string) {
  return {
    // One queue per workspace, shared by every hook: a later change waits for the earlier one,
    // so an add then a remove can never land on the server in reverse order.
    scope: { id: `bot-tabs:${projectId}` },
    mutationFn: (args: { botId: string; tabs: BotTab[] }) => setBotTabs(projectId, args.botId, args.tabs),
    onMutate: async (args: { botId: string; tabs: BotTab[] }) => {
      const seq = nextEdit(projectId, `${args.botId}#tabs`);
      await Promise.all([
        queryClient.cancelQueries({ queryKey: qk.project.bot(projectId, args.botId) }),
        queryClient.cancelQueries({ queryKey: qk.project.botLists(projectId) }),
      ]);
      return { seq, snapshot: patchBot(queryClient, projectId, args.botId, (bot) => ({ ...bot, tabs: args.tabs })) };
    },
    onError: (_error: unknown, args: { botId: string }, context: { seq: number; snapshot: Snapshot } | undefined) => {
      if (context && isLatestEdit(projectId, `${args.botId}#tabs`, context.seq)) restore(queryClient, context.snapshot);
      else refresh(queryClient, qk.project.bot(projectId, args.botId), qk.project.botLists(projectId));
    },
    onSuccess: (stored: BotTabsResponse, args: { botId: string }, context: { seq: number } | undefined) => {
      if (!context || isLatestEdit(projectId, `${args.botId}#tabs`, context.seq)) patchBot(queryClient, projectId, args.botId, (bot) => ({ ...bot, tabs: stored.tabs }));
      else refresh(queryClient, qk.project.bot(projectId, args.botId), qk.project.botLists(projectId));
    },
  };
}

/**
 * Replace an Agent page's tabs after Chat, by Bot id (`setBotTabs`): every
 * member who opens the agent sees the new list. Needs `access.configure`.
 * Optimistic, with the earlier tabs put back on a refusal
 * (`setBotTabsMutation`). The caller shows the refusal: no generic toast.
 */
export function useSetBotTabs(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation(setBotTabsMutation(queryClient, projectId));
}

/** The fields whose change can replace the chat's session or change who is in it. */
const CHAT_FIELDS = ['visibility', 'name', 'instructions', 'model', 'drive_enabled'] as const satisfies readonly (keyof BotUpdateInput)[];

/** The order of edits to each Bot in this page, so an older answer never overwrites a newer edit. */
const editSeq = new Map<string, number>();
const nextEdit = (projectId: string, botId: string) => {
  const seq = (editSeq.get(`${projectId}:${botId}`) ?? 0) + 1;
  editSeq.set(`${projectId}:${botId}`, seq);
  return seq;
};
const isLatestEdit = (projectId: string, botId: string, seq: number) => editSeq.get(`${projectId}:${botId}`) === seq;

/**
 * Stop the turns that run for an Agent's chat: `mutate(sessionIds)`, the
 * running workers of the chat (`BotChatWorker.session_id`). Each session's
 * prompt inbox is held first, as Stop on a session does, so a message queued
 * behind the turn does not start it again; then the turn is aborted. The chat,
 * its runs and the Bot lists read again after.
 */
export function useStopBotWork(projectId: string, botId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (sessionIds: readonly string[]) => stopSessions(projectId, sessionIds),
    onError: callerShowsError,
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: qk.project.botChat(projectId, botId) });
      void queryClient.invalidateQueries({ queryKey: qk.project.botRuns(projectId, botId) });
      void queryClient.invalidateQueries({ queryKey: qk.project.botLists(projectId) });
    },
  });
}

/**
 * Archive a Bot by id.
 * @deprecated Bots v1 retired this route (410 bot_route_retired). Kept permanently.
 */
export function useArchiveBot(projectId: string) {
  const written = useBotWritten(projectId);
  return useMutation({
    mutationFn: (botId: string) => archiveBot(projectId, botId),
    onError: callerShowsError,
    onSuccess: (bot: Bot) => written(bot, true),
  });
}

/**
 * Unarchive a Bot by id.
 * @deprecated Bots v1 retired this route (410 bot_route_retired). Kept permanently.
 */
export function useUnarchiveBot(projectId: string) {
  const written = useBotWritten(projectId);
  return useMutation({
    mutationFn: (botId: string) => unarchiveBot(projectId, botId),
    onError: callerShowsError,
    onSuccess: (bot: Bot) => written(bot, true),
  });
}

/**
 * Answer one inbox item: `{ itemId, answer? }`. The answer goes to the session
 * that raised it. Optimistic: the item leaves the open inbox and the Bot's
 * open count drops at once; a refusal puts both back. Then the inbox, the Bot
 * and the lists read again in the background.
 * @deprecated Bots v1 retired this route (410 bot_route_retired). Kept permanently.
 */
export function useResolveBotInboxItem(projectId: string, botId: string) {
  const queryClient = useQueryClient();
  const openInbox = qk.project.botInbox(projectId, botId, 'open');
  return useMutation<BotInboxItem, unknown, { itemId: string; answer?: string }, Snapshot>({
    mutationFn: (args) =>
      resolveBotInboxItem(projectId, botId, args.itemId, args.answer === undefined ? {} : { answer: args.answer }),
    onMutate: async (args) => {
      await queryClient.cancelQueries({ queryKey: qk.project.botInbox(projectId, botId) });
      const inbox: Snapshot[number] = [openInbox, queryClient.getQueryData<BotInboxItem[]>(openInbox)];
      queryClient.setQueryData<BotInboxItem[]>(openInbox, (items) => items?.filter((item) => item.item_id !== args.itemId));
      const bots = patchBot(queryClient, projectId, botId, (bot) => ({ ...bot, open_inbox_count: Math.max(0, bot.open_inbox_count - 1) }));
      return [inbox, ...bots];
    },
    onError: (_error, _args, snapshot) => restore(queryClient, snapshot),
    onSettled: (): void =>
      refresh(queryClient, qk.project.botInbox(projectId, botId), qk.project.bot(projectId, botId), qk.project.botLists(projectId)),
  });
}

/**
 * "Remember this" for a Bot: append one sentence to the Bot's memory.
 * `scope: 'bot'` writes the Bot-wide memory (needs `access.configure`, else
 * an `ApiError` 403 `forbidden`); `scope: 'mine'` writes the caller's private
 * memory with the Bot. Pass the `Bot` (its `memory_layer_keys`); with none,
 * the mutation rejects and sends nothing. Refreshes every memory read.
 * @deprecated A v1 Bot keeps its memory in its own Drive folder (`Bot.drive_path`, mounted at `/drives/agent`). Kept permanently.
 */
export function useAddBotMemoryNote(projectId: string, bot: Pick<Bot, 'memory_layer_keys'> | null | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { scope: 'bot' | 'mine'; text: string; source_session_id?: string }) => {
      const key = bot?.memory_layer_keys?.[input.scope];
      if (!key) return Promise.reject(new Error('This Bot has no memory to write.'));
      const { scope: _scope, ...note } = input;
      return addWorkspaceMemoryNote(projectId, key, note);
    },
    onError: callerShowsError,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: qk.project.memory(projectId) }),
  });
}

/**
 * Add the Bot to a Channel by space id. The caller must be a member of the Channel.
 * @deprecated Bots v1 retired this route (410 bot_route_retired). Kept permanently.
 */
export function useAddBotChannel(projectId: string, botId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (spaceId: string) => addBotChannel(projectId, botId, spaceId),
    onError: callerShowsError,
    onSuccess: (): void => refresh(queryClient, qk.project.botChannels(projectId, botId)),
  });
}

/**
 * Remove the Bot from a Channel by space id.
 * @deprecated Bots v1 retired this route (410 bot_route_retired). Kept permanently.
 */
export function useRemoveBotChannel(projectId: string, botId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (spaceId: string) => removeBotChannel(projectId, botId, spaceId),
    onError: callerShowsError,
    onSuccess: (): void => refresh(queryClient, qk.project.botChannels(projectId, botId)),
  });
}

/**
 * The people and groups one Bot is shared with (`access.use` or `access.share`).
 * @deprecated Bots v1 retired this route (410 bot_route_retired). Kept permanently.
 */
export function useBotMembers(projectId: Id, botId: Id, options?: ReadOptions) {
  return useQuery({
    queryKey: qk.project.botMembers(projectId ?? '', botId ?? ''),
    queryFn: () => listBotMembers(projectId as string, botId as string),
    enabled: on(options, projectId, botId),
    ...inventory,
    retry: retryUnlessRefused,
  });
}

/** After a member write: the Bot (its `access`), its members and its chat (`member_count`) read again, in the background. */
function useBotMembersWritten(projectId: string, botId: string) {
  const queryClient = useQueryClient();
  return (): void => refresh(queryClient, qk.project.bot(projectId, botId), qk.project.botMembers(projectId, botId), qk.project.botChat(projectId, botId));
}

/**
 * Share the Bot with a person or a group: `{ principalType, principalId }`.
 * Needs `access.share`. The caller shows the refusal (400 `bot_invalid`, 403 `bot_forbidden`).
 * @deprecated Bots v1 retired this route (410 bot_route_retired). Kept permanently.
 */
export function useAddBotMember(projectId: string, botId: string) {
  const written = useBotMembersWritten(projectId, botId);
  return useMutation({
    mutationFn: (args: { principalType: BotMemberPrincipalType; principalId: string }) =>
      addBotMember(projectId, botId, args.principalType, args.principalId),
    onError: callerShowsError,
    onSuccess: () => written(),
  });
}

/**
 * Stop sharing the Bot with a person or a group: `{ principalType, principalId }`. A person may remove themselves.
 * @deprecated Bots v1 retired this route (410 bot_route_retired). Kept permanently.
 */
export function useRemoveBotMember(projectId: string, botId: string) {
  const written = useBotMembersWritten(projectId, botId);
  return useMutation({
    mutationFn: (args: { principalType: BotMemberPrincipalType; principalId: string }) =>
      removeBotMember(projectId, botId, args.principalType, args.principalId),
    onError: callerShowsError,
    onSuccess: () => written(),
  });
}

/** How often the iMessage handles re-read while the pairing pane is open (`useBotImessageHandles` with `poll`). */
const IMESSAGE_POLL_MS = 2_000;

/**
 * The caller's phone numbers and emails paired with one Bot, and whether the
 * server offers iMessage (`available`: false when it has no iMessage
 * provider). `poll: true` re-reads every 2 s, so a phone that texts its
 * pairing code appears without a reload. The error is an `ApiError`: 403
 * `feature_disabled` when `kortix_v2_ux` is off; refusals are not retried.
 * @deprecated Bots v1 retired this route (410 bot_route_retired). Kept permanently.
 */
export function useBotImessageHandles(projectId: Id, botId: Id, options?: ReadOptions & { poll?: boolean }) {
  return useQuery({
    queryKey: qk.project.botImessageHandles(projectId ?? '', botId ?? ''),
    queryFn: () => listBotImessageHandles(projectId as string, botId as string),
    enabled: on(options, projectId, botId),
    ...inventory,
    retry: retryUnlessRefused,
    ...(options?.poll ? { refetchInterval: IMESSAGE_POLL_MS } : {}),
  });
}

/**
 * Issue a pairing code for the caller and the Bot. Resolves the
 * `BotImessagePairing` (code, expiry, `sms_url`, `qr_url`). Changes no cached
 * read: the handle appears only after the phone texts the code.
 * @deprecated Bots v1 retired this route (410 bot_route_retired). Kept permanently.
 */
export function useCreateBotImessagePairing(projectId: string, botId: string) {
  return useMutation({
    mutationFn: () => createBotImessagePairing(projectId, botId),
    onError: callerShowsError,
  });
}

/**
 * Disconnect a phone number or email from the Bot, by handle. Optimistic: the
 * handle leaves the list at once (the pane's poll is cancelled first, so it
 * cannot bring it back), and a refusal puts it back. Then the handles read again.
 * @deprecated Bots v1 retired this route (410 bot_route_retired). Kept permanently.
 */
export function useRemoveBotImessageHandle(projectId: string, botId: string) {
  const queryClient = useQueryClient();
  const key = qk.project.botImessageHandles(projectId, botId);
  return useMutation<void, unknown, string, Snapshot>({
    mutationFn: (handle) => removeBotImessageHandle(projectId, botId, handle),
    onMutate: async (handle) => {
      await queryClient.cancelQueries({ queryKey: key });
      const before: Snapshot = [[key, queryClient.getQueryData<BotImessageHandleList>(key)]];
      queryClient.setQueryData<BotImessageHandleList>(key, (list) => (list ? { ...list, handles: list.handles.filter((h) => h.handle !== handle) } : list));
      return before;
    },
    onError: (_error, _handle, snapshot) => restore(queryClient, snapshot),
    onSettled: (): void => refresh(queryClient, key),
  });
}
