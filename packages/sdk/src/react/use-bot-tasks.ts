'use client';

import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { ApiError } from '../core/http/api-client';
import {
  createBotTask,
  createSessionPrompt,
  createSessionReminder,
  getBotTask,
  listBotTasks,
  requestBotSuggestions,
  updateBotTask,
  type BotSuggestionsRequestResponse,
  type BotTask,
  type BotTaskCounts,
  type BotTaskDetail,
  type BotTaskListResponse,
  type BotTaskUpdateInput,
  type BotTaskView,
  type CreateSessionPromptResult,
  type CreateSessionReminderInput,
} from '../core/rest/projects-client';
import { mintWireMessageId } from '../core/session/wire-message-id';
import { generateSessionId } from '../platform/session-id';
import { contract } from './query-contracts';
import { qk } from './query-keys';

/*
 * Bot tasks (flag `kortix_v2_ux`). Every hook takes `null` ids while the flag is
 * off: nothing loads. No hook here calls `/start`: opening a task reads the
 * server only, so a done task never wakes its box. The writes send
 * `showErrors: false`; the caller shows the refusal (an `ApiError`).
 */

type Id = string | null | undefined;
type ReadOptions = { enabled?: boolean };

const inventory = contract('inventory');
const on = (options: ReadOptions | undefined, ...ids: Id[]) => options?.enabled !== false && ids.every((id) => !!id);
const retryUnlessRefused = (count: number, error: unknown) =>
  !(error instanceof ApiError && (error.status === 403 || error.status === 404)) && count < 2;
const callerShowsError = () => {};

/** How often task reads re-read while a task works or needs the person. */
export const BOT_TASKS_LIVE_MS = 5_000;
/** How often task reads re-read otherwise. */
export const BOT_TASKS_IDLE_MS = 60_000;
/**
 * How long after a request for suggestions (`useRequestBotSuggestions`) the
 * suggested lists re-read every `BOT_TASKS_LIVE_MS`: the Bot needs a minute or
 * two to look at its connectors and record them.
 */
export const BOT_SUGGESTIONS_WAIT_MS = 120_000;

const isLive = (task: Pick<BotTask, 'status'>) => task.status === 'working' || task.status === 'needs_you';

/** Cache entries as they were before an optimistic write. */
type Snapshot = (readonly [readonly unknown[], unknown])[];

function restore(queryClient: QueryClient, snapshot: Snapshot | undefined) {
  for (const [key, data] of snapshot ?? []) queryClient.setQueryData(key, data);
}

/** A read that runs in the background: a write's pending state never waits for it. */
function refresh(queryClient: QueryClient, ...keys: (readonly unknown[])[]) {
  for (const queryKey of keys) void queryClient.invalidateQueries({ queryKey });
}

/** What a task write changes elsewhere: every task list (and so the sidebar counts) and the needs-you feed (`task_ready`). */
function refreshAfterTaskWrite(queryClient: QueryClient, projectId: string, ...more: (readonly unknown[])[]) {
  refresh(queryClient, qk.project.botTaskLists(projectId), qk.project.needsYou(projectId), ...more);
}

/** The view and Bot filter of a list key (`qk.project.botTasks`). */
function listKeyParts(key: readonly unknown[]): { view: string; bot: string } {
  return { view: String(key[key.length - 2]), bot: String(key[key.length - 1]) };
}

function taskLists(queryClient: QueryClient, projectId: string) {
  return queryClient.getQueriesData<BotTaskListResponse>({ queryKey: qk.project.botTaskLists(projectId) });
}

/** The status a task counts under in `BotTaskCounts`, or null. */
function countKey(status: BotTask['status']): keyof BotTaskCounts | null {
  if (status === 'needs_you') return 'needs_you';
  if (status === 'ready_for_review') return 'ready';
  if (status === 'working') return 'working';
  if (status === 'scheduled') return 'scheduled';
  if (status === 'suggested') return 'suggested';
  return null;
}

