'use client';

import type { NeedsYouItem } from '@kortix/sdk';
import { useBots, useNeedsYou } from '@kortix/sdk/react';
import { GitPullRequestIcon } from '@phosphor-icons/react';
import { useState, useSyncExternalStore } from 'react';

import { useTranslations } from '../../i18n';
import { AgentMark } from '../../internal/components/agent-mark';
import { BotMarkTile } from '../../internal/components/bot-mark';
import { isReviewNeed, useReviewNeeds } from '../../internal/hooks/use-review-session-summary';
import { useCapabilityAccess } from '../../internal/layout/project-settings-nav';
import { CountBadge } from '../../primitives/count-badge';
import { SidebarGroup, SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebar } from '../../primitives/sidebar';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../primitives/tabs';
import { UiLink as Link } from '../../providers/ui-provider';
import { needsYouHref } from '../bots/bot-needs-you-section';
import { ProjectBotsNavItem } from './footer/project-bots-nav';
import { ProjectReviewNavItem } from './footer/project-review-nav';
import { ProjectNavItem } from './project-nav-items';
import { ProjectSessionList } from './project-session-list';

export type SpacesTab = 'agents' | 'files' | 'review';

const TAB_KEY = 'kortix:sidebar_spaces_tab';
const tabListeners = new Set<() => void>();
function subscribeTab(listener: () => void) {
  tabListeners.add(listener);
  return () => tabListeners.delete(listener);
}
function readTab(): SpacesTab {
  try {
    const value = window.localStorage.getItem(TAB_KEY);
    return value === 'files' || value === 'review' ? value : 'agents';
  } catch {
    return 'agents';
  }
}
function writeTab(tab: SpacesTab) {
  try {
    if (tab === 'agents') window.localStorage.removeItem(TAB_KEY);
    else window.localStorage.setItem(TAB_KEY, tab);
  } catch {
    // Storage off (private mode): the tab lasts until the next load.
  }
  tabListeners.forEach((listener) => listener());
}

/** The compact Agent row's mark geometry (`BotSidebarRow compact`): an 18px tile on the 1rem icon lane. */
const ROW_MARK = '-mx-px size-[calc(var(--spacing)*4+2px)]!';

/**
 * The Spaces sidebar (`?sidebar_spaces=1`, `kortix_v2_ux` on): one tab strip,
 * Agents · Files · Review, swaps what the sidebar lists. Agents is the Agents
 * block and the sessions under it, as the sidebar draws them today. Files is
 * Drive, Artifacts, Apps, Goals and Memory (each row keeps its own gate).
 * Review is the Review page, then what waits on the person. The tab lasts
 * across loads (`kortix:sidebar_spaces_tab`).
 */
export function SidebarSpaces({ projectId }: { projectId: string }) {
  const t = useTranslations('sidebar');
  const tRail = useTranslations('sidebar.iconRail');
  const access = useCapabilityAccess(projectId);
  const review = access.settled && access.tabs.includes('review');
  // The tab is React state, seeded from storage (hydration-safe); storage only remembers it, best effort.
  const stored = useSyncExternalStore(subscribeTab, readTab, () => 'agents' as const);
  const [chosen, setChosen] = useState<SpacesTab | null>(null);
  const current = chosen ?? stored;
  const tab: SpacesTab = current === 'review' && !review ? 'agents' : current;
  const selectTab = (next: SpacesTab) => {
    setChosen(next);
    writeTab(next);
  };
  // The one count every Review surface shows, not the length of the first page.
  const reviewCount = useReviewNeeds(review ? projectId : '').total;

  return (
    <Tabs value={tab} onValueChange={(value) => selectTab(value as SpacesTab)} className="min-h-0 flex-1 gap-0">
      <div className="px-2">
        <TabsList
          type="underline"
          underlineSize="md"
          aria-label={t('spacesTabs.label')}
          className="border-sidebar-border w-full justify-start gap-4 px-2"
        >
          <TabsTrigger value="agents" className="flex-none px-0">
            {tRail('bot')}
          </TabsTrigger>
          <TabsTrigger value="files" className="flex-none px-0">
            {t('files')}
          </TabsTrigger>
          {review ? (
            <TabsTrigger value="review" className="flex-none gap-1.5 px-0">
              {t('review')}
              {reviewCount > 0 ? <CountBadge count={reviewCount} tone="waiting" /> : null}
            </TabsTrigger>
          ) : null}
        </TabsList>
      </div>
      <TabsContent value="agents" className="flex min-h-0 flex-col pt-2">
        {/* Many Agents scroll in their own block: the session list below keeps at least 40% of the column. */}
        <SidebarGroup className="max-h-3/5 shrink-0 overflow-y-auto py-0 [scrollbar-width:none]">
          <SidebarMenu className="gap-0.5">
            <ProjectBotsNavItem projectId={projectId} headless />
          </SidebarMenu>
        </SidebarGroup>
        <SidebarGroup className="min-h-0 flex-1 flex-col py-0">
          <ProjectSessionList projectId={projectId} />
        </SidebarGroup>
      </TabsContent>
      <TabsContent value="files" className="min-h-0 overflow-y-auto pt-2 [scrollbar-width:none]">
        <SidebarGroup className="py-0">
          <SidebarMenu>
            <ProjectNavItem id="files" projectId={projectId} />
            <ProjectNavItem id="artifacts" projectId={projectId} />
            <ProjectNavItem id="apps" projectId={projectId} />
            <ProjectNavItem id="goals" projectId={projectId} />
          </SidebarMenu>
        </SidebarGroup>
      </TabsContent>
      {review ? (
        <TabsContent value="review" className="min-h-0 overflow-y-auto pt-2 [scrollbar-width:none]">
          <SidebarGroup className="py-0">
            <SidebarMenu>
              {/* The tab already counts what waits: the page row carries no badge. */}
              <ProjectReviewNavItem projectId={projectId} bare />
              <NeedsYouRows projectId={projectId} />
            </SidebarMenu>
          </SidebarGroup>
        </TabsContent>
      ) : null}
    </Tabs>
  );
}

