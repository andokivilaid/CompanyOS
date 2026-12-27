'use client';

import { ApiError, type Bot, type BotSuggestionsRequestResponse, type BotTask } from '@kortix/sdk';
import {
  qk,
  useBotMessages,
  useBotSuggestionsRequestedAt,
  useBotTasks,
  usePrefetchBotTask,
  useRequestBotSuggestions,
  useUpdateBotTask,
} from '@kortix/sdk/react';
import { ArrowsClockwiseIcon } from '@phosphor-icons/react';
import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

import { useTranslations } from '../../../i18n';
import { hasOpenFloatingLayer } from '../../../lib/z-stack';
import { BotMarkTile } from '../../../internal/components/bot-mark';
import { Button } from '../../../primitives/button';
import { ErrorState } from '../../../primitives/error-state';
import Hint from '../../../primitives/hint';
import Loading from '../../../primitives/loading';
import { Tabs, TabsList, TabsTrigger } from '../../../primitives/tabs';
import { errorToast, infoToast } from '../../../primitives/toast';
import { PanelGroup } from '../agent-panel-toolbar';
import { SuggestionSearch } from './suggestion-search';
import { TaskDetail } from './task-detail';
import { groupTasks, newestBotPost, suggestionAnswer } from './task-model';
import { retryAtOf, TaskQuickAdd } from './task-quick-add';
import { TaskRow, TaskRowsSkeleton } from './task-row';
import { useTaskWhen } from './task-status';
import { SuggestionRow, useSuggestionWait } from './task-suggestions';
import { showTasks, useTasksView, type TasksTab } from './tasks-view';

const TABS: readonly TasksTab[] = ['all', 'suggested', 'done'];

/**
 * One Agent's tasks with the viewer: the Tasks tab of the panel beside its chat (flag
 * `kortix_v2_ux`). Three tabs: All (what waits on the person first, finished
 * work last), Suggestions (what the Agent offers: Start or dismiss) and Done.
 * A row opens its task in the list's place; back, or Escape, returns to the
 * list. A message in the chat opens the task it came from here (`showTasks`).
 */