/** `suggested` is absent from an older server: it counts from 0. */
function moveCount(counts: BotTaskCounts, from: BotTask['status'] | null, to: BotTask['status'] | null): BotTaskCounts {
  const next = { ...counts };
  const a = from ? countKey(from) : null;
  const b = to ? countKey(to) : null;
  if (a === b) return next;
  if (a) next[a] = Math.max(0, (next[a] ?? 0) - 1);
  if (b) next[b] = (next[b] ?? 0) + 1;
  return next;
}

/**
 * Whether a task with this state belongs in a list of this view, as the server builds it (`listBotTasks`): the
 * `done` view holds only done tasks, `suggested` only suggestions, and `open` and `scheduled` the started ones.
 */
const belongsIn = (view: string, state: BotTask['state']) =>
  view === 'done' ? state === 'done' : view === 'suggested' ? state === 'suggested' : state === 'started';

/** The status a task counts under: only a started task or a suggestion is counted. */
const counted = (task: Pick<BotTask, 'state' | 'status'>) => (task.state === 'started' || task.state === 'suggested' ? task.status : null);

/**
 * Patch one task in every cached list and in its own entry. A task whose new
 * state no longer belongs in a list's view leaves it; the counts follow the
 * status. Returns what was there, for `restore`.
 */
function patchTask(queryClient: QueryClient, projectId: string, taskId: string, patch: (task: BotTask) => BotTask): Snapshot {
  const before: Snapshot = [];
  for (const [key, data] of taskLists(queryClient, projectId)) {
    const old = data?.tasks.find((task) => task.task_id === taskId);
    if (!data || !old) continue;
    before.push([key, data]);
    const next = patch(old);
    const keep = belongsIn(listKeyParts(key).view, next.state);
    const counts = moveCount(data.counts, old.status, counted(next));
    queryClient.setQueryData<BotTaskListResponse>(key, {
      tasks: keep ? data.tasks.map((task) => (task.task_id === taskId ? next : task)) : data.tasks.filter((task) => task.task_id !== taskId),
      counts,
    });
  }
  const detailKey = qk.project.botTask(projectId, taskId);
  const detail = queryClient.getQueryData<BotTaskDetail>(detailKey);
  if (detail) {
    before.push([detailKey, detail]);
    queryClient.setQueryData<BotTaskDetail>(detailKey, { ...detail, ...patch(detail) });
  }
  return before;
}

/**
 * Move a suggestion between the cached lists when the person starts it,
 * dismisses it or undoes the dismissal. It leaves every list of all Bots or
 * of its Bot and joins, first, the lists its new state belongs in: `open` for
 * a started one (as a working task), `suggested` for a returned one, none for
 * a dismissed one. Every such list moves its counts from `from`, also a list
 * that does not hold it (the sidebar reads the open list). Returns what was
 * there, for `restore`.
 */
function moveSuggestion(queryClient: QueryClient, projectId: string, from: BotTask['status'] | null, next: BotTask): Snapshot {
  const before: Snapshot = [];
  for (const [key, data] of taskLists(queryClient, projectId)) {
    const { view, bot } = listKeyParts(key);
    if (!data || (bot !== 'all' && bot !== next.bot_id)) continue;
    before.push([key, data]);
    const rest = data.tasks.filter((task) => task.task_id !== next.task_id);
    const joins = (view === 'open' && next.state === 'started') || (view === 'suggested' && next.state === 'suggested');
    queryClient.setQueryData<BotTaskListResponse>(key, {
      tasks: joins ? [next, ...rest] : rest,
      counts: moveCount(data.counts, from, counted(next)),
    });
  }
  const detailKey = qk.project.botTask(projectId, next.task_id);
  const detail = queryClient.getQueryData<BotTaskDetail>(detailKey);
  if (detail) {
    before.push([detailKey, detail]);
    queryClient.setQueryData<BotTaskDetail>(detailKey, { ...detail, ...next });
  }
  return before;
}

/** The task as a cached list holds it. */
function listedTask(queryClient: QueryClient, projectId: string, taskId: string): BotTask | undefined {
  return taskLists(queryClient, projectId)
    .flatMap(([, data]) => data?.tasks ?? [])
    .find((task) => task.task_id === taskId);
}

