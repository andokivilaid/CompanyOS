'use client';

import { getProject, type Bot } from '@kortix/sdk';
import { contract, qk, useBots, useFeatureFlag, useNeedsYou } from '@kortix/sdk/react';
import {
  ArrowsDownUpIcon,
  CheckCircleIcon,
  ClockIcon,
  FadersHorizontalIcon,
  FunnelSimpleIcon,
  RowsIcon,
  TextAaIcon,
} from '@phosphor-icons/react';
import { SessionStatusMark } from '../../session/list/session-status-mark';
import { useQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';

import { ProjectFilesProvider } from '../../files/project/context';

import { useLocale, useTranslations } from '../../i18n';
import { AgentIcon } from '../../icons';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { FadedScrollArea } from '../../primitives/faded-scroll-area';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import Hint from '../../primitives/hint';
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from '../../primitives/sidebar';
import { Skeleton } from '../../primitives/skeleton';
import { Switch } from '../../primitives/switch';
import { UiLink as Link, useUiPathname } from '../../providers/ui-provider';
import { FoldButton } from '../sidebar/fold-button';
import { SessionBriefCardHost } from '../sidebar/session-brief-hover-card';
import { UndoMergeHost } from '../../session/prompts/session-change-request-prompt';
import { NeedsYouHoverCard } from './needs-you-hover-card';
import { needsYouHref } from './bot-needs-you-section';
import { needsVerb } from './agent-row-line';
import { relativeTime } from '../../internal/lib/relative-time';
import {
  setBotRailAgentShown,
  setBotRailView,
  useBotRailHiddenAgents,
  useBotRailView,
  type BotRailSort,
  type BotRailStatus,
} from './bot-rail-state';
import { StatusDot } from '../../primitives/status';
import { BOT_SIGNAL_TONE } from './bot-status';
import { BotMarkTile } from '../../internal/components/bot-mark';
import { BotSidebarRow, botIdFromPath } from './bot-sidebar-list';

/** Agents the list shows before "Show more". The open Agent is always among them. */
const AGENTS_SHOWN = 5;
/** Rows Needs you shows before "Show more". */
const SECTION_ROWS = 5;

const AGENT_SKELETON_ROWS = [
  ['w-24', 'w-36'],
  ['w-20', 'w-32'],
  ['w-28', 'w-28'],
] as const;

/** A submenu row: glyph, name, the current value in muted text, then the caret the trigger draws. */
function MenuFacet({ icon, name, value, children, className }: { icon: ReactNode; name: string; value?: string; children: ReactNode; className?: string }) {
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        {icon}
        <span className="min-w-0 flex-1 truncate">{name}</span>
        {value ? <span className="text-muted-foreground max-w-28 truncate text-xs">{value}</span> : null}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className={cn('min-w-48', className)}>
        <DropdownMenuLabel>{name}</DropdownMenuLabel>
        {children}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/** The Agent's last activity, for the "Last updated" order: its newest message, else its last change. */
function botTouchedAt(bot: Bot): string {
  return bot.last_message?.at ?? bot.updated_at ?? '';
}

/** The Agents in the panel's order and state filter. My Kortix keeps the first place in both orders. Pure. */
export function arrangeAgents(bots: readonly Bot[], sort: BotRailSort, status: BotRailStatus, openBotId: string | null): Bot[] {
  const kept = bots.filter((bot) => {
    // The open Agent's row marks where the person is: it stays.
    if (status === 'all' || bot.bot_id === openBotId) return true;
    if (status === 'unread') return bot.unread === true;
    if (status === 'needs_you') return (bot.needs_you_count ?? 0) > 0 || bot.status === 'waiting';
    return (bot.working_count ?? 0) > 0 || bot.status === 'working';
  });
  return kept.sort(
    (a, b) =>
      Number(b.builtin === true) - Number(a.builtin === true) ||
      (sort === 'name' ? a.name.localeCompare(b.name) : botTouchedAt(b).localeCompare(botTouchedAt(a))),
  );
}

/**
 * The Agents panel's view options, in the title row before +. Sort: last
 * updated or name. Filter: which Agents the list keeps (one checkbox each) and
 * their state (all, working, needs you). Compact view: one line per Agent.
 * The button reads active while a filter is on. The state choices carry the
 * marks the rows draw, so the filter is also their key. `extra`: a host's own
 * rows after the view options (the sidebar's New section, All agents).
 */
export function BotRailAgentFilter({ projectId, extra }: { projectId: string; extra?: ReactNode }) {
  const t = useTranslations('hardcodedUi.i18nComplete');
  const tRail = useTranslations('sidebar.iconRail');
  const tFilter = useTranslations('sidebar.filter');
  const tGoals = useTranslations('goals');
  const tBot = useTranslations('botPage');
  const flag = useFeatureFlag(projectId, 'kortix_v2_ux');
  const bots = useBots(flag.enabled ? projectId : null, { archived: true });
  const hidden = useBotRailHiddenAgents(projectId);
  const view = useBotRailView();
  const all = (bots.data ?? []).filter((bot) => !bot.archived_at);
  if (all.length === 0) return null;
  const hiddenCount = all.filter((bot) => hidden.includes(bot.bot_id)).length;
  const filtered = hiddenCount > 0 || view.status !== 'all';
  const label = tGoals('properties');
  const byName = view.sort === 'name';
  const statusLabels: Record<BotRailStatus, string> = {
    all: tFilter('section.all'),
    needs_you: tBot('sidebar.stateWaiting', { count: 1 }),
    unread: tBot('sidebar.stateReply'),
    working: tBot('sidebar.stateWorking', { count: 1 }),
  };
  // A choice keeps the menu open: the list behind it shows the change.
  const stay = (event: Event) => event.preventDefault();
  return (
    <DropdownMenu>
      <Hint label={label} side="bottom">
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            type="button"
            aria-label={label}
            className={cn(
              'text-muted-foreground hover:text-foreground data-[state=open]:bg-sidebar-accent data-[state=open]:text-foreground',
              filtered && 'text-foreground',
            )}
          >
            <FadersHorizontalIcon />
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent side="bottom" align="start" className="min-w-60">
        <DropdownMenuLabel>{label}</DropdownMenuLabel>
        <MenuFacet icon={<ArrowsDownUpIcon />} name={tRail('sortHeading')} value={tRail(byName ? 'sortName' : 'sortUpdated')}>
          <DropdownMenuRadioGroup value={view.sort} onValueChange={(value) => setBotRailView({ sort: value === 'name' ? 'name' : 'updated' })}>
            <DropdownMenuRadioItem value="updated" onSelect={stay}>
              <ClockIcon />
              {tRail('sortUpdated')}
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="name" onSelect={stay}>
              <TextAaIcon />
              {tRail('sortName')}
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </MenuFacet>
        <MenuFacet icon={<FunnelSimpleIcon />} name={t.raw('text638e249f4a15') as string}>
          <MenuFacet
            icon={<AgentIcon />}
            name={t.raw('text279b44d2ab4b') as string}
            value={hiddenCount > 0 ? `${all.length - hiddenCount}/${all.length}` : undefined}
            className="max-h-80 overflow-y-auto"
          >
            {all.map((bot) => (
              <DropdownMenuCheckboxItem
                key={bot.bot_id}
                checked={!hidden.includes(bot.bot_id)}
                onSelect={stay}
                onCheckedChange={(checked) => setBotRailAgentShown(projectId, bot.bot_id, checked === true)}
              >
                <BotMarkTile bot={bot} tile={18} />
                <span className="truncate">{bot.name}</span>
              </DropdownMenuCheckboxItem>
            ))}
          </MenuFacet>
          <MenuFacet icon={<CheckCircleIcon />} name={t.raw('text920e413c7d41') as string} value={statusLabels[view.status]}>
            <DropdownMenuRadioGroup value={view.status} onValueChange={(value) => setBotRailView({ status: value as BotRailStatus })}>
              {(['all', 'needs_you', 'unread', 'working'] as const).map((choice) => (
                <DropdownMenuRadioItem key={choice} value={choice} onSelect={stay}>
                  <span className="min-w-0 flex-1 truncate">{statusLabels[choice]}</span>
                  {choice === 'all' ? null : <StatusDot tone={BOT_SIGNAL_TONE[choice]} className="size-2" />}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </MenuFacet>
        </MenuFacet>
        <DropdownMenuItem
          role="menuitemcheckbox"
          aria-checked={view.compact}
          onSelect={(event) => {
            stay(event);
            setBotRailView({ compact: !view.compact });
          }}
        >
          <RowsIcon />
          <span className="min-w-0 flex-1 truncate">{tBot('sidebar.compactView')}</span>
          {/* The row is the control: the switch only shows its state. */}
          <Switch checked={view.compact} tabIndex={-1} aria-hidden className="pointer-events-none" />
        </DropdownMenuItem>
        {extra}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The Agents panel beside the rail (`sidebar_rail`): the Agents the person
 * keeps in the list (`BotRailAgentFilter`) and, with an Agent open, what
 * waits on the viewer there. Sessions have their own panel, whose filter
 * lists one Agent's sessions.
 */
export function BotRailPanel({ projectId }: { projectId: string }) {
  const pathname = useUiPathname();
  const openBotId = botIdFromPath(projectId, pathname);
  const flag = useFeatureFlag(projectId, 'kortix_v2_ux');
  // The flag answered no: nothing to list (a spinner here would never stop).
  if (!flag.isLoading && !flag.enabled) return null;
  return <AgentsView projectId={projectId} openBotId={openBotId} loading={flag.isLoading} />;
}

function AgentsView({ projectId, openBotId, loading }: { projectId: string; openBotId: string | null; loading: boolean }) {
  const t = useTranslations('botPage');
  const tText = useTranslations('hardcodedUi.i18nComplete');
  // The same cache entry as the rail and the Agents page (`archived: true`).
  const bots = useBots(loading ? null : projectId, { archived: true });
  const [expanded, setExpanded] = useState(false);
  const hidden = useBotRailHiddenAgents(projectId);
  const view = useBotRailView();
  const every = (bots.data ?? []).filter((bot) => !bot.archived_at);
  // The open Agent stays in the list even when the person hid it: its row marks where they are.
  const all = arrangeAgents(
    every.filter((bot) => bot.bot_id === openBotId || !hidden.includes(bot.bot_id)),
    view.sort,
    view.status,
    openBotId,
  );
  // On the Agents page (no Agent open) the panel is the whole list and nothing else.
  const shown = expanded || !openBotId ? all : visibleAgents(all, openBotId);

  let body: ReactNode;
  if (loading || bots.isLoading) {
    body = AGENT_SKELETON_ROWS.map(([nameWidth, previewWidth], index) => (
      <li
        key={index}
        aria-busy={index === 0 || undefined}
        aria-hidden={index > 0 || undefined}
        className="flex h-12 items-center gap-3 px-2"
      >
        <Skeleton className="size-7 shrink-0 rounded-lg py-0" />
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <Skeleton className={cn('h-3.5 rounded-md py-0', nameWidth)} />
          <Skeleton className={cn('h-3 rounded-md py-0', previewWidth)} />
        </div>
      </li>
    ));
  } else if (bots.isError) {
    body = (
      <li className="text-muted-foreground flex items-center gap-2 px-2 py-1.5 text-sm">
        <span className="truncate">{t('sidebar.loadFailed')}</span>
        <Button variant="ghost" className="shrink-0" onClick={() => void bots.refetch()}>
          {t('tryAgain')}
        </Button>
      </li>
    );
  } else if (every.length === 0) {
    body = <li className="text-muted-foreground px-2 py-1.5 text-sm">{t('sidebar.empty')}</li>;
  } else {
    body = (
      <>
        {shown.map((bot) => (
          <BotSidebarRow key={bot.bot_id} projectId={projectId} bot={bot} open={bot.bot_id === openBotId} compact={view.compact} dense={!view.compact} />
        ))}
        {openBotId && all.length > AGENTS_SHOWN ? (
          <SidebarMenuItem>
            <SidebarMenuButton
              className="text-muted-foreground hover:text-foreground"
              aria-expanded={expanded}
              onClick={() => setExpanded((value) => !value)}
            >
              {/* The marks' 24px lane, so the words start on the names' x. */}
              <span className="w-6 shrink-0 text-center text-xs tabular-nums">{expanded ? '' : `+${all.length - shown.length}`}</span>
              <span className="truncate text-xs">{tText.raw(expanded ? 'text94ea9b1d33a0' : 'textf5c9bd131486')}</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        ) : null}
      </>
    );
  }

  return (
    // `-mx-2` with `px-2` inside: the scroller is as wide as the panel, so the rule under the Agents
    // reaches both of its edges while the rows keep the panel's inset.
    <FadedScrollArea fadeColor="from-sidebar" rootClassName="-mx-2 min-h-0 flex-1" className="h-full min-h-0">
      {/* One small gap between the blocks: the rule and each section heading already separate them. */}
      <div className="flex flex-col gap-2 px-2 pb-4">
        <SidebarMenu aria-label={t('title')} className="gap-px">
          {body}
        </SidebarMenu>
        {openBotId ? <NeedsYouSection projectId={projectId} botId={openBotId} /> : null}
      </div>
    </FadedScrollArea>
  );
}

/** The first `AGENTS_SHOWN` Agents in the API's order; the open one takes the last place when it sits below them. */
function visibleAgents(all: Bot[], openBotId: string | null): Bot[] {
  const head = all.slice(0, AGENTS_SHOWN);
  if (!openBotId || head.some((bot) => bot.bot_id === openBotId)) return head;
  const open = all.find((bot) => bot.bot_id === openBotId);
  return open ? [...head.slice(0, AGENTS_SHOWN - 1), open] : head;
}

/** A section row's status glyph, in the 16px slot every session row uses. */
function RowGlyph({ children }: { children: ReactNode }) {
  return <span className="flex size-4 shrink-0 items-center justify-center">{children}</span>;
}

/**
 * What waits on the viewer: the open Agent's items, or every Agent's with
 * none open. Drawn only while something waits, under a rule; a row opens the
 * place that answers it.
 */
export function NeedsYouSection(props: { projectId: string; botId: string | null }) {
  const { projectId } = props;
  const project = useQuery({ queryKey: qk.project.summary(projectId), queryFn: () => getProject(projectId), ...contract('config') });
  const branch = project.data?.default_branch;
  return (
    <ProjectFilesProvider value={{ projectId, ref: branch ?? 'main', defaultBranch: branch }}>
      {/* Above the rows: Undo merge asks after the merged row, or the whole section, left. */}
      <UndoMergeHost>
        <NeedsYouRows {...props} />
        <SessionBriefCardHost />
      </UndoMergeHost>
    </ProjectFilesProvider>
  );
}

function NeedsYouRows({ projectId, botId }: { projectId: string; botId: string | null }) {
  const tText = useTranslations('hardcodedUi.i18nComplete');
  const t = useTranslations('botPage.sidebar');
  const locale = useLocale();
  // With no Agent open, a row names its Agent by its mark.
  const bots = useBots(botId ? null : projectId, { archived: true });
  const feed = useNeedsYou(projectId, botId ? { bot: botId } : undefined);
  const [expanded, setExpanded] = useState(false);
  const [open, setOpen] = useState(true);
  const items = (feed.data?.items ?? []).filter((item) => !botId || item.bot_id === botId);
  if (items.length === 0) return null;
  const shown = expanded ? items : items.slice(0, SECTION_ROWS);
  return (
    <>
      {/* A rule between the Agents and what waits, from one edge of the panel to the other. */}
      <div role="separator" className="border-border -mx-2 border-t" />
      <section>
      <h3 className="group/heading relative flex h-8 items-center font-normal select-none">
        <FoldButton
          name={tText.raw('text74b6abdf5969')}
          folded={!open}
          count={items.length}
          holdsOpen={false}
          tone="warning"
          onFold={(folded) => setOpen(!folded)}
        />
      </h3>
      <SidebarMenu data-agent-links="waits" className={cn('gap-px', !open && 'hidden')}>
        {shown.map((item) => {
          const href = needsYouHref(projectId, item);
          const from = item.bot_id ? bots.data?.find((bot) => bot.bot_id === item.bot_id) : undefined;
          const body = (
            <>
              <RowGlyph>
                {from ? <BotMarkTile bot={from} tile={18} /> : <SessionStatusMark status="needs-you" waitingOn={/^(review|cr):/.test(item.id) ? 'review' : 'answer'} />}
              </RowGlyph>
              {/* What to do first, then with what. */}
              <span className="min-w-0 flex-1 truncate">{t(`needs.${needsVerb(item.kind)}`, { title: item.title })}</span>
              <span className="text-muted-foreground shrink-0 text-xs tabular-nums">{relativeTime(item.created_at, locale)}</span>
            </>
          );
          return (
            <SidebarMenuItem key={item.id}>
              {href ? (
                <NeedsYouHoverCard projectId={projectId} item={item} href={href}>
                  <SidebarMenuButton asChild className="text-sidebar-foreground">
                    <Link href={href}>{body}</Link>
                  </SidebarMenuButton>
                </NeedsYouHoverCard>
              ) : (
                <div className="text-sidebar-foreground flex h-8 items-center gap-2 px-2 text-sm">{body}</div>
              )}
            </SidebarMenuItem>
          );
        })}
        {items.length > SECTION_ROWS ? (
          <SidebarMenuItem>
            <SidebarMenuButton className="text-muted-foreground hover:text-foreground text-xs" onClick={() => setExpanded((value) => !value)}>
              {tText.raw(expanded ? 'text94ea9b1d33a0' : 'textf5c9bd131486')}
            </SidebarMenuButton>
          </SidebarMenuItem>
        ) : null}
      </SidebarMenu>
      </section>
    </>
  );
}
