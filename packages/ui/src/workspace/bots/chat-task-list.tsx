'use client';

import type { BotRunStep } from '@kortix/sdk';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { BotTaskSteps, shownSteps } from './bot-task-steps';

/**
 * The plan of the session the Agent works on, under the chat's working line:
 * how many steps are done, work and wait, then one row per step
 * (`BotTaskSteps`), with the done steps before the one in progress folded.
 * The rows are the steps of one piece of work, never threads or sessions.
 */
export function ChatTaskList({ steps, className }: { steps: readonly BotRunStep[]; className?: string }) {
  const t = useTranslations('botPage.chat');
  // The session runs: the step its plan marks in progress works.
  const shown = shownSteps({ status: 'running', steps });
  const count = (state: (typeof shown)[number]['state']) => shown.filter((step) => step.state === state).length;
  const [done, working, waiting] = [count('done'), count('now'), count('todo')];
  const summary = [
    done ? t('doneCount', { count: done }) : null,
    working ? t('workingCount', { count: working }) : null,
    waiting ? t('waitingCount', { count: waiting }) : null,
  ]
    .filter(Boolean)
    .join(', ');
  return (
    <div className={cn('bg-secondary w-96 max-w-full min-w-0 rounded-2xl p-1.5', className)}>
      <p role="status" className="text-muted-foreground px-2 pt-1 pb-1.5 text-xs tabular-nums">
        {summary}
      </p>
      <BotTaskSteps steps={shown} fold className="px-2 pb-1" />
    </div>
  );
}