/** The task a list or the task's own entry holds, whichever the cache has. */
function cachedTask(queryClient: QueryClient, projectId: string, taskId: string): BotTask | undefined {
  return queryClient.getQueryData<BotTaskDetail>(qk.project.botTask(projectId, taskId)) ?? listedTask(queryClient, projectId, taskId);
}

/** The server's answer for a task into every list row and its own entry (the detail keeps its report). */
function writeTask(queryClient: QueryClient, projectId: string, task: BotTask) {
  patchTask(queryClient, projectId, task.task_id, () => task);
}

const listInterval = (query: { state: { data?: BotTaskListResponse } }) =>
  (query.state.data?.tasks ?? []).some(isLive) ? BOT_TASKS_LIVE_MS : BOT_TASKS_IDLE_MS;

/** Whether this page asked a Bot for suggestions (`bot`, or any Bot without one) less than `BOT_SUGGESTIONS_WAIT_MS` ago. */
function awaitsSuggestions(queryClient: QueryClient, projectId: string, bot: string | undefined): boolean {
  const requests = bot
    ? [queryClient.getQueryData<number | null>(qk.project.botSuggestionsRequest(projectId, bot))]
    : queryClient.getQueriesData<number | null>({ queryKey: qk.project.botSuggestionsRequests(projectId) }).map(([, at]) => at);
  const now = Date.now();
  return requests.some((at) => typeof at === 'number' && now - at < BOT_SUGGESTIONS_WAIT_MS);
}

/**
 * The caller's Bot tasks (`GET /workspaces/:id/bot-tasks`): `{ tasks, counts }`.
 * `view`: `open` (default), `scheduled` (adds the chat reminders as
 * `kind: 'reminder'` rows), `done` (last 30 days), `suggested` (the tasks a
 * Bot suggested: start one with `useUpdateBotTask` and `{ state: 'started' }`,
 * dismiss it with `{ state: 'archived' }`). `botId` keeps one Bot's.
 * Re-reads every 5 s while a task works or needs the person, every 60 s
 * otherwise, and not while the tab is in the background. The `suggested`
 * view also re-reads every 5 s for `BOT_SUGGESTIONS_WAIT_MS` after
 * `useRequestBotSuggestions`. `select` reads a part of the same cache entry
 * (`useBotTaskCounts`).
 */
export function useBotTasks<T = BotTaskListResponse>(
  projectId: Id,
  options: ReadOptions & { view?: BotTaskView; botId?: string | null; limit?: number; select?: (data: BotTaskListResponse) => T },
) {
  const view = options.view ?? 'open';
  const bot = options.botId || undefined;
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: qk.project.botTasks(projectId ?? '', view, bot),
    queryFn: () => listBotTasks(projectId as string, { ...(bot ? { bot } : {}), view, ...(options.limit ? { limit: options.limit } : {}) }),
    enabled: on(options, projectId),
    ...inventory,
    refetchInterval:
      view === 'suggested'
        ? (query: { state: { data?: BotTaskListResponse } }) => (awaitsSuggestions(queryClient, projectId ?? '', bot) ? BOT_TASKS_LIVE_MS : listInterval(query))
        : listInterval,
    refetchIntervalInBackground: false,
    retry: retryUnlessRefused,
    ...(options.select ? { select: options.select } : {}),
  });
}

/**
 * The caller's open task counts (`{ needs_you, ready, working, scheduled, suggested }`),
 * read from the open list of all Bots: the Tasks page and the sidebar share
 * one request. The sidebar Tasks count is `needs_you + ready`. `suggested`
 * is absent from an older server: read it as 0.
 */
export function useBotTaskCounts(projectId: Id, options?: ReadOptions) {
  return useBotTasks(projectId, { ...options, view: 'open', select: selectCounts });
}

const selectCounts = (data: BotTaskListResponse): BotTaskCounts => data.counts;

/** A list row as a task entry, until the task's own read answers. */
const asDetail = (task: BotTask): BotTaskDetail => ({ ...task, report: null, outputs: [], reminders: [], open_ask_ids: [] });

