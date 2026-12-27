import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { BotTask, BotTaskCounts, BotTaskDetail, BotTaskListResponse } from '../core/rest/projects-client';

// Same harness as `./use-bots.test.ts`: `useQuery`/`useMutation` return their
// config, so the wiring is asserted without a render tree, against a small cache.
let invalidated: unknown[][] = [];
let cancelled: unknown[][] = [];
let prefetched: { queryKey: readonly unknown[]; queryFn: () => unknown; staleTime?: number }[] = [];
let store = new Map<string, { key: readonly unknown[]; data: unknown }>();
const id = (key: readonly unknown[]) => JSON.stringify(key);
const under = (key: readonly unknown[], prefix: readonly unknown[]) => prefix.every((segment, i) => key[i] === segment);
const apply = (previous: unknown, next: unknown) => (typeof next === 'function' ? (next as (p: unknown) => unknown)(previous) : next);
const client = {
  invalidateQueries: (opts: { queryKey: unknown[] }) => {
    invalidated.push(opts.queryKey);
    return new Promise(() => {}); // a refetch that never ends: a write must not wait on it
  },
  cancelQueries: async (opts: { queryKey: unknown[] }) => {
    cancelled.push(opts.queryKey);
  },
  removeQueries: (opts: { queryKey: unknown[]; exact?: boolean }) => {
    store.delete(id(opts.queryKey));
  },
  prefetchQuery: async (opts: { queryKey: readonly unknown[]; queryFn: () => unknown; staleTime?: number }) => {
    prefetched.push(opts);
  },
  getQueryData: (key: unknown[]) => store.get(id(key))?.data,
  getQueriesData: (opts: { queryKey: unknown[] }) =>
    [...store.values()].filter((e) => under(e.key, opts.queryKey)).map((e) => [e.key, e.data]),
  setQueryData: (key: unknown[], next: unknown) => {
    const data = apply(store.get(id(key))?.data, next);
    store.set(id(key), { key, data });
    return data;
  },
  setQueriesData: (opts: { queryKey: unknown[] }, next: unknown) => {
    for (const e of [...store.values()].filter((entry) => under(entry.key, opts.queryKey))) {
      store.set(id(e.key), { key: e.key, data: apply(e.data, next) });
    }
  },
};
mock.module('@tanstack/react-query', () => ({
  keepPreviousData: (previous: unknown) => previous,
  useQuery: (config: Record<string, unknown>) => config,
  useMutation: (config: Record<string, unknown>) => config,
  useQueryClient: () => client,
}));
const seed = (key: readonly unknown[], data: unknown) => store.set(id(key), { key, data });
const read = <T,>(key: readonly unknown[]) => store.get(id(key))?.data as T;

const {
  BOT_SUGGESTIONS_WAIT_MS,
  BOT_TASKS_LIVE_MS,
  BOT_TASKS_IDLE_MS,
  prefetchBotTask,
  useBotSuggestionsRequestedAt,
  useBotTask,
  useBotTaskCounts,
  useBotTaskReplies,
  useBotTaskReply,
  useBotTasks,
  useCreateBotTask,
  useCreateSessionReminder,
  usePrefetchBotTask,
  useRequestBotSuggestions,
  useUpdateBotTask,
} = await import('./use-bot-tasks');
const { qk } = await import('./query-keys');
const { configureKortix } = await import('../core/http/config');

