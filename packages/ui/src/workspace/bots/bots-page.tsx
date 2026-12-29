'use client';

import type { Bot, BotRun } from '@kortix/sdk';
import { useAllBotRuns, useBots, useFeatureFlag, useNeedsYou } from '@kortix/sdk/react';
import { PlusIcon } from '@phosphor-icons/react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';

import { CatalogNoMatch } from '../../customize/shared/catalog/catalog-empty-state';
import { FeatureGateScreen } from '../../customize/shared/feature-gate-screen';
import { useLocale, useTranslations } from '../../i18n';
import { useIsMobile } from '../../internal/hooks';
import { relativeTime } from '../../internal/lib/relative-time';
import { SidebarToggle } from '../../internal/layout/sidebar-toggle';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { CountBadge } from '../../primitives/count-badge';
import { EmptyState } from '../../primitives/empty-state';
import { ErrorState } from '../../primitives/error-state';
import { ExpandableSearch } from '../../primitives/expandable-search';
import { InlineMeta } from '../../primitives/inline-meta';
import { useLoadReveal } from '../../primitives/load-reveal';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '../../primitives/resizable';
import { useOptionalSidebar } from '../../primitives/sidebar';
import { UiLink as Link, useUiRouter } from '../../providers/ui-provider';
import { SessionStatusMark } from '../../session/list/session-status-mark';
import { BotHomeCard } from './bot-home-card';
import { needsYouHref } from './bot-needs-you-section';
import { BOTS_HOME_GRID, BOTS_HOME_HEADER, BOTS_HOME_PAGE as HOME_PAGE, BotsGridSkeleton } from './bots-home-skeleton';
import {
  botMatches,
  botsInTab,
  groupRunsByBot,
  sidebarListsBots,
  botRowSignal,
} from './bot-nav-model';
import { BotRailActions, BotSidebarList } from './bot-sidebar-list';
import { BotLoadingShell } from './bot-chat-skeleton';
import { PixelMarkTile } from '../../internal/components/bot-mark';
import { BOT_TEMPLATES, botTemplateMarkSlug } from './bot-templates';

const BotView = lazy(() => import('./bot-view').then((m) => ({ default: m.BotView })));

const QuickAgentDialog = lazy(() =>
  import('../../customize/agents/quick-agent-dialog').then((m) => ({ default: m.QuickAgentDialog })),
);

const EMPTY_RUNS: BotRun[] = [];

/**
 * `/workspaces/<id>/agent[/<botId>]` (flag `kortix_v2_ux`). A Bot is a primary
 * agent the person chats with one to one; it does the work in the
 * background and brings back the result.
 *
 * `/agent`: the Agents page, one grid of Agent cards. `/agent/<botId>`:
 * the Bot's chat, alone: the sidebar lists the Bots (the plain sidebar under
 * its Bots row, the icon rail in its Bots panel). Only the agent rail, which
 * takes over the sidebar, leaves the page its own resizable Bots column, the
 * same `BotSidebarList`. Below `md` the chat stands alone.
 */