/**
 * One of the caller's tasks with its report, outputs, reminders and open
 * asks (`GET /workspaces/:id/bot-tasks/:taskId`). Never calls `/start`.
 * Re-reads every 5 s while it works or needs the person, every 60 s
 * otherwise. Opened from a list, it paints at once from the list row. The
 * error is an `ApiError`: 404 `bot_task_not_found` is not retried.
 */
export function useBotTask(projectId: Id, taskId: Id, options?: ReadOptions) {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: qk.project.botTask(projectId ?? '', taskId ?? ''),
    queryFn: () => getBotTask(projectId as string, taskId as string),
    enabled: on(options, projectId, taskId),
    ...inventory,
    refetchInterval: (query: { state: { data?: BotTaskDetail } }) =>
      query.state.data && isLive(query.state.data) ? BOT_TASKS_LIVE_MS : BOT_TASKS_IDLE_MS,
    refetchIntervalInBackground: false,
    retry: retryUnlessRefused,
    placeholderData: () => {
      const row = taskLists(queryClient, projectId ?? '')
        .flatMap(([, data]) => data?.tasks ?? [])
        .find((task) => task.task_id === taskId);
      return row ? asDetail(row) : undefined;
    },
  });
}

/**
 * Start a task's read on intent to open it (hover or focus on its row), so
 * the detail paints from cache. Skipped while the cache is fresh; never rejects.
 */
export function prefetchBotTask(queryClient: QueryClient, projectId: string, taskId: string): void {
  if (!projectId || !taskId) return;
  void queryClient.prefetchQuery({
    queryKey: qk.project.botTask(projectId, taskId),
    queryFn: () => getBotTask(projectId, taskId),
    staleTime: inventory.staleTime,
  });
}

/** `prefetchBotTask` bound to this client and project: `(taskId) => void`. A null project does nothing. */
export function usePrefetchBotTask(projectId: Id): (taskId: string) => void {
  const queryClient = useQueryClient();
  return (taskId) => {
    if (projectId) prefetchBotTask(queryClient, projectId, taskId);
  };
}

/** What the quick-add field sends. `task_id` is filled in by the hook on the first try. */
export interface BotTaskDraft {
  title: string;
  brief?: string;
  /** Leave unset: the hook writes a new id here, so a retry with the same object repeats the same create. */
  task_id?: string;
}

/**
 * Start a task with one Bot. Optimistic: the task joins every open list of
 * all Bots or this Bot at once, with status `working` and no steps ("Planning
 * the steps…"), and its own entry (`useBotTask`) is written too, so a detail
 * opened at once never reads before the task exists. A refusal takes both back
 * out; the caller shows it, with a Retry that passes the same variables. Then
 * the lists, the task and needs-you read again.
 */
export function useCreateBotTask(projectId: string, botId: string) {
  const queryClient = useQueryClient();
  return useMutation<BotTask, unknown, BotTaskDraft, { snapshot: Snapshot; seeded: string | null }>({
    mutationFn: (draft) =>
      createBotTask(projectId, botId, {
        task_id: draft.task_id ?? (draft.task_id = generateSessionId()),
        title: draft.title,
        ...(draft.brief ? { brief: draft.brief } : {}),
      }),
    onMutate: async (draft) => {
      draft.task_id ??= generateSessionId();
      await queryClient.cancelQueries({ queryKey: qk.project.botTaskLists(projectId) });
      const now = new Date().toISOString();
      const row: BotTask = {
        kind: 'task',
        task_id: draft.task_id,
        bot_id: botId,
        title: draft.title,
        brief: draft.brief ?? '',
        state: 'started',
        origin: 'person',
        status: 'working',
        session_id: null,
        run_id: null,
        current_step: null,
        steps: [],
        summary: null,
        next_at: null,
        created_at: now,
        updated_at: now,
        started_at: now,
        done_at: null,
        archived_at: null,
      };
      const snapshot: Snapshot = [];
      for (const [key, data] of taskLists(queryClient, projectId)) {
        const { view, bot } = listKeyParts(key);
        if (!data || view !== 'open' || (bot !== 'all' && bot !== botId)) continue;
        if (data.tasks.some((task) => task.task_id === row.task_id)) continue;
        snapshot.push([key, data]);
        queryClient.setQueryData<BotTaskListResponse>(key, { tasks: [row, ...data.tasks], counts: moveCount(data.counts, null, 'working') });
      }
      // The task's own entry, so a detail opened at once paints from it and never reads before the row exists (a 404).
      const detailKey = qk.project.botTask(projectId, row.task_id);
      const seeded = queryClient.getQueryData<BotTaskDetail>(detailKey) ? null : row.task_id;
      if (seeded) queryClient.setQueryData<BotTaskDetail>(detailKey, asDetail(row));
      return { snapshot, seeded };
    },
    onError: (_error, _draft, context) => {
      restore(queryClient, context?.snapshot);
      if (context?.seeded) queryClient.removeQueries({ queryKey: qk.project.botTask(projectId, context.seeded), exact: true });
    },
    onSuccess: (task) => {
      const detailKey = qk.project.botTask(projectId, task.task_id);
      queryClient.setQueryData<BotTaskDetail>(detailKey, (old) => ({ ...(old ?? asDetail(task)), ...task }));
      writeTask(queryClient, projectId, task);
      refreshAfterTaskWrite(queryClient, projectId, detailKey);
    },
  });
}