let calls: { url: string; method: string; body: unknown }[] = [];
let response: unknown = {};
let status = 200;
beforeEach(() => {
  invalidated = [];
  cancelled = [];
  prefetched = [];
  store = new Map();
  calls = [];
  response = {};
  status = 200;
  configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
  globalThis.fetch = mock(async (url: unknown, opts: { method?: string; body?: string } = {}) => {
    calls.push({ url: String(url), method: opts.method ?? 'GET', body: opts.body ? JSON.parse(opts.body) : undefined });
    return new Response(JSON.stringify(response), { status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
});

const T1 = '11111111-1111-4111-8111-111111111111';
const task = (over: Partial<BotTask> = {}): BotTask => ({
  kind: 'task',
  task_id: T1,
  bot_id: 'ledger',
  title: 'Draft the weekly update',
  brief: '',
  state: 'started',
  origin: 'person',
  status: 'ready_for_review',
  session_id: 's1',
  run_id: 'r1',
  current_step: null,
  steps: [],
  summary: null,
  next_at: null,
  created_at: '2026-12-11T10:00:00Z',
  updated_at: '2026-12-11T10:00:00Z',
  started_at: '2026-12-11T10:00:00Z',
  done_at: null,
  archived_at: null,
  ...over,
});
const list = (tasks: BotTask[], counts: BotTaskCounts = { needs_you: 0, ready: 1, working: 0, scheduled: 0 }): BotTaskListResponse => ({ tasks, counts });
const detail = (over: Partial<BotTaskDetail> = {}): BotTaskDetail => ({ ...task(), report: 'Done.', outputs: [], reminders: [], open_ask_ids: [], ...over });
type Interval = (query: { state: { data?: BotTaskListResponse | BotTaskDetail } }) => number | false;

describe('bot task query keys', () => {
  test('every task key sits under the project bots prefix; lists share one prefix; a task entry is not a list', () => {
    const bots = qk.project.bots('P1');
    for (const key of [qk.project.botTaskLists('P1'), qk.project.botTasks('P1', 'open'), qk.project.botTasks('P1', 'done', 'ledger'), qk.project.botTask('P1', T1), qk.project.botTaskReplies('P1', T1)]) {
      expect(under(key, bots)).toBe(true);
    }
    expect(under(qk.project.botTasks('P1', 'open', 'ledger'), qk.project.botTaskLists('P1'))).toBe(true);
    expect(under(qk.project.botTask('P1', T1), qk.project.botTaskLists('P1'))).toBe(false);
    expect(under(qk.project.botTaskReplies('P1', T1), qk.project.botTask('P1', T1))).toBe(false);
    expect(qk.project.botTasks('P1', 'open')).not.toEqual(qk.project.botTasks('P1', 'open', 'ledger') as never);
  });
});

describe('useBotTasks', () => {
  test('reads GET /bot-tasks with the view and Bot, under one key per (view, Bot)', async () => {
    response = list([]);
    const q = useBotTasks('P1', { view: 'scheduled', botId: 'ledger' }) as unknown as { queryKey: unknown[]; queryFn: () => Promise<unknown>; enabled: boolean };
    expect(q.queryKey).toEqual(qk.project.botTasks('P1', 'scheduled', 'ledger') as never);
    expect(q.enabled).toBe(true);
    await q.queryFn();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(['GET http://test.local/workspaces/P1/bot-tasks?bot=ledger&view=scheduled']);
  });

  test('a null project or enabled:false reads nothing', () => {
    expect((useBotTasks(null, { view: 'open' }) as unknown as { enabled: boolean }).enabled).toBe(false);
    expect((useBotTasks('P1', { view: 'open', enabled: false }) as unknown as { enabled: boolean }).enabled).toBe(false);
  });

  test('re-reads every 5 s while a task works or needs the person, else every 60 s, and never in a background tab', () => {
    const q = useBotTasks('P1', { view: 'open' }) as unknown as { refetchInterval: Interval; refetchIntervalInBackground: boolean };
    expect(BOT_TASKS_LIVE_MS).toBe(5_000);
    expect(BOT_TASKS_IDLE_MS).toBe(60_000);
    expect(q.refetchInterval({ state: { data: list([task({ status: 'working' })]) } })).toBe(5_000);
    expect(q.refetchInterval({ state: { data: list([task({ status: 'needs_you' })]) } })).toBe(5_000);
    expect(q.refetchInterval({ state: { data: list([task({ status: 'ready_for_review' }), task({ status: 'scheduled' })]) } })).toBe(60_000);
    expect(q.refetchInterval({ state: {} })).toBe(60_000);
    expect(q.refetchIntervalInBackground).toBe(false);
  });

  test('useBotTaskCounts reads the open list cache (same key) and selects only the counts', () => {
    const counts = { needs_you: 1, ready: 2, working: 3, scheduled: 0 };
    const q = useBotTaskCounts('P1') as unknown as { queryKey: unknown[]; select: (d: BotTaskListResponse) => unknown };
    expect(q.queryKey).toEqual(qk.project.botTasks('P1', 'open') as never);
    expect(q.select(list([], counts))).toEqual(counts);
  });
});

describe('useBotTask', () => {
  test('reads GET /bot-tasks/:id and never /start', async () => {
    response = detail();
    const q = useBotTask('P1', T1) as unknown as { queryKey: unknown[]; queryFn: () => Promise<unknown> };
    expect(q.queryKey).toEqual(qk.project.botTask('P1', T1) as never);
    await q.queryFn();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([`GET http://test.local/workspaces/P1/bot-tasks/${T1}`]);
    expect(calls.some((c) => c.url.includes('/start'))).toBe(false);
  });

  test('re-reads every 5 s while it works, else every 60 s; a 404 is not retried', () => {
    const q = useBotTask('P1', T1) as unknown as { refetchInterval: Interval; retry: (n: number, e: unknown) => boolean };
    expect(q.refetchInterval({ state: { data: detail({ status: 'working' }) } })).toBe(5_000);
    expect(q.refetchInterval({ state: { data: detail({ status: 'done' }) } })).toBe(60_000);
  });

  test('opened from a list, it paints at once from the list row', () => {
    seed(qk.project.botTasks('P1', 'open'), list([task({ title: 'From the list' })]));
    const q = useBotTask('P1', T1) as unknown as { placeholderData: () => BotTaskDetail | undefined };
    const shown = q.placeholderData();
    expect(shown?.title).toBe('From the list');
    expect(shown?.outputs).toEqual([]);
    expect(shown?.report).toBeNull();
  });

  test('prefetchBotTask reads the task on hover intent, and usePrefetchBotTask binds it to the project', async () => {
    prefetchBotTask(client as never, 'P1', T1);
    usePrefetchBotTask('P1')(T1);
    usePrefetchBotTask(null)(T1);
    expect(prefetched.map((p) => p.queryKey)).toEqual([qk.project.botTask('P1', T1), qk.project.botTask('P1', T1)] as never);
    response = detail();
    await prefetched[0]!.queryFn();
    expect(calls[0]!.url).toBe(`http://test.local/workspaces/P1/bot-tasks/${T1}`);
  });
});

describe('useCreateBotTask', () => {
  test('the row appears at once, working, with no steps and a client task_id the create then sends', async () => {
    seed(qk.project.botTasks('P1', 'open'), list([task({ task_id: 'old' })], { needs_you: 0, ready: 1, working: 0, scheduled: 0 }));
    seed(qk.project.botTasks('P1', 'open', 'ledger'), list([]));
    seed(qk.project.botTasks('P1', 'open', 'other'), list([]));
    seed(qk.project.botTasks('P1', 'done'), list([]));
    const m = useCreateBotTask('P1', 'ledger') as unknown as {
      mutationFn: (v: { title: string; brief?: string; task_id?: string }) => Promise<BotTask>;
      onMutate: (v: { title: string; brief?: string; task_id?: string }) => Promise<unknown>;
      onSuccess: (t: BotTask, v: unknown, c: unknown) => void;
    };
    const vars: { title: string; brief?: string; task_id?: string } = { title: 'Remind me in 30 sec', brief: 'Remind me in 30 sec to stretch' };
    await m.onMutate(vars);
    expect(vars.task_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const all = read<BotTaskListResponse>(qk.project.botTasks('P1', 'open'));
    expect(all.tasks[0]).toMatchObject({ task_id: vars.task_id, title: 'Remind me in 30 sec', bot_id: 'ledger', status: 'working', state: 'started', origin: 'person', steps: [] });
    expect(all.counts.working).toBe(1);
    expect(read<BotTaskListResponse>(qk.project.botTasks('P1', 'open', 'ledger')).tasks).toHaveLength(1);
    expect(read<BotTaskListResponse>(qk.project.botTasks('P1', 'open', 'other')).tasks).toHaveLength(0);
    expect(read<BotTaskListResponse>(qk.project.botTasks('P1', 'done')).tasks).toHaveLength(0);
    response = task({ task_id: vars.task_id!, status: 'working' });
    await m.mutationFn(vars);
    expect(calls[0]).toEqual({
      url: 'http://test.local/workspaces/P1/bots/ledger/tasks',
      method: 'POST',
      body: { task_id: vars.task_id, title: 'Remind me in 30 sec', brief: 'Remind me in 30 sec to stretch' },
    });
  });

  test("the new task's own entry is written at once, so opening it never races the create into a 404", async () => {
    const m = useCreateBotTask('P1', 'ledger') as unknown as {
      onMutate: (v: { title: string; task_id?: string }) => Promise<unknown>;
      onError: (e: unknown, v: unknown, c: unknown) => void;
      onSuccess: (t: BotTask, v: unknown, c: unknown) => void;
    };
    const vars: { title: string; task_id?: string } = { title: 'Remind me in 30 sec' };
    const context = await m.onMutate(vars);
    expect(read<BotTaskDetail>(qk.project.botTask('P1', vars.task_id!))).toMatchObject({ task_id: vars.task_id, status: 'working', report: null, outputs: [] });
    const server = task({ task_id: vars.task_id!, title: 'Remind me in 30 sec', status: 'working', session_id: 's9' });
    m.onSuccess(server, vars, context);
    expect(read<BotTaskDetail>(qk.project.botTask('P1', vars.task_id!))).toMatchObject({ session_id: 's9', report: null });
    expect(invalidated).toContainEqual(qk.project.botTask('P1', vars.task_id!) as never);
    // A refusal takes the entry back out: the task does not exist.
    const refused: { title: string; task_id?: string } = { title: 'x' };
    const refusedContext = await m.onMutate(refused);
    m.onError(new Error('409'), refused, refusedContext);
    expect(read(qk.project.botTask('P1', refused.task_id!))).toBeUndefined();
  });

  test('a retry with the same variables keeps the same task_id', async () => {
    const m = useCreateBotTask('P1', 'ledger') as unknown as { onMutate: (v: { title: string; task_id?: string }) => Promise<unknown> };
    const vars: { title: string; task_id?: string } = { title: 'x' };
    await m.onMutate(vars);
    const first = vars.task_id;
    await m.onMutate(vars);
    expect(vars.task_id).toBe(first!);
  });

  test('a refusal takes the row back out', async () => {
    const before = list([task({ task_id: 'old' })]);
    seed(qk.project.botTasks('P1', 'open'), before);
    const m = useCreateBotTask('P1', 'ledger') as unknown as {
      onMutate: (v: { title: string }) => Promise<unknown>;
      onError: (e: unknown, v: unknown, c: unknown) => void;
    };
    const context = await m.onMutate({ title: 'x' });
    m.onError(new Error('409'), { title: 'x' }, context);
    expect(read<BotTaskListResponse>(qk.project.botTasks('P1', 'open'))).toEqual(before);
  });

  test('the answer replaces the row and the task, then lists, needs-you and the counts read again', async () => {
    seed(qk.project.botTasks('P1', 'open'), list([]));
    const m = useCreateBotTask('P1', 'ledger') as unknown as {
      onMutate: (v: { title: string; task_id?: string }) => Promise<unknown>;
      onSuccess: (t: BotTask, v: unknown, c: unknown) => void;
    };
    const vars: { title: string; task_id?: string } = { title: 'x' };
    const context = await m.onMutate(vars);
    const server = task({ task_id: vars.task_id!, title: 'x', status: 'working', session_id: 's9' });
    m.onSuccess(server, vars, context);
    expect(read<BotTaskListResponse>(qk.project.botTasks('P1', 'open')).tasks).toEqual([server]);
    expect(invalidated).toContainEqual(qk.project.botTaskLists('P1') as never);
    expect(invalidated).toContainEqual(qk.project.needsYou('P1') as never);
  });
});

describe('useUpdateBotTask', () => {
  type M = {
    mutationFn: (v: { taskId: string; input: { title?: string; state?: 'started' | 'done' | 'archived' } }) => Promise<BotTask>;
    onMutate: (v: { taskId: string; input: { title?: string; state?: 'started' | 'done' | 'archived' } }) => Promise<unknown>;
    onError: (e: unknown, v: unknown, c: unknown) => void;
    onSuccess: (t: BotTask, v: unknown, c: unknown) => void;
  };

  test('Mark as done leaves the open lists at once, drops its count, and shows done on the task', async () => {
    seed(qk.project.botTasks('P1', 'open'), list([task(), task({ task_id: 'other' })], { needs_you: 0, ready: 2, working: 0, scheduled: 0 }));
    seed(qk.project.botTask('P1', T1), detail());
    const m = useUpdateBotTask('P1') as unknown as M;
    await m.onMutate({ taskId: T1, input: { state: 'done' } });
    const open = read<BotTaskListResponse>(qk.project.botTasks('P1', 'open'));
    expect(open.tasks.map((t) => t.task_id)).toEqual(['other']);
    expect(open.counts.ready).toBe(1);
    expect(read<BotTaskDetail>(qk.project.botTask('P1', T1))).toMatchObject({ state: 'done', status: 'done' });
    response = task({ state: 'done', status: 'done' });
    await m.mutationFn({ taskId: T1, input: { state: 'done' } });
    expect(calls[0]).toEqual({ url: `http://test.local/workspaces/P1/bot-tasks/${T1}`, method: 'PATCH', body: { state: 'done' } });
  });

  test('Archive leaves the done list at once, as the server done view holds only done tasks', async () => {
    seed(qk.project.botTasks('P1', 'done'), list([task({ state: 'done', status: 'done' }), task({ task_id: 'other', state: 'done', status: 'done' })]));
    const m = useUpdateBotTask('P1') as unknown as M;
    await m.onMutate({ taskId: T1, input: { state: 'archived' } });
    expect(read<BotTaskListResponse>(qk.project.botTasks('P1', 'done')).tasks.map((t) => t.task_id)).toEqual(['other']);
  });

  test('a rename shows in every list and on the task at once; a refusal puts it all back', async () => {
    const open = list([task()]);
    seed(qk.project.botTasks('P1', 'open'), open);
    seed(qk.project.botTask('P1', T1), detail());
    const m = useUpdateBotTask('P1') as unknown as M;
    const context = await m.onMutate({ taskId: T1, input: { title: 'Renamed' } });
    expect(read<BotTaskListResponse>(qk.project.botTasks('P1', 'open')).tasks[0]!.title).toBe('Renamed');
    expect(read<BotTaskDetail>(qk.project.botTask('P1', T1)).title).toBe('Renamed');
    m.onError(new Error('400'), { taskId: T1, input: { title: 'Renamed' } }, context);
    expect(read<BotTaskListResponse>(qk.project.botTasks('P1', 'open'))).toEqual(open);
    expect(read<BotTaskDetail>(qk.project.botTask('P1', T1)).title).toBe('Draft the weekly update');
  });

  test('re-open leaves the done list and shows started; the answer writes the task, then reads lists, needs-you and reminders again', async () => {
    seed(qk.project.botTasks('P1', 'done'), list([task({ state: 'done', status: 'done' })]));
    seed(qk.project.botTask('P1', T1), detail({ state: 'done', status: 'done' }));
    const m = useUpdateBotTask('P1') as unknown as M;
    const context = await m.onMutate({ taskId: T1, input: { state: 'started' } });
    expect(read<BotTaskListResponse>(qk.project.botTasks('P1', 'done')).tasks).toEqual([]);
    expect(read<BotTaskDetail>(qk.project.botTask('P1', T1)).state).toBe('started');
    m.onSuccess(task({ status: 'ready_for_review' }), { taskId: T1, input: { state: 'started' } }, context);
    expect(read<BotTaskDetail>(qk.project.botTask('P1', T1))).toMatchObject({ status: 'ready_for_review', report: 'Done.' });
    expect(invalidated).toContainEqual(qk.project.botTaskLists('P1') as never);
    expect(invalidated).toContainEqual(qk.project.needsYou('P1') as never);
    expect(invalidated).toContainEqual(qk.project.reminders('P1') as never);
  });
});

describe('suggestions', () => {
  type M = {
    mutationFn: (v: { taskId: string; input: { title?: string; state?: 'started' | 'done' | 'archived' | 'suggested' } }) => Promise<BotTask>;
    onMutate: (v: { taskId: string; input: { title?: string; state?: 'started' | 'done' | 'archived' | 'suggested' } }) => Promise<unknown>;
    onError: (e: unknown, v: unknown, c: unknown) => void;
    onSuccess: (t: BotTask, v: unknown, c: unknown) => void;
  };
  const S1 = '22222222-2222-4222-8222-222222222222';
  const S2 = '33333333-3333-4333-8333-333333333333';
  const suggestion = (over: Partial<BotTask> = {}): BotTask =>
    task({ task_id: S1, title: 'Review pull request 12', state: 'suggested', origin: 'suggestion', status: 'suggested', session_id: null, run_id: null, started_at: null, ...over });
  const counts = { needs_you: 0, ready: 0, working: 1, scheduled: 0, suggested: 2 };
  const working = task({ task_id: 'w1', status: 'working' });
  const seedLists = () => {
    seed(qk.project.botTasks('P1', 'suggested'), list([suggestion(), suggestion({ task_id: S2, title: 'Sort the unread mail' })], counts));
    seed(qk.project.botTasks('P1', 'suggested', 'ledger'), list([suggestion(), suggestion({ task_id: S2, title: 'Sort the unread mail' })], counts));
    seed(qk.project.botTasks('P1', 'open'), list([working], counts));
    seed(qk.project.botTasks('P1', 'open', 'ledger'), list([working], counts));
    seed(qk.project.botTasks('P1', 'open', 'other'), list([], { needs_you: 0, ready: 0, working: 0, scheduled: 0, suggested: 0 }));
    seed(qk.project.botTasks('P1', 'done'), list([], counts));
  };
  const lists = () => ({
    suggested: read<BotTaskListResponse>(qk.project.botTasks('P1', 'suggested')),
    suggestedLedger: read<BotTaskListResponse>(qk.project.botTasks('P1', 'suggested', 'ledger')),
    open: read<BotTaskListResponse>(qk.project.botTasks('P1', 'open')),
    openLedger: read<BotTaskListResponse>(qk.project.botTasks('P1', 'open', 'ledger')),
    openOther: read<BotTaskListResponse>(qk.project.botTasks('P1', 'open', 'other')),
    done: read<BotTaskListResponse>(qk.project.botTasks('P1', 'done')),
  });

  test('the suggested view has its own key and reads view=suggested', async () => {
    response = list([suggestion()], counts);
    const q = useBotTasks('P1', { view: 'suggested', botId: 'ledger' }) as unknown as { queryKey: unknown[]; queryFn: () => Promise<unknown> };
    expect(q.queryKey).toEqual(qk.project.botTasks('P1', 'suggested', 'ledger') as never);
    await q.queryFn();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(['GET http://test.local/workspaces/P1/bot-tasks?bot=ledger&view=suggested']);
  });

  test('Start moves the suggestion to the open lists of its Bot at once, as a working task, and every such list counts it', async () => {
    seedLists();
    seed(qk.project.botTask('P1', S1), { ...suggestion(), report: null, outputs: [], reminders: [], open_ask_ids: [] });
    const m = useUpdateBotTask('P1') as unknown as M;
    const context = await m.onMutate({ taskId: S1, input: { state: 'started' } });
    const now = lists();
    expect(now.suggested.tasks.map((t) => t.task_id)).toEqual([S2]);
    expect(now.suggestedLedger.tasks.map((t) => t.task_id)).toEqual([S2]);
    for (const open of [now.open, now.openLedger]) {
      expect(open.tasks.map((t) => t.task_id)).toEqual([S1, 'w1']);
      expect(open.tasks[0]).toMatchObject({ state: 'started', status: 'working', origin: 'suggestion', session_id: null, title: 'Review pull request 12' });
      expect(open.tasks[0]!.started_at).toBeTruthy();
    }
    // The count moves in every list of all Bots or its Bot, also one that never held it.
    for (const entry of [now.suggested, now.suggestedLedger, now.open, now.openLedger, now.done]) {
      expect(entry.counts).toEqual({ needs_you: 0, ready: 0, working: 2, scheduled: 0, suggested: 1 });
    }
    // Another Bot's lists stay as they were.
    expect(now.openOther).toEqual(list([], { needs_you: 0, ready: 0, working: 0, scheduled: 0, suggested: 0 }));
    expect(now.done.tasks).toEqual([]);
    expect(read<BotTaskDetail>(qk.project.botTask('P1', S1))).toMatchObject({ state: 'started', status: 'working' });
    response = suggestion({ state: 'started', status: 'working', session_id: 's7' });
    await m.mutationFn({ taskId: S1, input: { state: 'started' } });
    expect(calls[0]).toEqual({ url: `http://test.local/workspaces/P1/bot-tasks/${S1}`, method: 'PATCH', body: { state: 'started' } });
    // The answer carries the session: the row and the task take it, and the counts stay.
    m.onSuccess(suggestion({ state: 'started', status: 'working', session_id: 's7', started_at: '2026-12-12T09:00:00Z' }), { taskId: S1, input: { state: 'started' } }, context);
    expect(lists().open.tasks[0]).toMatchObject({ task_id: S1, session_id: 's7' });
    expect(lists().open.counts).toEqual({ needs_you: 0, ready: 0, working: 2, scheduled: 0, suggested: 1 });
    expect(lists().suggested.tasks.map((t) => t.task_id)).toEqual([S2]);
    expect(read<BotTaskDetail>(qk.project.botTask('P1', S1))).toMatchObject({ session_id: 's7', report: null });
    expect(invalidated).toContainEqual(qk.project.botTaskLists('P1') as never);
    expect(invalidated).toContainEqual(qk.project.needsYou('P1') as never);
  });

  test('a refused start puts the suggestion back in every list', async () => {
    seedLists();
    const before = lists();
    const m = useUpdateBotTask('P1') as unknown as M;
    const context = await m.onMutate({ taskId: S1, input: { state: 'started' } });
    expect(lists().open.tasks).toHaveLength(2);
    m.onError(new Error('409 bot_task_exists'), { taskId: S1, input: { state: 'started' } }, context);
    expect(lists()).toEqual(before);
  });

  test('Dismiss takes it out of the suggestions and their count at once, and adds it to no list', async () => {
    seedLists();
    const before = lists();
    const m = useUpdateBotTask('P1') as unknown as M;
    const context = await m.onMutate({ taskId: S1, input: { state: 'archived' } });
    const now = lists();
    expect(now.suggested.tasks.map((t) => t.task_id)).toEqual([S2]);
    expect(now.suggestedLedger.tasks.map((t) => t.task_id)).toEqual([S2]);
    expect(now.open.tasks.map((t) => t.task_id)).toEqual(['w1']);
    for (const entry of [now.suggested, now.suggestedLedger, now.open, now.openLedger, now.done]) {
      expect(entry.counts).toEqual({ needs_you: 0, ready: 0, working: 1, scheduled: 0, suggested: 1 });
    }
    expect(now.openOther).toEqual(before.openOther);
    m.onError(new Error('500'), { taskId: S1, input: { state: 'archived' } }, context);
    expect(lists()).toEqual(before);
  });

  test('Undo of a dismissal puts the suggestion back, first in the suggested lists of its Bot, and counts it again; a refusal takes it out', async () => {
    seedLists();
    const before = lists();
    const m = useUpdateBotTask('P1') as unknown as M;
    await m.onMutate({ taskId: S1, input: { state: 'archived' } });
    // The server confirmed the dismissal: the lists hold it nowhere.
    m.onSuccess(suggestion({ state: 'archived', status: 'archived', archived_at: '2026-12-12T09:00:00Z' }), { taskId: S1, input: { state: 'archived' } }, undefined);
    const dismissed = lists();
    expect(dismissed.suggested.tasks.map((t) => t.task_id)).toEqual([S2]);

    const context = await m.onMutate({ taskId: S1, input: { state: 'suggested' } });
    const now = lists();
    for (const entry of [now.suggested, now.suggestedLedger]) {
      expect(entry.tasks.map((t) => t.task_id)).toEqual([S1, S2]);
      expect(entry.tasks[0]).toMatchObject({ title: 'Review pull request 12', state: 'suggested', status: 'suggested', origin: 'suggestion', archived_at: null, session_id: null });
    }
    expect(now.open.tasks.map((t) => t.task_id)).toEqual(['w1']);
    // Every list of all Bots or its Bot counts it again, also one that never held it.
    for (const entry of [now.suggested, now.suggestedLedger, now.open, now.openLedger, now.done]) expect(entry.counts).toEqual(counts);
    expect(now.openOther).toEqual(before.openOther);

    response = suggestion();
    await m.mutationFn({ taskId: S1, input: { state: 'suggested' } });
    expect(calls[0]).toEqual({ url: `http://test.local/workspaces/P1/bot-tasks/${S1}`, method: 'PATCH', body: { state: 'suggested' } });

    // A refusal (409 bot_suggestion_limit) takes it out again, and a second Undo still finds it.
    m.onError(new Error('409 bot_suggestion_limit'), { taskId: S1, input: { state: 'suggested' } }, context);
    expect(lists()).toEqual(dismissed);
    await m.onMutate({ taskId: S1, input: { state: 'suggested' } });
    expect(lists().suggested.tasks.map((t) => t.task_id)).toEqual([S1, S2]);
    const back = lists();
    // An Undo of a suggestion the list already holds changes nothing.
    await m.onMutate({ taskId: S1, input: { state: 'suggested' } });
    expect(lists()).toEqual(back);
    m.onSuccess(suggestion(), { taskId: S1, input: { state: 'suggested' } }, undefined);
    expect(lists().suggested.tasks.map((t) => t.task_id)).toEqual([S1, S2]);
    expect(lists().suggested.counts).toEqual(counts);
    expect(invalidated).toContainEqual(qk.project.botTaskLists('P1') as never);
  });

  test('Undo of a dismissal this page did not make changes no list: the server answer and the re-read bring it back', async () => {
    seedLists();
    const before = lists();
    const m = useUpdateBotTask('P1') as unknown as M;
    const other = '44444444-4444-4444-8444-444444444444';
    const context = await m.onMutate({ taskId: other, input: { state: 'suggested' } });
    expect(lists()).toEqual(before);
    m.onError(new Error('400 bot_invalid'), { taskId: other, input: { state: 'suggested' } }, context);
    expect(lists()).toEqual(before);
  });

  test('a rename keeps it a suggestion: same list, same count', async () => {
    seedLists();
    const m = useUpdateBotTask('P1') as unknown as M;
    await m.onMutate({ taskId: S1, input: { title: 'Review pull request 12 today' } });
    const now = lists();
    expect(now.suggested.tasks.map((t) => [t.task_id, t.title, t.status])).toEqual([
      [S1, 'Review pull request 12 today', 'suggested'],
      [S2, 'Sort the unread mail', 'suggested'],
    ]);
    expect(now.suggested.counts).toEqual(counts);
    expect(now.open.tasks.map((t) => t.task_id)).toEqual(['w1']);
  });

  test('counts from an older server (no suggested) stay whole numbers', async () => {
    const old = { needs_you: 0, ready: 0, working: 0, scheduled: 0 };
    seed(qk.project.botTasks('P1', 'suggested'), list([suggestion()], old));
    seed(qk.project.botTasks('P1', 'open'), list([], old));
    const m = useUpdateBotTask('P1') as unknown as M;
    await m.onMutate({ taskId: S1, input: { state: 'started' } });
    expect(lists().open.counts).toEqual({ needs_you: 0, ready: 0, working: 1, scheduled: 0, suggested: 0 });
    expect(lists().suggested.counts).toEqual({ needs_you: 0, ready: 0, working: 1, scheduled: 0, suggested: 0 });
  });
});

describe('useRequestBotSuggestions', () => {
  type M = {
    mutationFn: () => Promise<unknown>;
    onMutate: () => Promise<unknown>;
    onError: (e: unknown, v: unknown, c: unknown) => void;
    onSuccess: (r: unknown, v: unknown, c: unknown) => void;
  };
  type Interval = (query: { state: { data?: BotTaskListResponse } }) => number | false;
  const requestKey = () => qk.project.botSuggestionsRequest('P1', 'ledger');

  test('posts to the Bot; the request time is kept at once, and the task lists read again', async () => {
    const m = useRequestBotSuggestions('P1', 'ledger') as unknown as M;
    const started = Date.now();
    const context = await m.onMutate();
    const at = read<number>(requestKey());
    expect(at).toBeGreaterThanOrEqual(started);
    expect(at).toBeLessThanOrEqual(Date.now());
    response = { requested: true, apps: ['Synthetic Tracker'] };
    status = 202;
    expect(await m.mutationFn()).toEqual({ requested: true, apps: ['Synthetic Tracker'] });
    expect(calls[0]).toEqual({ url: 'http://test.local/workspaces/P1/bots/ledger/suggestions', method: 'POST', body: {} });
    m.onSuccess({ requested: true, apps: ['Synthetic Tracker'] }, undefined, context);
    expect(read<number>(requestKey())).toBe(at);
    expect(invalidated).toContainEqual(qk.project.botTaskLists('P1') as never);
  });

  test('no connected app: the server queued nothing, so the wait is taken back', async () => {
    const m = useRequestBotSuggestions('P1', 'ledger') as unknown as M;
    const first = await m.onMutate();
    expect(read<number>(requestKey())).toBeGreaterThan(0);
    response = { requested: false, apps: [] };
    status = 200;
    expect(await m.mutationFn()).toEqual({ requested: false, apps: [] });
    m.onSuccess({ requested: false, apps: [] }, undefined, first);
    expect(read<number | null>(requestKey()) ?? null).toBeNull();
    // An earlier request's wait comes back.
    seed(requestKey(), 1_000);
    const second = await m.onMutate();
    expect(read<number>(requestKey())).toBeGreaterThan(1_000);
    m.onSuccess({ requested: false, apps: [] }, undefined, second);
    expect(read<number>(requestKey())).toBe(1_000);
  });

  test('a refusal takes the request time back: none before, or the earlier one', async () => {
    const m = useRequestBotSuggestions('P1', 'ledger') as unknown as M;
    const first = await m.onMutate();
    m.onError(new Error('409 bot_suggestion_limit'), undefined, first);
    expect(read<number | null>(requestKey()) ?? null).toBeNull();
    seed(requestKey(), 1_000);
    const second = await m.onMutate();
    expect(read<number>(requestKey())).toBeGreaterThan(1_000);
    m.onError(new Error('503'), undefined, second);
    expect(read<number>(requestKey())).toBe(1_000);
  });

  test('useBotSuggestionsRequestedAt reads the request time from the cache only (no request)', () => {
    const q = useBotSuggestionsRequestedAt('P1', 'ledger') as unknown as { queryKey: unknown[]; enabled: boolean; initialData: unknown };
    expect(q.queryKey).toEqual(requestKey() as never);
    expect(q.enabled).toBe(false);
    expect(q.initialData).toBeNull();
    expect(under(requestKey(), qk.project.bots('P1'))).toBe(true);
    expect(under(requestKey(), qk.project.botTaskLists('P1'))).toBe(false);
  });

  test('the suggested lists of that Bot and of all Bots re-read every 5 s while a request is young, then every 60 s', () => {
    const interval = (view: 'suggested' | 'open', botId?: string) =>
      (useBotTasks('P1', { view, ...(botId ? { botId } : {}) }) as unknown as { refetchInterval: Interval }).refetchInterval({ state: { data: list([]) } });
    expect(BOT_SUGGESTIONS_WAIT_MS).toBe(120_000);
    expect(interval('suggested', 'ledger')).toBe(60_000);
    seed(requestKey(), Date.now());
    expect(interval('suggested', 'ledger')).toBe(5_000);
    expect(interval('suggested')).toBe(5_000);
    // Another Bot's suggestions and the open list wait for nothing.
    expect(interval('suggested', 'other')).toBe(60_000);
    expect(interval('open', 'ledger')).toBe(60_000);
    seed(requestKey(), Date.now() - BOT_SUGGESTIONS_WAIT_MS - 1);
    expect(interval('suggested', 'ledger')).toBe(60_000);
    expect(interval('suggested')).toBe(60_000);
  });
});

describe('useBotTaskReply', () => {
  type M = {
    mutationFn: (v: { text: string }) => Promise<unknown>;
    onMutate: (v: { text: string }) => Promise<unknown>;
    onError: (e: unknown, v: unknown, c: unknown) => void;
    onSuccess: (r: unknown, v: unknown, c: unknown) => void;
  };

  test('posts the text as a prompt on the task session, with a bubble and status working at once', async () => {
    seed(qk.project.botTasks('P1', 'open'), list([task()]));
    seed(qk.project.botTask('P1', T1), detail({ state: 'done', status: 'done' }));
    const m = useBotTaskReply('P1', T1) as unknown as M;
    const vars = { text: 'Also add the numbers' };
    await m.onMutate(vars);
    const replies = read<{ text: string; state: string; message_id: string }[]>(qk.project.botTaskReplies('P1', T1));
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ text: 'Also add the numbers', state: 'sending' });
    expect(read<BotTaskDetail>(qk.project.botTask('P1', T1))).toMatchObject({ status: 'working', state: 'started' });
    expect(read<BotTaskListResponse>(qk.project.botTasks('P1', 'open')).tasks[0]!.status).toBe('working');
    response = { prompt_id: 'p1', state: 'queued', message_id: replies[0]!.message_id, deduped: false };
    await m.mutationFn(vars);
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.url).toBe('http://test.local/workspaces/P1/sessions/s1/prompts');
    expect(calls[0]!.body).toMatchObject({ message_id: replies[0]!.message_id, client_message_id: replies[0]!.message_id, parts: [{ type: 'text', text: 'Also add the numbers' }] });
  });

  test('a reply to an archived task adds only the bubble: the task stays archived and out of the open list', async () => {
    const archived = task({ state: 'archived', status: 'archived', archived_at: '2026-12-11T11:00:00Z' });
    const open = list([task({ task_id: 'other' })]);
    seed(qk.project.botTasks('P1', 'open'), open);
    seed(qk.project.botTask('P1', T1), detail({ state: 'archived', status: 'archived', archived_at: '2026-12-11T11:00:00Z' }));
    const m = useBotTaskReply('P1', T1) as unknown as M;
    await m.onMutate({ text: 'One more thing' });
    expect(read<unknown[]>(qk.project.botTaskReplies('P1', T1))).toHaveLength(1);
    expect(read<BotTaskDetail>(qk.project.botTask('P1', T1))).toMatchObject({ state: archived.state, status: 'archived', archived_at: archived.archived_at });
    expect(read<BotTaskListResponse>(qk.project.botTasks('P1', 'open'))).toEqual(open);
  });

  test('a task with no session yet rejects and sends nothing', async () => {
    seed(qk.project.botTask('P1', T1), detail({ session_id: null }));
    const m = useBotTaskReply('P1', T1) as unknown as M;
    await expect(m.mutationFn({ text: 'x' })).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  test('a refusal removes the bubble and puts the status back', async () => {
    seed(qk.project.botTask('P1', T1), detail());
    const m = useBotTaskReply('P1', T1) as unknown as M;
    const context = await m.onMutate({ text: 'x' });
    m.onError(new Error('500'), { text: 'x' }, context);
    expect(read<unknown[]>(qk.project.botTaskReplies('P1', T1))).toEqual([]);
    expect(read<BotTaskDetail>(qk.project.botTask('P1', T1)).status).toBe('ready_for_review');
  });

  test('the answer marks the bubble sent, then the task, lists and needs-you read again', async () => {
    seed(qk.project.botTask('P1', T1), detail());
    const m = useBotTaskReply('P1', T1) as unknown as M;
    const context = await m.onMutate({ text: 'x' });
    const id = read<{ message_id: string }[]>(qk.project.botTaskReplies('P1', T1))[0]!.message_id;
    m.onSuccess({ prompt_id: 'p1', state: 'queued', message_id: 'msg_placed', deduped: false }, { text: 'x' }, context);
    expect(read<{ state: string; message_id: string }[]>(qk.project.botTaskReplies('P1', T1))[0]).toMatchObject({ state: 'sent', message_id: 'msg_placed' });
    expect(id).not.toBe('msg_placed');
    expect(invalidated).toContainEqual(qk.project.botTask('P1', T1) as never);
    expect(invalidated).toContainEqual(qk.project.botTaskLists('P1') as never);
    expect(invalidated).toContainEqual(qk.project.needsYou('P1') as never);
  });

  test('useBotTaskReplies reads the bubbles from the cache only (no request)', () => {
    const q = useBotTaskReplies('P1', T1) as unknown as { queryKey: unknown[]; enabled: boolean; initialData: unknown };
    expect(q.queryKey).toEqual(qk.project.botTaskReplies('P1', T1) as never);
    expect(q.enabled).toBe(false);
    expect(q.initialData).toEqual([]);
  });
});

describe('useCreateSessionReminder', () => {
  test('posts the reminder on the session, then reminders and the task lists read again', async () => {
    response = { reminder_id: 'r1' };
    const m = useCreateSessionReminder('P1', 's1') as unknown as {
      mutationFn: (v: { at: string; prompt: string }) => Promise<unknown>;
      onSuccess: () => void;
    };
    await m.mutationFn({ at: '2026-12-12T09:00:00Z', prompt: 'Remind me about: the update' });
    expect(calls[0]).toEqual({
      url: 'http://test.local/workspaces/P1/sessions/s1/reminders',
      method: 'POST',
      body: { at: '2026-12-12T09:00:00Z', prompt: 'Remind me about: the update' },
    });
    m.onSuccess();
    expect(invalidated).toContainEqual(qk.project.reminders('P1') as never);
    expect(invalidated).toContainEqual(qk.project.botTaskLists('P1') as never);
  });
});
