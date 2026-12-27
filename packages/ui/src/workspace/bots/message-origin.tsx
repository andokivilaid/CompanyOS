'use client';

import type { BotMessageOrigin } from '@kortix/sdk';
import { useBotTasks } from '@kortix/sdk/react';
import { BellSimpleIcon, ChatCircleIcon, GitPullRequestIcon, TimerIcon } from '@phosphor-icons/react';
import { createContext, useContext, type ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { useSessionIds } from '../../providers/session-ids';
import { UiLink as Link } from '../../providers/ui-provider';
import type { PanelTab } from './bot-panel-tabs';
import { TaskStatusGlyph } from './tasks/task-status';
import { showTasks } from './tasks/tasks-view';

/** The Agent whose chat this is, and how its page shows a tab of the panel. Null: no panel beside this chat. */
const OriginPanelContext = createContext<{ botId: string; openTab: (tab: PanelTab) => void } | null>(null);
export const OriginPanelProvider = OriginPanelContext.Provider;

const CHANNEL_NAMES: Readonly<Record<string, string>> = { slack: 'Slack', teams: 'Teams', telegram: 'Telegram', discord: 'Discord', imessage: 'iMessage' };

/**
 * What a message of the Agent came from, above its bubble: the task it
 * reports on, or what woke the Agent. A press
 * opens it in the panel beside the chat.
 */
export function MessageOrigin({ origin, corners }: { origin: BotMessageOrigin; /** The button's corners where a bubble joins it. */ corners?: string }) {
  const t = useTranslations('botPage.chat.origin');
  const { projectId } = useSessionIds();
  const panel = useContext(OriginPanelContext);
  const open = (tab: PanelTab, before?: () => void) =>
    panel
      ? () => {
          before?.();
          panel.openTab(tab);
        }
      : undefined;
  const inTasks = (view: Parameters<typeof showTasks>[2]) => open({ key: 'tasks' }, () => panel && projectId && showTasks(projectId, panel.botId, view));

  switch (origin.kind) {
    case 'task':
      return (
        <OriginButton corners={corners} icon={<TaskGlyph taskId={origin.id} />} hint={t('task')} onClick={origin.id ? inTasks({ tab: 'all', taskId: origin.id }) : undefined}>
          {origin.label ?? t('task')}
        </OriginButton>
      );
    // Shown in the Tasks panel, never in the chat (`chatTimeline`).
    case 'suggestions':
      return null;
    case 'reminder':
      return <OriginButton icon={<BellSimpleIcon />}>{t('reminder')}</OriginButton>;
    case 'trigger':
      return (
        <OriginButton corners={corners} icon={<TimerIcon />} hint={t('trigger')} onClick={open({ key: 'triggers' })}>
          {origin.label ?? t('trigger')}
        </OriginButton>
      );
    case 'channel':
      return <OriginButton icon={<ChatCircleIcon />}>{(origin.id && CHANNEL_NAMES[origin.id]) ?? (origin.id === 'email' ? t('email') : origin.id === 'phone' ? t('phone') : t('channel'))}</OriginButton>;
    case 'change_request': {
      const review = projectId ? uiRoutes().review?.(projectId) : null;
      return (
        <OriginButton corners={corners} icon={<GitPullRequestIcon />} href={review && origin.id ? `${review}?${new URLSearchParams({ id: `cr:${origin.id}` })}` : undefined}>
          {origin.label ? t('changeRequest', { number: origin.label }) : t('changeRequestPlain')}
        </OriginButton>
      );
    }
  }
}

function OriginButton({ icon, corners, hint, href, onClick, children }: { icon: ReactNode; corners?: string; /** What the name is, for a screen reader. */ hint?: string; href?: string; onClick?: () => void; children: ReactNode }) {
  const body = (
    <>
      {icon}
      {hint ? <span className="sr-only">{hint}: </span> : null}
      <span className="min-w-0 truncate">{children}</span>
    </>
  );
  const look = cn('text-muted-foreground max-w-full min-w-0 shrink justify-start font-normal', corners);
  if (href)
    return (
      <Button asChild variant="outline" className={look}>
        <Link href={href}>{body}</Link>
      </Button>
    );
  if (onClick)
    return (
      <Button variant="outline" className={look} onClick={onClick}>
        {body}
      </Button>
    );
  // Nothing to open: the same words as a quiet line.
  return <span className="text-muted-foreground flex max-w-full min-w-0 items-center gap-1.5 px-1 text-xs [&>svg]:size-4 [&>svg]:shrink-0">{body}</span>;
}

/** The task's state now, from the lists the Tasks tab reads. A task on neither page is finished. */
function TaskGlyph({ taskId }: { taskId: string | null }) {
  const { projectId } = useSessionIds();
  const botId = useContext(OriginPanelContext)?.botId;
  const enabled = !!botId && !!taskId;
  const open = useBotTasks(projectId, { botId, view: 'open', enabled });
  const done = useBotTasks(projectId, { botId, view: 'done', enabled });
  const task = [...(open.data?.tasks ?? []), ...(done.data?.tasks ?? [])].find((row) => row.task_id === taskId);
  return <TaskStatusGlyph task={task ?? { kind: 'task', status: 'done' }} />;
}