/**
 * Rename, mark as done, archive or re-open a task: `{ taskId, input }`.
 * Optimistic: every list and the task's entry show the change at once (a
 * closed task leaves the open lists, a re-opened one the done list, and the
 * counts follow); a refusal puts it all back. The Undo of "Marked as done" is
 * the same hook with `{ state: 'started' }`. Then the lists, needs-you and the
 * reminders read again (closing a task cancels its reminders).
 *
 * A suggestion: `{ state: 'started' }` starts it (it leaves the suggested
 * lists and joins the open lists at once, as `working`) and
 * `{ state: 'archived' }` dismisses it. A refused start puts it back among
 * the suggestions.
 * `{ state: 'suggested' }` is the Undo of a dismissal this page made: the
 * suggestion returns to the suggested lists at once, first, and a refusal
 * (409 `bot_suggestion_limit`) takes it out again.
 */
export function useUpdateBotTask(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation<BotTask, unknown, { taskId: string; input: BotTaskUpdateInput }, { snapshot: Snapshot }>({
    mutationFn: (args) => updateBotTask(projectId, args.taskId, args.input),
    onMutate: async (args) => {
      await Promise.all([
        queryClient.cancelQueries({ queryKey: qk.project.botTaskLists(projectId) }),
        queryClient.cancelQueries({ queryKey: qk.project.botTask(projectId, args.taskId) }),
      ]);
      const now = new Date().toISOString();
      const cached = cachedTask(queryClient, projectId, args.taskId);
      const listed = listedTask(queryClient, projectId, args.taskId);
      const dismissedKey = qk.project.botDismissedSuggestion(projectId, args.taskId);
      if (args.input.state === 'suggested') {
        // Undo of a dismissal: the suggestion comes back as the dismissal kept it. Nothing kept
        // (another page dismissed it) or a list that holds it already: the lists wait for the server.
        const kept = queryClient.getQueryData<BotTask>(dismissedKey);
        if (!kept || listed) return { snapshot: [] };
        const next: BotTask = { ...kept, ...(args.input.title ? { title: args.input.title } : {}), state: 'suggested', status: 'suggested', archived_at: null, updated_at: now };
        return { snapshot: moveSuggestion(queryClient, projectId, null, next) };
      }
      if (cached?.state === 'suggested' && (args.input.state === 'started' || args.input.state === 'archived')) {
        const renamed: BotTask = { ...cached, updated_at: now, ...(args.input.title ? { title: args.input.title } : {}) };
        const next: BotTask =
          args.input.state === 'started'
            ? { ...renamed, state: 'started', status: 'working', started_at: now, archived_at: null }
            : { ...renamed, state: 'archived', status: 'archived', archived_at: now };
        // Kept for the Undo of this dismissal.
        if (args.input.state === 'archived') queryClient.setQueryData<BotTask>(dismissedKey, listed ?? cached);
        return { snapshot: moveSuggestion(queryClient, projectId, 'suggested', next) };
      }
      const snapshot = patchTask(queryClient, projectId, args.taskId, (task) => {
        const next: BotTask = { ...task, updated_at: now, ...(args.input.title ? { title: args.input.title } : {}) };
        if (args.input.state === 'done') return { ...next, state: 'done', status: 'done', done_at: now };
        if (args.input.state === 'archived') return { ...next, state: 'archived', status: 'archived', archived_at: now };
        if (args.input.state === 'started' && (task.state === 'done' || task.state === 'archived')) {
          // The server derives the open status from the run; a finished run reads as ready for review.
          return { ...next, state: 'started', status: 'ready_for_review', done_at: null, archived_at: null };
        }
        return next;
      });
      return { snapshot };
    },
    onError: (_error, _args, context) => restore(queryClient, context?.snapshot),
    onSuccess: (task) => {
      writeTask(queryClient, projectId, task);
      // A suggestion that is back needs no kept copy.
      if (task.state === 'suggested') queryClient.removeQueries({ queryKey: qk.project.botDismissedSuggestion(projectId, task.task_id), exact: true });
      refreshAfterTaskWrite(queryClient, projectId, qk.project.reminders(projectId));
    },
  });
}

