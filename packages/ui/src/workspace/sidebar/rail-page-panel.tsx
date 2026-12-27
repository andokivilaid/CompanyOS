'use client';

import type { Artifact, ArtifactKind, ProjectGoal } from '@kortix/sdk';
import { useArtifacts, useProjectApps, useProjectGoals } from '@kortix/sdk/react';
import { FunnelSimpleIcon, MagnifyingGlassIcon, PlusIcon } from '@phosphor-icons/react';
import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';

import { AppIcon } from '../../apps/app-icon';
import { appStatus, gridApps } from '../../apps/app-shared';
import { useTranslations } from '../../i18n';
import { HoverPrefetchLink } from '../../internal/components/hover-prefetch-link';
import { goalHref, goalIconState, GoalStatusIcon } from '../../internal/goals/goal-meta';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import { FadedScrollArea } from '../../primitives/faded-scroll-area';
import Hint from '../../primitives/hint';
import { InputGroupSearch, InputGroupSearchIcon, InputGroupSearchInput } from '../../primitives/input-group';
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from '../../primitives/sidebar';
import { KIND_GLYPH, artifactKindOf } from '../../primitives/kind-glyphs';
import { Skeleton } from '../../primitives/skeleton';
import { UiLink as Link, useUiPathname, useUiSearchParams } from '../../providers/ui-provider';
import { BotRailAgentFilter, BotRailPanel } from '../bots/bot-rail-panel';
import { BotRailActions } from '../bots/bot-sidebar-list';
import { ArtifactCreateMenu } from './footer/project-apps-nav';

/**
 * The rail pages whose items the panel lists, as it lists the sessions and the spaces (`sidebar_rail`).
 * Apps lists the Apps, Artifacts the slides, sheets and docs: two pages, two lists.
 */
export const RAIL_PANEL_PAGES = ['bots', 'apps', 'artifacts', 'goals'] as const;
export type RailPanelPage = (typeof RAIL_PANEL_PAGES)[number];

export function isRailPanelPage(value: string): value is RailPanelPage {
  return (RAIL_PANEL_PAGES as readonly string[]).includes(value);
}

/** The page's own URL, or null where the host does not offer it. */
export function railPanelHref(projectId: string, page: RailPanelPage): string | null {
  if (page === 'bots') return uiRoutes().bots?.(projectId) ?? null;
  if (page === 'artifacts') return uiRoutes().artifacts(projectId);
  return page === 'apps' ? uiRoutes().apps(projectId) : uiRoutes().goals(projectId);
}

/** The desktop tab strip is mounted (apps/web/src/features/desktop-tabs/desktop-tabs-gate.tsx). */
export function desktopTabsMounted(): boolean {
  return typeof document !== 'undefined' && document.documentElement.hasAttribute('data-kx-desktop-tabs-mounted');
}

const under = (pathname: string, href: string | null) => !!href && (pathname === href || pathname.startsWith(`${href}/`));

/**
 * The rail page the route is on: the panel shows its items there, and its
 * sidebar row and rail pin read as the current page.
 */
export function railPanelPageOf(projectId: string, pathname: string | null | undefined): RailPanelPage | null {
  if (!pathname) return null;
  return (
    RAIL_PANEL_PAGES.find((page) => {
      const href = railPanelHref(projectId, page);
      return !!href && under(pathname, href);
    }) ?? null
  );
}

/**
 * The panel's search field: both edges on the rows' edges (the panel's one
 * 8px inset). No negative top margin: the panel content clips
 * (`overflow-hidden`), and a pull-up cut the field's top border off.
 */
export const RAIL_SEARCH_CLASS = 'px-2';

/** Above this many items the list gets a search field. */
const SEARCH_THRESHOLD = 10;
const SKELETON_WIDTHS = ['w-36', 'w-28', 'w-40', 'w-24'];

/**
 * The panel's list for Bots, Apps, Artifacts or Goals: one sidebar row per
 * item, the open one marked, so these pages read like the sessions and the
 * spaces beside them. A long list gets a search field, fixed above the list:
 * only the list scrolls. Rows prefetch on hover only. Agents bring their own
 * panel (`BotRailPanel`): the Agents and what waits on the viewer.
 */