export function BotsPage({ projectId, botId = null }: { projectId: string; botId?: string | null }) {
  const t = useTranslations('botPage');
  const flag = useFeatureFlag(projectId, 'kortix_v2_ux');
  const agentRailFlag = useFeatureFlag(projectId, 'agent_rail').enabled;
  const isMobile = useIsMobile();
  // Archived Bots come too: the API adds only the ones the viewer can configure (and so unarchive).
  const bots = useBots(flag.enabled ? projectId : null, { archived: true });
  const [creating, setCreating] = useState(false);
  const startCreating = useCallback(() => setCreating(true), []);
  const activeBots = useMemo(
    () => (bots.data ?? []).filter((bot) => !bot.archived_at),
    [bots.data],
  );
  // With the flag off, an Agent's address (`/agent/<slug>`, also an old Customize link) opens its settings page.
  const router = useUiRouter();
  const settingsHref = !flag.isLoading && !flag.enabled && botId ? uiRoutes().admin(projectId, `agents/${encodeURIComponent(botId)}`) : null;
  useEffect(() => {
    if (settingsHref) router.replace(settingsHref);
  }, [settingsHref, router]);

  // While the flag loads, the page's own shell: the header and the one spinner, never a blank page.
  if (flag.isLoading) {
    return (
      <div className="bg-background flex h-svh max-h-svh min-h-0 flex-1 flex-col overflow-clip">
        {botId ? (
          <BotLoadingShell />
        ) : (
          <BotsHome
            projectId={projectId}
            live={false}
            bots={[]}
            loading
            error={false}
            onRetry={() => {}}
            onCreate={() => {}}
          />
        )}
      </div>
    );
  }
  if (settingsHref) {
    return (
      <div className="bg-background flex h-svh max-h-svh min-h-0 flex-1 flex-col overflow-clip">
        <BotLoadingShell />
      </div>
    );
  }
  if (!flag.enabled) {
    return <FeatureGateScreen featureKey="kortix_v2_ux" featureName={t('title')} description={t('description')} />;
  }

  const dialog = creating ? (
    <Suspense fallback={null}>
      <QuickAgentDialog projectId={projectId} open={creating} onOpenChange={setCreating} />
    </Suspense>
  ) : null;

  if (!botId) {
    return (
      <div className="bg-background flex h-svh max-h-svh min-h-0 flex-1 flex-col overflow-clip">
        <BotsHome
          projectId={projectId}
          live
          bots={activeBots}
          loading={bots.isLoading}
          error={bots.isError}
          onRetry={() => void bots.refetch()}
          onCreate={startCreating}
        />
        {dialog}
      </div>
    );
  }

  const chat = (
    <Suspense fallback={<BotLoadingShell />}>
      <BotView key={botId} projectId={projectId} botId={botId} />
    </Suspense>
  );

  // The sidebar lists the Bots (the plain sidebar or the icon rail's panel): no
  // second column here. Only with the agent rail, whose panel shows an agent,
  // do the Bots column and the chat share one resizable group; the width is
  // saved per browser (`autoSaveId`). Below `md` the chat stands alone, its header links back.
  if (isMobile || sidebarListsBots({ agentRail: agentRailFlag, mobile: isMobile })) {
    return (
      <div className="bg-background flex h-svh max-h-svh min-h-0 flex-1 overflow-clip">
        <div className="flex min-w-0 flex-1 flex-col">
          {chat}
        </div>
        {dialog}
      </div>
    );
  }
  return (
    <div className="bg-background flex h-svh max-h-svh min-h-0 flex-1 overflow-clip">
      <ResizablePanelGroup direction="horizontal" autoSaveId="kortix:bots-column-split" className="min-h-0 flex-1">
        <ResizablePanel id="bots-column" order={1} minSize={15} maxSize={35} defaultSize={22} className="flex min-w-0 flex-col">
          <BotsColumnHeader projectId={projectId} onCreate={() => startCreating()} />
          {/* `px-1` plus the row's `pl-2`: each mark starts on the header's 11px edge. */}
          <nav aria-label={t('title')} className="min-h-0 flex-1 px-1 py-2">
            <BotSidebarList projectId={projectId} />
          </nav>
        </ResizablePanel>
        <ResizableHandle className="w-0 border-l after:absolute after:inset-y-0 after:-left-1.5 after:w-3" />
        <ResizablePanel id="bots-chat" order={2} minSize={40} className="flex min-w-0 flex-col">
          {chat}
        </ResizablePanel>
      </ResizablePanelGroup>
      {dialog}
    </div>
  );
}

/**
 * The Bots column's title row, beside the Bot's own header: the same classes
 * as `BotHeader` in bot-view.tsx (`kx-titlebar-row`, `px-2`, an inner `h-10`
 * row with `px-1`), so the two rows are one height on the web and in the
 * desktop title band, and their bottom borders form one line. The sidebar
 * opener, the title, then New Bot and All bots.
 */