/** What waits on the person (`useNeedsYou`): the Agent's mark and one line each, linking to the item. */
function NeedsYouRows({ projectId }: { projectId: string }) {
  const t = useTranslations('sidebar');
  const tRail = useTranslations('sidebar.iconRail');
  const { isMobile, setOpenMobile } = useSidebar();
  const tPage = useTranslations('hardcodedUi.reviewPage');
  const feed = useNeedsYou(projectId);
  const { incomplete } = useReviewNeeds(projectId);
  // The Agents block's cache entry: no request of its own.
  const bots = useBots(projectId, { archived: true }).data ?? [];

  if (feed.isLoading) return null;
  if (feed.isError) return <QuietLine>{tRail('loadError')}</QuietLine>;
  // Goals and tasks have their own pages; the count beside this list leaves them out too.
  const items = (feed.data?.items ?? []).filter(isReviewNeed);
  if (items.length === 0) return <QuietLine>{incomplete ? tPage('incomplete.title') : t('spacesTabs.reviewEmpty')}</QuietLine>;
  return (
    <>
      {items.map((item) => {
        const href = needsYouHref(projectId, item);
        if (!href) return null;
        return (
          <SidebarMenuItem key={item.id}>
            <SidebarMenuButton
              asChild
              tooltip={item.title}
              className="text-sidebar-foreground gap-2 [&_[data-slot=agent-mark]>svg]:size-auto!"
            >
              <Link
                href={href}
                prefetch={false}
                onClick={() => {
                  if (isMobile) setOpenMobile(false);
                }}
              >
                <NeedsYouMark item={item} bots={bots} />
                <span className="min-w-0 flex-1 truncate">{item.title}</span>
              </Link>
            </SidebarMenuButton>
          </SidebarMenuItem>
        );
      })}
    </>
  );
}

function NeedsYouMark({
  item,
  bots,
}: {
  item: NeedsYouItem;
  bots: readonly { bot_id: string; color?: string | null; builtin?: boolean }[];
}) {
  const bot = item.bot_id ? bots.find((candidate) => candidate.bot_id === item.bot_id) : undefined;
  if (bot) return <BotMarkTile bot={bot} tile={18} className={ROW_MARK} />;
  if (item.agent_name) return <AgentMark slug={item.agent_name} tile={18} hint={false} className={ROW_MARK} />;
  return <GitPullRequestIcon />;
}

function QuietLine({ children }: { children: string }) {
  return (
    <li className="text-muted-foreground flex h-8 items-center gap-2 px-2 text-sm">
      {/* The empty lane keeps the line on the row labels' x. */}
      <span aria-hidden className="w-4 shrink-0" />
      <span className="min-w-0 truncate">{children}</span>
    </li>
  );
}