export function TasksPanel({ projectId, bot, onConnectApps }: { projectId: string; bot: Bot; /** Opens where the person connects an app to the Agent. Absent: they may not. */ onConnectApps?: () => void }) {
  const t = useTranslations('botTasks');
  const botId = bot.bot_id;
  const { tab, taskId } = useTasksView(projectId, botId);
  const setTab = (next: TasksTab) => showTasks(projectId, botId, { tab: next });
  const setTaskId = useCallback((next: string | null) => showTasks(projectId, botId, { taskId: next }), [projectId, botId]);
  const open = useBotTasks(projectId, { botId, view: 'open' });
  const suggested = useBotTasks(projectId, { botId, view: 'suggested' });
  const done = useBotTasks(projectId, { botId, view: 'done' });
  const prefetch = usePrefetchBotTask(projectId);
  const now = useNow();
  const actions = useTaskActions(projectId, setTaskId);

  // The Agent's answer is when its work shows: a task it started, finished or suggested. Cache only: the chat reads it.
  const chat = useBotMessages(projectId, botId, { enabled: false });
  const post = useMemo(() => newestBotPost(chat.messages), [chat.messages]);
  const queryClient = useQueryClient();
  const seenSeq = useRef(post?.seq);
  useEffect(() => {
    if (seenSeq.current === post?.seq) return;
    seenSeq.current = post?.seq;
    void queryClient.invalidateQueries({ queryKey: qk.project.botTaskLists(projectId) });
  }, [post?.seq, queryClient, projectId]);

  const suggestions = suggested.data?.tasks ?? [];
  const ask = useSuggestionRequest(projectId, bot, suggestions.length, post);
  // What the Agent said about this look. The chat leaves it out (`chatTimeline`).
  const reason = useMemo(() => suggestionAnswer(chat.messages, ask.requestedAt), [chat.messages, ask.requestedAt]);

  const groups = useMemo(
    () => groupTasks([...(open.data?.tasks ?? []), ...(suggested.data?.tasks ?? []), ...(done.data?.tasks ?? [])]),
    [open.data, suggested.data, done.data],
  );
  const doneTasks = groupTasks(done.data?.tasks ?? []).flatMap((group) => group.tasks);

  /** The groups the person folded. Held here, so a group stays folded while a task is open over the list. */
  const [folded, setFolded] = useState<readonly string[]>([]);

  const root = useRef<HTMLElement>(null);
  /** Back to the list, with focus on the row the task was opened from. */
  const back = () => {
    const from = taskId;
    setTaskId(null);
    if (from) requestAnimationFrame(() => (root.current?.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(from)}"] button`) ?? root.current)?.focus({ preventScroll: true }));
  };
  const openTask = (task: BotTask) => {
    setTaskId(task.task_id);
    root.current?.focus({ preventScroll: true });
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented || !taskId || hasOpenFloatingLayer()) return;
    if ((event.target as HTMLElement).closest('input, textarea, [contenteditable="true"], [role="menu"], [role="dialog"]')) return;
    // One level at a time: the page closes the panel on the next Escape.
    event.preventDefault();
    back();
  };

  const row = (task: BotTask) =>
    task.state === 'suggested' ? (
      <SuggestionRow key={task.task_id} task={task} onOpen={openTask} onPrefetch={prefetch} onStart={actions.start} onDismiss={actions.dismiss} />
    ) : (
      <TaskRow key={task.task_id} task={task} now={now} onOpen={openTask} onPrefetch={prefetch} onDone={actions.done} />
    );

  const read = tab === 'suggested' ? suggested : tab === 'done' ? done : open;
  let body: ReactNode;
  if (!read.data && read.isError) {
    body = (
      <ErrorState
        size="sm"
        className="py-12"
        title={t('loadFailed')}
        description={t('loadFailedDescription')}
        action={
          <Button variant="outline" onClick={() => void read.refetch()}>
            {t('tryAgain')}
          </Button>
        }
      />
    );
  } else if (!read.data) {
    body = <TaskRowsSkeleton label={t('title')} />;
  } else if (tab === 'suggested') {
    body =
      suggestions.length > 0 ? (
        <ul className="px-1.5 pb-6">{suggestions.map(row)}</ul>
      ) : ask.waiting ? (
        <SuggestionSearch projectId={projectId} apps={ask.apps} text={ask.looking} />
      ) : (
        <Empty
          bot={bot}
          title={ask.noApps ? t('suggested.noAppsTitle') : ask.foundNone ? t('suggested.noneTitle') : t('suggested.emptyTitle')}
          description={
            ask.noApps
              ? t('suggested.noAppsDescription', { bot: bot.name })
              : ask.foundNone
                ? (reason ?? t('suggested.noneDescription', { bot: bot.name }))
                : t('suggested.emptyDescription', { bot: bot.name })
          }
          action={
            <Button onClick={ask.noApps && onConnectApps ? onConnectApps : ask.request}>
              {ask.noApps && onConnectApps ? t('suggested.connect') : t('suggested.ask')}
            </Button>
          }
        />
      );
  } else if (tab === 'done') {
    body = doneTasks.length > 0 ? <ul className="px-1.5 pb-6">{doneTasks.map(row)}</ul> : <Empty title={t('empty.done')} />;
  } else {
    body =
      groups.length > 0 ? (
        <div className="flex flex-col gap-2 px-1.5 pb-6">
          {groups.map((group) => (
            <PanelGroup key={group.id} label={t(`groups.${group.id}`)} count={group.tasks.length} open={!folded.includes(group.id)} onOpenChange={(next) => setFolded((ids) => (next ? ids.filter((id) => id !== group.id) : [...ids, group.id]))}>
              {group.tasks.map(row)}
            </PanelGroup>
          ))}
        </div>
      ) : (
        <Empty title={t('empty.title')} description={t('empty.description')} />
      );
  }

  return (
    <section ref={root} tabIndex={-1} aria-label={t('title')} onKeyDown={onKeyDown} className="bg-background flex min-h-0 w-full flex-1 flex-col outline-none">
      {taskId ? (
        <TaskDetail key={taskId} projectId={projectId} taskId={taskId} onBack={back} close={null} onDone={actions.done} onArchive={actions.archive} onStart={actions.start} />
      ) : (
        <>
          <div className="flex shrink-0 items-center justify-between gap-2 px-3 py-2.5">
            <Tabs value={tab} onValueChange={(next) => setTab(next as TasksTab)}>
              <TabsList type="secondary" size="sm" aria-label={t('tabsLabel')}>
                {TABS.map((id) => (
                  <TabsTrigger key={id} value={id}>
                    {t(id === 'suggested' ? 'tabs.suggestions' : id === 'done' ? 'groups.done' : 'tabs.all')}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
            {/* Beside rows it asks for more; the empty tab's own button asks the first time. */}
            {tab === 'suggested' && suggestions.length > 0 ? (
              <Hint side="bottom" label={ask.waiting ? ask.looking : t('suggested.askBot')}>
                <Button variant="ghost" size="icon" aria-label={ask.waiting ? ask.looking : t('suggested.askBot')} disabled={ask.waiting} onClick={ask.request}>
                  {ask.waiting ? <Loading /> : <ArrowsClockwiseIcon />}
                </Button>
              </Hint>
            ) : null}
          </div>
          {tab === 'all' && bot.access.use ? (
            <div className="shrink-0 px-3 pb-3">
              <TaskQuickAdd projectId={projectId} botId={botId} botName={bot.name} />
            </div>
          ) : null}
          <div className="min-h-0 flex-1 overflow-y-auto">{body}</div>
        </>
      )}
    </section>
  );
}

/** Nothing on this tab: what is missing, what fills it, and at most one action, where the wait for suggestions stands too. */
function Empty({ bot, title, description, action }: { /** The Agent the action asks. */ bot?: Bot; title: string; description?: string; action?: ReactNode }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 px-6 pt-10 pb-12 text-center">
      {bot ? <BotMarkTile bot={bot} size={28} /> : null}
      <div className="flex max-w-72 flex-col gap-1 text-sm">
        <p className="text-foreground font-medium text-balance">{title}</p>
        {description ? <p className="text-muted-foreground text-balance">{description}</p> : null}
      </div>
      {action}
    </div>
  );
}

/** Now, read again once a minute: the rows' "9m" moves without a read. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** What a person does to a task. Each shows at once (`useUpdateBotTask`), says so in a toast, and can be undone or tried again. */
function useTaskActions(projectId: string, show: (taskId: string | null) => void) {
  const t = useTranslations('botTasks');
  const when = useTaskWhen();
  const { mutate } = useUpdateBotTask(projectId);
  return useMemo(() => {
    const undo = (task: BotTask, state: 'started' | 'suggested') => ({
      label: t('toast.undo'),
      onClick: () => mutate({ taskId: task.task_id, input: { state } }),
    });
    const leave = (task: BotTask, state: 'done' | 'archived', said: string, failed: string, back: 'started' | 'suggested') => {
      mutate(
        { taskId: task.task_id, input: { state } },
        {
          onSuccess: () => infoToast(said, { description: task.title, actions: [undo(task, back)] }),
          onError: () =>
            errorToast(failed, { description: task.title, actions: [{ label: t('toast.retry'), onClick: () => leave(task, state, said, failed, back) }] }),
        },
      );
      // An open task that is finished or put away goes back to the list.
      show(null);
    };
    const start = (task: BotTask) =>
      mutate(
        { taskId: task.task_id, input: { state: 'started' } },
        {
          onSuccess: () => infoToast(t('toast.started'), { description: task.title }),
          onError: (error) => {
            // A start limit names when it lifts: a second try before then is refused again.
            const retryAt = error instanceof ApiError ? retryAtOf(error) : null;
            if (retryAt) errorToast(t('toast.limit', { time: when(retryAt) }), { description: task.title });
            else errorToast(t('toast.startFailed'), { description: task.title, actions: [{ label: t('toast.retry'), onClick: () => start(task) }] });
          },
        },
      );
    const dismiss = (task: BotTask) => leave(task, 'archived', t('toast.dismissed'), t('toast.dismissFailed'), 'suggested');
    return {
      done: (task: BotTask) => leave(task, 'done', t('toast.done'), t('toast.doneFailed'), 'started'),
      archive: (task: BotTask) => (task.state === 'suggested' ? dismiss(task) : leave(task, 'archived', t('toast.archived'), t('toast.archiveFailed'), 'started')),
      start,
      dismiss,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `when` only formats a time; it is new on every render.
  }, [mutate, show, t]);
}

/** "Suggest tasks": asks the Agent to look for work, and says what it is doing until the suggestions land or it answers. */
function useSuggestionRequest(projectId: string, bot: Bot, count: number, post: ReturnType<typeof newestBotPost>) {
  const t = useTranslations('botTasks');
  const { mutate } = useRequestBotSuggestions(projectId, bot.bot_id);
  // The SDK keeps when this page asked and re-reads the list from then; a refusal takes the time back.
  const requestedAt = useBotSuggestionsRequestedAt(projectId, bot.bot_id).data ?? null;
  const wait = useSuggestionWait(requestedAt, count, post);
  // What the server said: the apps the Agent looks through, or that it has none. In the cache, so it outlives this tab like the wait does.
  const queryClient = useQueryClient();
  const answerKey = useMemo(() => ['bot-suggestions-answer', projectId, bot.bot_id], [projectId, bot.bot_id]);
  const { data: answer } = useQuery<BotSuggestionsRequestResponse>({ queryKey: answerKey, queryFn: skipToken });
  const request = useCallback(() => {
    mutate(undefined, {
      onSuccess: (said) => queryClient.setQueryData(answerKey, said),
      onError: (error) => {
        // The chat already holds the most suggestions it keeps: the person clears one first.
        if (error instanceof ApiError && error.code === 'bot_suggestion_limit') errorToast(t('toast.suggestLimit'));
        else errorToast(t('toast.suggestFailed', { bot: bot.name }));
      },
    });
  }, [mutate, t, bot.name, queryClient, answerKey]);
  const apps = answer?.requested ? answer.apps : [];
  return {
    ...wait,
    requestedAt,
    request,
    noApps: answer?.requested === false,
    apps,
    looking: apps.length > 0 ? t('suggested.lookingIn', { bot: bot.name, count: apps.length }) : t('suggested.looking', { bot: bot.name }),
  };
}