function BotsColumnHeader({ projectId, onCreate }: { projectId: string; onCreate: () => void }) {
  const t = useTranslations('botPage');
  const sidebar = useOptionalSidebar();
  return (
    <div
      className="kx-titlebar-row kx-capability-titlebar border-border relative flex shrink-0 items-center gap-2 border-b px-2"
      data-sidebar-collapsed={sidebar?.state === 'collapsed' || undefined}
    >
      <div className="kx-titlebar-tabs flex h-12 min-w-0 flex-1 items-center gap-1.5 px-1">
        <SidebarToggle />
        <h2 className="text-foreground min-w-0 flex-1 truncate text-sm font-medium">{t('title')}</h2>
        <BotRailActions projectId={projectId} onCreate={onCreate} />
      </div>
    </div>
  );
}

/**
 * `/agent` with no Bot open: the Agents page, in the shape of the Artifacts
 * page. No header bar: the sidebar opener floats in the top corner while the
 * sidebar is hidden. One row holds the page heading on the left, search and
 * New agent (the one filled button) on the right. Then one grid with every
 * Agent the caller may use, My Kortix and their own first (`botsInTab` order),
 * with no Personal or Team split.
 * `live`: false while the flag loads, so no read starts before the flag says yes.
 */
function BotsHome({
  projectId,
  live,
  bots,
  loading,
  error,
  onRetry,
  onCreate,
}: {
  projectId: string;
  live: boolean;
  bots: Bot[];
  loading: boolean;
  error: boolean;
  onRetry: () => void;
  onCreate: () => void;
}) {
  const t = useTranslations('botPage');
  const tHome = useTranslations('bots.home');
  const ready = live && !loading && !error;
  const runs = useAllBotRuns(ready ? projectId : null);
  const [query, setQuery] = useState('');
  const reveal = useLoadReveal(!live || loading);

  // Who needs the person first, then who works, then the rest in their usual order.
  const all = useMemo(() => [...botsInTab(bots, 'personal'), ...botsInTab(bots, 'team')].sort((a, b) => homeRank(a) - homeRank(b)), [bots]);
  const needle = query.trim().toLowerCase();
  const shown = useMemo(() => (needle ? all.filter((bot) => botMatches(bot, needle)) : all), [all, needle]);
  const tasksByBot = useMemo(() => {
    const map = new Map<string, number>();
    for (const group of groupRunsByBot(runs.data ?? EMPTY_RUNS)) map.set(group.botId, group.runs.length);
    return map;
  }, [runs.data]);

  let body: ReactNode;
  if (!live || loading) {
    body = (
      <div aria-busy>
        <BotsGridSkeleton />
      </div>
    );
  } else if (error) {
    body = (
      <ErrorState
        size="sm"
        className="py-16"
        title={t('home.loadFailed')}
        description={t('home.loadFailedDescription')}
        action={
          <Button variant="outline" onClick={onRetry}>
            {t('tryAgain')}
          </Button>
        }
      />
    );
  } else if (all.length === 0) {
    body = <EmptyState size="sm" media={<BotFacesArt />} title={t('title')} description={t('description')} />;
  } else if (shown.length === 0) {
    body = <CatalogNoMatch query={query} />;
  } else {
    body = (
      <div className={BOTS_HOME_GRID}>
        {shown.map((bot) => (
          <BotHomeCard key={bot.bot_id} projectId={projectId} bot={bot} tasks={tasksByBot.get(bot.bot_id) ?? 0} />
        ))}
      </div>
    );
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {/* No header bar: the opener shows only while the sidebar is hidden. */}
      <div className="absolute start-3.5 top-1.5 z-20">
        <SidebarToggle />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className={cn(HOME_PAGE, BOTS_HOME_HEADER)}>
          <h1 className="text-foreground min-w-0 flex-1 truncate text-2xl font-medium tracking-tight">{t('title')}</h1>
          {/* While the list loads, Search and New agent hold their place (hidden), so the row does not move. */}
          <div aria-hidden={!ready || undefined} className={cn('flex shrink-0 items-center gap-1', !ready && 'invisible')}>
            <ExpandableSearch value={query} onValueChange={setQuery} label={t('home.search')} size="sm" buttonVariant="ghost" className="w-40 sm:w-56" />
            <Button className="gap-1.5" disabled={!ready} onClick={() => onCreate()}>
              <PlusIcon />
              {tHome('createBot')}
            </Button>
          </div>
        </div>
        {/* One element from the first load on: a search or a refetch keeps it, so the fade runs once. */}
        <div className={cn(HOME_PAGE, '@container/agents pt-6 pb-20')}>
          <div className={reveal}>{body}</div>
          {/* Under the Agents: what waits on the caller. Hidden while a search narrows the grid. */}
          {ready && !needle ? <BotsNeedsYou projectId={projectId} bots={all} /> : null}
        </div>
      </div>
    </div>
  );
}

