'use client';

import type { BotMessageOrigin } from '@kortix/sdk';
import { useBotTasks } from '@kortix/sdk/react';
import { BellSimpleIcon, ChatCircleIcon, EnvelopeSimpleIcon, GitPullRequestIcon, LightningIcon, PhoneIcon, PulseIcon, TimerIcon, WebhooksLogoIcon } from '@phosphor-icons/react';
import { createContext, useContext, type ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { SolidCheckIcon } from '../../internal/icons/solid-check-icon';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { useSessionIds } from '../../providers/session-ids';
import { UiLink as Link } from '../../providers/ui-provider';
import { ChannelBrandMark } from '../../session/turn/channel-brand';
import type { PanelTab } from './bot-panel-tabs';
import { messageSource, SOURCE_TONE, triggerWords, type MessageSource, type SourceTone } from './message-source';
import { TaskStatusGlyph } from './tasks/task-status';
import { showTasks } from './tasks/tasks-view';

/** The Agent whose chat this is, and how its page shows a tab of the panel. Null: no panel beside this chat. */
const OriginPanelContext = createContext<{ botId: string; openTab: (tab: PanelTab) => void } | null>(null);
export const OriginPanelProvider = OriginPanelContext.Provider;

/** The words of a brand are its name in every language. */
const BRAND_NAMES: Partial<Record<MessageSource, string>> = { slack: 'Slack', teams: 'Teams', telegram: 'Telegram', discord: 'Discord', imessage: 'iMessage' };

const ICONS: Record<Exclude<MessageSource, 'task'>, ReactNode> = {
  reminder: <BellSimpleIcon weight="fill" />,
  schedule: <TimerIcon weight="fill" />,
  webhook: <WebhooksLogoIcon weight="bold" />,
  monitor: <PulseIcon weight="bold" />,
  event: <LightningIcon weight="fill" />,
  trigger: <LightningIcon weight="fill" />,
  email: <EnvelopeSimpleIcon weight="fill" />,
  phone: <PhoneIcon weight="fill" />,
  slack: <ChannelBrandMark platform="Slack" />,
  teams: <ChannelBrandMark platform="Teams" />,
  telegram: <ChannelBrandMark platform="Telegram" />,
  discord: <ChannelBrandMark platform="Discord" />,
  imessage: <ChatCircleIcon weight="fill" />,
  channel: <ChatCircleIcon weight="fill" />,
  changeRequest: <GitPullRequestIcon weight="bold" />,
};

/** A tone is one hue. The highlight and the icon are both made from it; the name stays ink, so it reads the same on each. */
const TONES: Record<SourceTone, string> = {
  blue: '[--tone:var(--kortix-blue)]',
  green: '[--tone:var(--kortix-green)]',
  orange: '[--tone:var(--kortix-orange)]',
  purple: '[--tone:var(--kortix-purple)]',
  yellow: '[--tone:var(--kortix-yellow)]',
};
/** Light mixes the hue into the page color, so it is clean on the gray bubble; dark lays it over the bubble. */
const FILL = 'bg-[color-mix(in_oklab,var(--tone)_24%,var(--background))] dark:bg-[color-mix(in_oklab,var(--tone)_24%,transparent)]';
const PRESS =
  'hover:bg-[color-mix(in_oklab,var(--tone)_34%,var(--background))] active:bg-[color-mix(in_oklab,var(--tone)_44%,var(--background))] dark:hover:bg-[color-mix(in_oklab,var(--tone)_34%,transparent)] dark:active:bg-[color-mix(in_oklab,var(--tone)_44%,transparent)]';

/**
 * What a message of the Agent came from, as the first line in its bubble: the
 * task it reports on, or what woke the Agent. A press opens it in the panel
 * beside the chat; a source with nothing to open is the same line, not a button.
 */
export function MessageOrigin({ origin, className }: { origin: BotMessageOrigin; className?: string }) {
  if (!messageSource(origin)) return null;
  return (
    // The cap is on a box of its own: a bubble takes its width from it, so a long name never stretches a short reply.
    <div className={cn('max-w-96', className)}>
      <OriginLabel origin={origin} />
    </div>
  );
}

function OriginLabel({ origin }: { origin: BotMessageOrigin }) {
  const t = useTranslations('botPage.chat.origin');
  const { projectId } = useSessionIds();
  const panel = useContext(OriginPanelContext);
  const source = messageSource(origin);
  if (!source) return null;
  const { id, label } = origin;
  const props = { source };

  switch (origin.kind) {
    case 'task':
      return (
        <SourceLabel
          {...props}
          icon={<TaskGlyph taskId={id} />}
          name={label}
          onClick={
            panel && id
              ? () => {
                  if (projectId) showTasks(projectId, panel.botId, { tab: 'all', taskId: id });
                  panel.openTab({ key: 'tasks' });
                }
              : undefined
          }
        />
      );
    case 'trigger':
      return <SourceLabel {...props} name={label && triggerWords(label)} onClick={panel ? () => panel.openTab({ key: 'triggers' }) : undefined} />;
    case 'change_request': {
      const review = projectId ? uiRoutes().review?.(projectId) : null;
      return <SourceLabel {...props} name={label && t('changeRequest', { number: label })} href={review && id ? `${review}?${new URLSearchParams({ id: `cr:${id}` })}` : undefined} />;
    }
    default:
      return <SourceLabel {...props} name={label} />;
  }
}

/** One source, drawn: its icon in color and its name on a highlight of the same hue. Without a name it says what kind it is. */
export function SourceLabel({
  source,
  name,
  icon,
  href,
  onClick,
}: {
  source: MessageSource;
  name?: string | null;
  icon?: ReactNode;
  href?: string;
  onClick?: () => void;
}) {
  const t = useTranslations('botPage.chat.origin');
  const kind = BRAND_NAMES[source] ?? (source === 'changeRequest' ? t('changeRequestPlain') : t(source));
  const look = cn(
    'text-foreground flex w-fit max-w-full min-w-0 items-center gap-1.5 rounded-md py-0.5 pr-2 pl-1.5 text-left text-xs font-medium [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-(--tone)',
    TONES[SOURCE_TONE[source]],
    FILL,
  );
  // The whole name and its kind: the icon alone must not have to be learned, and a long name is cut.
  const title = name ? `${kind}: ${name}` : kind;
  const body = (
    <>
      <span aria-hidden className="flex shrink-0">
        {icon ?? (source === 'task' ? null : ICONS[source])}
      </span>
      {name ? <span className="sr-only">{kind}: </span> : null}
      <span dir="auto" className="min-w-0 truncate">
        {name || kind}
      </span>
    </>
  );
  // The fill is its only motion: it eases on hover and answers a press at once.
  // The highlight is 22px high: the press area reaches past it, into the bubble's own padding.
  const press = cn(look, 'focus-visible:ring-ring relative cursor-pointer outline-none transition-[background-color] duration-(--duration-fast) ease-out active:duration-0 after:absolute after:-inset-x-1 after:-inset-y-1.5 focus-visible:ring-2', PRESS);
  if (href)
    return (
      <Link href={href} title={title} data-message-source={source} className={press}>
        {body}
      </Link>
    );
  if (onClick)
    return (
      <button type="button" title={title} data-message-source={source} onClick={onClick} className={press}>
        {body}
      </button>
    );
  return (
    <span title={title} data-message-source={source} className={look}>
      {body}
    </span>
  );
}

/** The task's state now, from the lists the Tasks tab reads. A task on neither page is finished, and a finished one is a green check. */
function TaskGlyph({ taskId }: { taskId: string | null }) {
  const { projectId } = useSessionIds();
  const botId = useContext(OriginPanelContext)?.botId;
  const enabled = !!botId && !!taskId;
  const open = useBotTasks(projectId, { botId, view: 'open', enabled });
  const done = useBotTasks(projectId, { botId, view: 'done', enabled });
  // Not known yet: an empty slot, so a running task never shows a check first.
  if (enabled && (open.isPending || done.isPending)) return <span className="size-3.5" />;
  const task = [...(open.data?.tasks ?? []), ...(done.data?.tasks ?? [])].find((row) => row.task_id === taskId);
  return !task || task.status === 'done' ? <SolidCheckIcon /> : <TaskStatusGlyph task={task} className="size-3.5" />;
}