export function RailPagePanel({ projectId, page }: { projectId: string; page: RailPanelPage }) {
  if (page === 'bots') return <BotRailPanel projectId={projectId} />;
  // Keyed by page: a search typed in one list never filters the next one.
  return <RailItemsPanel key={page} projectId={projectId} page={page} />;
}

function RailItemsPanel({ projectId, page }: { projectId: string; page: Exclude<RailPanelPage, 'bots'> }) {
  const t = useTranslations('sidebar');
  const [query, setQuery] = useState('');
  const [searchable, setSearchable] = useState(false);
  const [onCount] = useState(() => (count: number) => setSearchable(count > SEARCH_THRESHOLD));
  const needle = query.trim().toLowerCase();
  const placeholder =
    page === 'apps' ? t('iconRail.searchApps') : page === 'artifacts' ? t('searchApps') : t('iconRail.searchGoals');
  return (
    <div className="flex h-full min-h-0 flex-col gap-2">
      {searchable ? (
        <div className={RAIL_SEARCH_CLASS}>
          <InputGroupSearch>
            <InputGroupSearchIcon>
              <MagnifyingGlassIcon />
            </InputGroupSearchIcon>
            <InputGroupSearchInput size="sm" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={placeholder} aria-label={placeholder} />
          </InputGroupSearch>
        </div>
      ) : null}
      <FadedScrollArea fadeColor="from-sidebar" rootClassName="min-h-0 flex-1" className="h-full min-h-0">
        <SidebarMenu className="gap-px">
          {page === 'apps' ? (
            <AppsList projectId={projectId} needle={needle} onCount={onCount} />
          ) : page === 'artifacts' ? (
            <ArtifactsList projectId={projectId} needle={needle} onCount={onCount} />
          ) : (
            <GoalsList projectId={projectId} needle={needle} onCount={onCount} />
          )}
        </SidebarMenu>
      </FadedScrollArea>
    </div>
  );
}

/**
 * The panel title row's actions for a page: create one (+, a ghost button). Apps opens New app,
 * Goals opens New goal on the Goals page, Artifacts the Create menu of the Artifacts page, after
 * its sort-and-filter menu. Each create shows only to a caller who may create there. The rail
 * button itself opens the page, so the row has no page link. Agents bring their own
 * (`BotRailActions`): the Agents filter, then New agent (+).
 */
export function RailPageActions({ projectId, page, label }: { projectId: string; page: RailPanelPage; label: string }) {
  if (page === 'bots') {
    return <BotRailActions projectId={projectId} leading={<BotRailAgentFilter projectId={projectId} />} allAgents={false} />;
  }
  return <RailItemActions projectId={projectId} page={page} label={label} />;
}

function RailItemActions({ projectId, page, label }: { projectId: string; page: Exclude<RailPanelPage, 'bots'>; label: string }) {
  const tApps = useTranslations('appsList');
  const tGoals = useTranslations('goals');
  const canStart = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_SESSION_START).allowed === true;
  const href = railPanelHref(projectId, page);
  if (!href) return null;

  const createLabel = page === 'apps' ? tApps('create') : tGoals('newGoal');
  const createHref =
    page === 'artifacts'
      ? null
      : page === 'apps'
        ? canStart
          ? `${uiRoutes().project(projectId)}/apps/new`
          : null
        : `${href}?new=1`;

  return (
    // `-mr-1.75` cancels the `icon` button's inset: the last glyph ends on the row's edge.
    <div className="-mr-1.75 flex shrink-0 items-center gap-1">
      {page === 'artifacts' ? <ArtifactViewMenu projectId={projectId} /> : null}
      {page === 'artifacts' ? <ArtifactCreateMenu projectId={projectId} href={href} header /> : null}
      {createHref ? (
        <Hint label={createLabel} side="bottom">
          <Button asChild variant="ghost" className="text-muted-foreground hover:text-foreground" size="icon">
            <Link href={createHref} prefetch={false} aria-label={createLabel}>
              <PlusIcon className="size-4" />
            </Link>
          </Button>
        </Hint>
      ) : null}
    </div>
  );
}