/** The Agents page's order: needs you, working, everything else. */
const homeRank = (bot: Bot) => {
  const signal = botRowSignal(bot);
  return signal === 'needs_you' ? 0 : (bot.working_count ?? 0) > 0 || bot.status === 'working' ? 1 : 2;
};

/** Needs you rows shown before "Show more". */
const NEEDS_YOU_ROWS = 5;

/**
 * What waits on the caller, across every Agent, under the grid: the session
 * list's row (the status mark and a one-line title), then the Agent and the
 * age. A row opens the place that answers it. Nothing waiting: no section.
 */
function BotsNeedsYou({ projectId, bots }: { projectId: string; bots: Bot[] }) {
  const tText = useTranslations('hardcodedUi.i18nComplete');
  const locale = useLocale();
  const feed = useNeedsYou(projectId);
  const [expanded, setExpanded] = useState(false);
  const names = useMemo(() => new Map(bots.map((bot) => [bot.bot_id, bot.name])), [bots]);
  const items = feed.data?.items ?? [];
  if (items.length === 0) return null;
  const shown = expanded ? items : items.slice(0, NEEDS_YOU_ROWS);
  return (
    <section className="mt-12">
      <h2 className="text-muted-foreground flex items-center gap-1.5 text-sm font-normal">
        {tText.raw('text74b6abdf5969')}
        <CountBadge count={items.length} />
      </h2>
      {/* `-mx-2`: the row's hover fill bleeds, so its mark sits on the grid's left edge. */}
      <ul className="-mx-2 mt-2 flex flex-col gap-px">
        {shown.map((item) => {
          const href = needsYouHref(projectId, item);
          const from = (item.bot_id ? names.get(item.bot_id) : null) ?? item.agent_name;
          const body = (
            <>
              <span className="flex size-4 shrink-0 items-center justify-center">
                <SessionStatusMark status="needs-you" waitingOn={/^(review|cr):/.test(item.id) ? 'review' : 'answer'} />
              </span>
              <span className="text-foreground min-w-0 flex-1 truncate">{item.title}</span>
              <InlineMeta className="shrink-0 flex-nowrap tabular-nums">
                {from ? <span>{from}</span> : null}
                <span>{relativeTime(item.created_at, locale)}</span>
              </InlineMeta>
            </>
          );
          const row = 'flex h-9 items-center gap-2 rounded-lg px-2 text-sm';
          return (
            <li key={item.id}>
              {href ? (
                <Link
                  href={href}
                  title={item.title}
                  className={cn(row, 'hover:bg-hover focus-visible:ring-ring duration-fast transition-colors outline-none focus-visible:ring-2')}
                >
                  {body}
                </Link>
              ) : (
                <div className={row}>{body}</div>
              )}
            </li>
          );
        })}
      </ul>
      {items.length > NEEDS_YOU_ROWS ? (
        <Button variant="ghost" className="text-muted-foreground mt-1 -ml-2" onClick={() => setExpanded((value) => !value)}>
          {tText.raw(expanded ? 'text94ea9b1d33a0' : 'textf5c9bd131486')}
        </Button>
      ) : null}
    </section>
  );
}

/** The faces of three templates, the largest in the middle: the empty Bots tab's art, in pixel marks. */
const FACES = [
  { index: 3, size: 14, tile: 28 },
  { index: 0, size: 28, tile: 40 },
  { index: 9, size: 14, tile: 28 },
] as const;

function BotFacesArt() {
  return (
    <span aria-hidden className="flex items-center gap-1.5">
      {FACES.map(({ index, size, tile }) => {
        const face = BOT_TEMPLATES[index % BOT_TEMPLATES.length];
        return face ? <PixelMarkTile key={index} slug={botTemplateMarkSlug(face)} size={size} tile={tile} /> : null;
      })}
    </span>
  );
}
