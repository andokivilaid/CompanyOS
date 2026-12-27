'use client';

import type { ProjectGoal } from '@kortix/sdk';
import { useProjectGoals } from '@kortix/sdk/react';
import { PlusIcon } from '@phosphor-icons/react';

import { useLoadReveal } from '../../customize/shared/capability-skeleton';
import { useLocale, useTranslations } from '../../i18n';
import { goalHref, goalIconState, GoalStatusIcon, useGoalClock, useGoalStateText } from '../../internal/goals/goal-meta';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import Hint from '../../primitives/hint';
import { useUiComponents, useUiRouter } from '../../providers/ui-provider';
import { useAgentPanel, usePanelView } from './agent-panel-context';
import { PanelListEmpty, PanelListFailed, PanelToolbar, PinButton } from './agent-panel-toolbar';
import { itemTab } from './bot-panel-tabs';
import { TaskRowsSkeleton } from './tasks/task-row';

/** The goals an Agent works on (pure). */
export const agentGoals = (goals: readonly ProjectGoal[], agentName: string) => goals.filter((goal) => (goal.record.agent ?? goal.goal?.agent) === agentName);

/** Opens a goal in a tab; a host with no goal view opens its page. */
export function useOpenGoal() {
  const { projectId, open } = useAgentPanel();
  const router = useUiRouter();
  const { GoalViewer } = useUiComponents();
  return (goal: ProjectGoal) => {
    if (GoalViewer) return open(itemTab({ kind: 'goal', id: goal.goalId, title: goal.record.title }));
    const href = goalHref(projectId, goal);
    if (href) router.push(href);
  };
}

/** The Goals section: open ones first, as the server lists them. */
export function GoalsPanel() {
  const t = useTranslations('botPage.panel');
  const tGoals = useTranslations('goals');
  const locale = useLocale();
  const { projectId, agentName } = useAgentPanel();
  const view = usePanelView('goals');
  const read = useProjectGoals(projectId);
  const reveal = useLoadReveal(!read.data);
  const stateText = useGoalStateText();
  const now = useGoalClock();
  const router = useUiRouter();
  const openGoal = useOpenGoal();
  const closed = (goal: ProjectGoal) => goal.health.state === 'closed';
  const scoped = view.scope === 'all' ? (read.data ?? []) : agentGoals(read.data ?? [], agentName);
  const listed = scoped
    .filter((goal) => (view.filter === 'all' || (view.filter === 'closed') === closed(goal)) && goal.record.title.toLowerCase().includes(view.needle))
    .sort((a, b) => Number(closed(a)) - Number(closed(b)));
  const href = uiRoutes().goals(projectId);
  return (
    <>
      <PanelToolbar
        section="goals"
        search={t('searchGoals')}
        filter={{ label: t('filter.status'), all: t('filter.allStatuses'), options: [{ id: 'open', label: tGoals('open') }, { id: 'closed', label: tGoals('closed') }] }}
      >
        {href ? (
          <Hint side="bottom" label={tGoals('newGoal')}>
            <Button variant="ghost" size="icon" aria-label={tGoals('newGoal')} className="text-muted-foreground hover:text-foreground" onClick={() => router.push(`${href}?new=1`)}>
              <PlusIcon />
            </Button>
          </Hint>
        ) : null}
      </PanelToolbar>
      {!read.data && read.isError ? (
        <PanelListFailed title={t('goalsFailed')} onRetry={() => void read.refetch()} />
      ) : !read.data ? (
        <TaskRowsSkeleton label={t('tab.goals')} />
      ) : listed.length === 0 ? (
        <PanelListEmpty section="goals">{t('noGoals')}</PanelListEmpty>
      ) : (
        <ul aria-label={t('tab.goals')} className={cn('min-h-0 flex-1 overflow-y-auto px-1.5 pb-6', reveal)}>
          {listed.map((goal) => (
            <li key={goal.goalId} className="group/row relative">
              <button
                type="button"
                onClick={() => openGoal(goal)}
                className="hover:bg-hover focus-visible:ring-ring duration-fast flex h-13 w-full items-center gap-3 rounded-lg px-3 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset"
              >
                <span className="flex size-4 shrink-0 items-center justify-center">
                  <GoalStatusIcon state={goalIconState(goal)} />
                </span>
                <span className="flex min-w-0 flex-1 flex-col gap-0.5 group-hover/row:pr-8 group-focus-within/row:pr-8 pointer-coarse:pr-8">
                  <span className="text-foreground truncate text-sm leading-5">{goal.record.title}</span>
                  <span className="text-muted-foreground truncate text-xs leading-4">{stateText(goal, locale, now)}</span>
                </span>
              </button>
              <PinButton target={{ kind: 'goal', id: goal.goalId, label: goal.record.title }} className="absolute top-1/2 right-2 -translate-y-1/2 opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100" />
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