function Row({
  href,
  active,
  icon,
  noPanel = false,
  title,
  trailing,
  children,
}: {
  href: string;
  active: boolean;
  icon: ReactNode;
  /** Desktop with tabs: the link goes to its own tab, not into the open session's side panel (`ArtifactRow`'s rule). */
  noPanel?: boolean;
  /** Full text for the native tooltip: the row truncates long titles. */
  title?: string;
  /** A state at the row's end (an App's running dot). */
  trailing?: ReactNode;
  children: ReactNode;
}) {
  return (
    <SidebarMenuItem>
      <SidebarMenuButton asChild isActive={active} className="text-sidebar-foreground">
        <HoverPrefetchLink href={href} prefetch title={title} data-no-panel={noPanel ? '' : undefined}>
          <span className="flex size-4 shrink-0 items-center justify-center">{icon}</span>
          <span className="min-w-0 flex-1 truncate">{children}</span>
          {trailing}
        </HoverPrefetchLink>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

function LoadingRows() {
  return (
    <>
      {SKELETON_WIDTHS.map((width) => (
        <SidebarMenuItem key={width} className="flex h-8 items-center gap-2 px-2">
          <Skeleton className="size-4 shrink-0 rounded-md py-0 motion-reduce:animate-none" />
          <Skeleton className={cn('h-3 py-0 motion-reduce:animate-none', width)} />
        </SidebarMenuItem>
      ))}
    </>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <li className="text-muted-foreground px-2 py-1.5 text-sm">{children}</li>;
}

/** A list that failed to load says so and offers a retry, instead of reading as empty or loading forever. */
function LoadError({ onRetry }: { onRetry: () => void }) {
  const t = useTranslations('sidebar');
  return (
    <li className="space-y-1.5 px-2 py-1.5">
      <p className="text-muted-foreground text-sm">{t('iconRail.loadError')}</p>
      <Button variant="outline" onClick={onRetry}>
        {t('retry')}
      </Button>
    </li>
  );
}

type ListProps = { projectId: string; needle: string; onCount: (count: number) => void };

/** One artifact row: its type glyph and title, to its own page. */
function ArtifactItem({ artifact, artifactsHref, pathname }: { artifact: Artifact; artifactsHref: string; pathname: string | null }) {
  const to = `${artifactsHref}/${encodeURIComponent(artifact.artifact_id)}`;
  // The kind's own glyph (Slides, Sheet, Doc, PDF, Page, Canvas), as on the Artifacts page.
  const Glyph = KIND_GLYPH[artifactKindOf(artifact)];
  return (
    <Row href={to} active={pathname === to} noPanel={desktopTabsMounted()} title={artifact.title} icon={<Glyph className="size-4" />}>
      {artifact.title}
    </Row>
  );
}

/** The Apps (`gridApps`): each opens on the Apps page, with its running dot. */
function AppsList({ projectId, needle, onCount }: ListProps) {
  const t = useTranslations('sidebar.iconRail');
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const apps = useProjectApps(projectId);
  const canAdmin = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_APP_ADMIN).allowed === true;
  const open = useUiSearchParams()?.get('app');
  const href = uiRoutes().apps(projectId);
  const listed = apps.data ? gridApps(apps.data, canAdmin) : [];
  useCount(listed.length, onCount);
  if (!href) return null;
  if (apps.isLoading) return <LoadingRows />;
  if (apps.isError) return <LoadError onRetry={() => void apps.refetch()} />;
  const shown = needle ? listed.filter((app) => app.name.toLowerCase().includes(needle) || app.slug.includes(needle)) : listed;
  if (shown.length === 0) return <Empty>{needle ? t('noMatches') : t('noApps')}</Empty>;
  return (
    <>
      {shown.map((app) => {
        const status = appStatus(app, tI18nComplete);
        return (
          <Row
            key={app.app_id}
            href={`${href}?app=${encodeURIComponent(app.app_id)}`}
            active={open === app.app_id}
            title={app.name}
            icon={<AppIcon app={app} />}
            trailing={
              <>
                <span aria-hidden className={cn('size-1.5 shrink-0 rounded-full', status.dot)} />
                <span className="sr-only">{status.label}</span>
              </>
            }
          >
            {app.name}
          </Row>
        );
      })}
    </>
  );
}

/**
 * The Artifacts page's own list (`LibraryView`, under All): one request, and the same artifacts in
 * both. What an agent made for a review is in neither; the page's Review tab holds it.
 */
const PAGE_ARTIFACTS = { scope: 'all', limit: 200 } as const;

/** The project's slides, sheets and docs, newest first, each to its own page. */
function ArtifactsList({ projectId, needle, onCount }: ListProps) {
  const t = useTranslations('sidebar.iconRail');
  const pathname = useUiPathname();
  const artifacts = useArtifacts(projectId, PAGE_ARTIFACTS);
  const artifactsHref = uiRoutes().artifacts(projectId);
  const view = useArtifactView();
  const docs = artifacts.data ?? [];
  useCount(docs.length, onCount);
  if (!artifactsHref) return null;
  if (artifacts.isLoading) return <LoadingRows />;
  if (artifacts.isError) return <LoadError onRetry={() => void artifacts.refetch()} />;
  const shown = sortArtifacts(
    docs.filter(
      (artifact) =>
        (view.kind === 'all' || artifactKindOf(artifact) === view.kind) &&
        (!needle || artifact.title.toLowerCase().includes(needle)),
    ),
    view.sort,
  );
  const filtered = !!needle || view.kind !== 'all';
  if (shown.length === 0) return <Empty>{filtered ? t('noMatches') : t('appsEmpty')}</Empty>;
  return (
    <>
      {shown.map((artifact) => (
        <ArtifactItem key={artifact.artifact_id} artifact={artifact} artifactsHref={artifactsHref} pathname={pathname} />
      ))}
    </>
  );
}

function GoalsList({ projectId, needle, onCount }: ListProps) {
  const t = useTranslations('sidebar.iconRail');
  const pathname = useUiPathname();
  const goals = useProjectGoals(projectId);
  useCount(goals.data?.length ?? 0, onCount);
  if (!goals.data && goals.isError) return <LoadError onRetry={() => void goals.refetch()} />;
  if (!goals.data) return <LoadingRows />;
  const shown = needle ? goals.data.filter((goal) => goal.record.title.toLowerCase().includes(needle)) : goals.data;
  if (shown.length === 0) return <Empty>{needle ? t('noMatches') : t('goalsEmpty')}</Empty>;
  return (
    <>
      {shown.map((goal: ProjectGoal) => {
        const to = goalHref(projectId, goal);
        if (!to) return null;
        return (
          <Row key={goal.goalId} href={to} active={!!pathname && (pathname === to || pathname.startsWith(`${to}/`))} title={goal.record.title} icon={<GoalStatusIcon state={goalIconState(goal)} />}>
            {goal.record.title}
          </Row>
        );
      })}
    </>
  );
}

/** Reports the list's full size to the panel, which shows the search field past `SEARCH_THRESHOLD`. */
function useCount(count: number, onCount: (count: number) => void) {
  useEffect(() => onCount(count), [count, onCount]);
}

type ArtifactSort = 'updated' | 'created' | 'name';
type ArtifactView = { sort: ArtifactSort; kind: ArtifactKind | 'all' };

const ARTIFACT_SORTS: readonly ArtifactSort[] = ['updated', 'created', 'name'];
const ARTIFACT_KINDS: readonly ArtifactKind[] = ['slides', 'sheet', 'doc', 'pdf', 'page', 'canvas'];
const DEFAULT_ARTIFACT_VIEW: ArtifactView = { sort: 'updated', kind: 'all' };
const ARTIFACT_VIEW_KEY = 'kortix:rail-artifacts-view:v1';

// One view per browser, shared by the panel's title-row menu and its list; kept in localStorage.
let artifactView: ArtifactView | null = null;
const artifactViewListeners = new Set<() => void>();

function readArtifactView(): ArtifactView {
  if (artifactView) return artifactView;
  artifactView = DEFAULT_ARTIFACT_VIEW;
  try {
    const raw = JSON.parse(globalThis.localStorage?.getItem(ARTIFACT_VIEW_KEY) ?? 'null') as Partial<ArtifactView> | null;
    artifactView = {
      sort: raw?.sort && ARTIFACT_SORTS.includes(raw.sort) ? raw.sort : 'updated',
      kind: raw?.kind && ARTIFACT_KINDS.includes(raw.kind as ArtifactKind) ? raw.kind : 'all',
    };
  } catch {
    // Unreadable storage: the default view.
  }
  return artifactView;
}

function setArtifactView(next: Partial<ArtifactView>) {
  artifactView = { ...readArtifactView(), ...next };
  try {
    globalThis.localStorage?.setItem(ARTIFACT_VIEW_KEY, JSON.stringify(artifactView));
  } catch {
    // Storage full or blocked: the view still applies until reload.
  }
  for (const listener of artifactViewListeners) listener();
}

function subscribeArtifactView(listener: () => void) {
  artifactViewListeners.add(listener);
  return () => void artifactViewListeners.delete(listener);
}

function useArtifactView(): ArtifactView {
  return useSyncExternalStore(subscribeArtifactView, readArtifactView, () => DEFAULT_ARTIFACT_VIEW);
}

function sortArtifacts(list: Artifact[], sort: ArtifactSort): Artifact[] {
  const sorted = [...list];
  if (sort === 'name') sorted.sort((a, b) => a.title.localeCompare(b.title));
  else {
    const key = sort === 'created' ? 'created_at' : 'updated_at';
    sorted.sort((a, b) => Date.parse(b[key]) - Date.parse(a[key]));
  }
  return sorted;
}

/** Sort and filter the Artifacts panel in one menu: the order, then the kinds the workspace has. */
function ArtifactViewMenu({ projectId }: { projectId: string }) {
  const t = useTranslations('sidebar.iconRail');
  const tKind = useTranslations('appsList.kind');
  const view = useArtifactView();
  const artifacts = useArtifacts(projectId, PAGE_ARTIFACTS);
  const present = new Set((artifacts.data ?? []).map(artifactKindOf));
  const kinds = ARTIFACT_KINDS.filter((kind) => present.has(kind) || view.kind === kind);
  const label = t('sortFilter');
  const sortLabel: Record<ArtifactSort, string> = { updated: t('sortUpdated'), created: t('sortCreated'), name: t('sortName') };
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
              'text-muted-foreground hover:text-foreground data-[state=open]:bg-sidebar-accent data-[state=open]:text-foreground relative',
              view.kind !== 'all' && 'text-foreground',
            )}
          >
            <FunnelSimpleIcon className="size-4" weight={view.kind !== 'all' ? 'fill' : 'regular'} />
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent side="bottom" align="end" className="min-w-48">
        <DropdownMenuLabel>{t('sortHeading')}</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={view.sort} onValueChange={(sort) => setArtifactView({ sort: sort as ArtifactSort })}>
          {ARTIFACT_SORTS.map((sort) => (
            <DropdownMenuRadioItem key={sort} value={sort}>
              {sortLabel[sort]}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        {kinds.length > 1 || view.kind !== 'all' ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>{t('kindHeading')}</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={view.kind} onValueChange={(kind) => setArtifactView({ kind: kind as ArtifactView['kind'] })}>
              <DropdownMenuRadioItem value="all">{t('kindAll')}</DropdownMenuRadioItem>
              {kinds.map((kind) => {
                const Glyph = KIND_GLYPH[kind];
                return (
                  <DropdownMenuRadioItem key={kind} value={kind}>
                    <Glyph className="size-4" />
                    {tKind(kind)}
                  </DropdownMenuRadioItem>
                );
              })}
            </DropdownMenuRadioGroup>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