/**
 * When this page last asked a Bot for suggestions (ms since the epoch), or
 * null. For a "looking for tasks" state: the Bot answers within
 * `BOT_SUGGESTIONS_WAIT_MS`. Cache only: it never sends a request.
 */
export function useBotSuggestionsRequestedAt(projectId: Id, botId: Id) {
  const queryClient = useQueryClient();
  const key = qk.project.botSuggestionsRequest(projectId ?? '', botId ?? '');
  return useQuery({
    queryKey: key,
    queryFn: () => queryClient.getQueryData<number | null>(key) ?? null,
    enabled: false,
    initialData: null as number | null,
    staleTime: Infinity,
  });
}

/**
 * Ask a Bot what it can do now (`POST /workspaces/:id/bots/:botId/suggestions`).
 * The Bot looks at what is open in its connected apps (the answer's `apps`)
 * and records up to 3 suggestions; they arrive in
 * `useBotTasks({ view: 'suggested' })`, which re-reads every 5 s for
 * `BOT_SUGGESTIONS_WAIT_MS` from now. The request time is kept at once
 * (`useBotSuggestionsRequestedAt`). It is taken back by a refusal (409
 * `bot_suggestion_limit`: the chat already holds 10), which the caller shows,
 * and by `requested: false`: the Bot holds no connected app, so nothing is
 * coming. A repeat within a minute is the same request on the server.
 */
export function useRequestBotSuggestions(projectId: string, botId: string) {
  const queryClient = useQueryClient();
  const key = qk.project.botSuggestionsRequest(projectId, botId);
  return useMutation<BotSuggestionsRequestResponse, unknown, void, { previous: number | null }>({
    mutationFn: () => requestBotSuggestions(projectId, botId),
    onMutate: async () => {
      const previous = queryClient.getQueryData<number | null>(key) ?? null;
      queryClient.setQueryData<number | null>(key, Date.now());
      return { previous };
    },
    onError: (_error, _args, context) => {
      queryClient.setQueryData<number | null>(key, context?.previous ?? null);
    },
    onSuccess: (answer, _args, context): void => {
      // Nothing was queued: no wait to show.
      if (!answer.requested) {
        queryClient.setQueryData<number | null>(key, context?.previous ?? null);
        return;
      }
      // The lists read again now, so the suggested list picks up its 5 s interval.
      refresh(queryClient, qk.project.botTaskLists(projectId));
    },
  });
}

/** A reply this page sent to a task, until the task's transcript holds `message_id`. */
export interface BotTaskReplyBubble {
  /** The id the transcript holds it under once placed. Drop the bubble when the transcript has it. */
  message_id: string;
  text: string;
  sent_at: string;
  /** `sending` until the server holds the prompt, then `sent`. */
  state: 'sending' | 'sent';
}

/**
 * The replies this page sent to a task (`useBotTaskReply`), oldest first,
 * for the person's bubbles while the transcript catches up. Cache only: it
 * never sends a request.
 */
export function useBotTaskReplies(projectId: Id, taskId: Id) {
  const queryClient = useQueryClient();
  const key = qk.project.botTaskReplies(projectId ?? '', taskId ?? '');
  return useQuery({
    queryKey: key,
    queryFn: () => queryClient.getQueryData<BotTaskReplyBubble[]>(key) ?? [],
    enabled: false,
    initialData: [] as BotTaskReplyBubble[],
    staleTime: Infinity,
  });
}

/**
 * Reply to a task: `{ text }` goes to the task's session as a prompt
 * (`POST /sessions/:sid/prompts`); the server re-opens a done task and its
 * run. Optimistic: a bubble joins `useBotTaskReplies` and the task shows
 * `working` (and `started`) at once, unless it is archived (it stays archived); a refusal removes the bubble and puts
 * the task back. A task with no session yet rejects and sends nothing.
 */
export function useBotTaskReply(projectId: string, taskId: string) {
  const queryClient = useQueryClient();
  const repliesKey = qk.project.botTaskReplies(projectId, taskId);
  type Context = { snapshot: Snapshot; messageId: string };
  return useMutation<CreateSessionPromptResult, unknown, { text: string; messageId?: string }, Context>({
    mutationFn: (args) => {
      const sessionId = cachedTask(queryClient, projectId, taskId)?.session_id;
      if (!sessionId) return Promise.reject(new Error('This task has no session to reply to yet.'));
      const messageId = args.messageId ?? (args.messageId = mintWireMessageId());
      return createSessionPrompt(projectId, sessionId, {
        clientMessageId: messageId,
        messageId,
        // Minted with no transcript to place it against: the server places it at delivery.
        remintOnDelivery: true,
        parts: [{ type: 'text', text: args.text }],
        clientSentAtMs: Date.now(),
      });
    },
    onMutate: async (args) => {
      args.messageId ??= mintWireMessageId();
      await queryClient.cancelQueries({ queryKey: qk.project.botTask(projectId, taskId) });
      const bubble: BotTaskReplyBubble = { message_id: args.messageId, text: args.text, sent_at: new Date().toISOString(), state: 'sending' };
      queryClient.setQueryData<BotTaskReplyBubble[]>(repliesKey, (list) => [...(list ?? []), bubble]);
      // The server re-opens a done task only: an archived one stays archived and gets just the bubble.
      const snapshot = patchTask(queryClient, projectId, taskId, (task) =>
        task.state === 'archived' ? task : { ...task, state: 'started', status: 'working', done_at: null },
      );
      return { snapshot, messageId: args.messageId };
    },
    // Only this reply's bubble leaves: another reply sent meanwhile keeps its own.
    onError: (_error, _args, context) => {
      queryClient.setQueryData<BotTaskReplyBubble[]>(repliesKey, (list) => (list ?? []).filter((bubble) => bubble.message_id !== context?.messageId));
      restore(queryClient, context?.snapshot);
    },
    onSuccess: (result, _args, context) => {
      queryClient.setQueryData<BotTaskReplyBubble[]>(repliesKey, (list) =>
        (list ?? []).map((bubble) => (bubble.message_id === context?.messageId ? { ...bubble, state: 'sent', message_id: result.message_id || bubble.message_id } : bubble)),
      );
      refreshAfterTaskWrite(queryClient, projectId, qk.project.botTask(projectId, taskId));
    },
  });
}

/**
 * Create a reminder on one session ("Remind me", or the task session's own
 * schedule): `CreateSessionReminderInput` (`prompt` with `at`, `in`, `every`
 * or `cron`). Then the reminders and the task lists (the Scheduled view) read
 * again. The caller shows a refusal.
 */
export function useCreateSessionReminder(projectId: string, sessionId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateSessionReminderInput) => createSessionReminder(projectId, sessionId, input),
    onError: callerShowsError,
    onSuccess: (): void => refresh(queryClient, qk.project.reminders(projectId), qk.project.botTaskLists(projectId)),
  });
}
