'use client';

import type { ProjectSessionGroup } from '@kortix/sdk';
import { useFeatureFlag, useWorkspaceSessionGroups } from '@kortix/sdk/react';
import {
  DotsThreeIcon,
  LockSimpleIcon,
  MagnifyingGlassIcon,
  PlusIcon,
  StackIcon,
  UsersIcon,
  UsersThreeIcon,
} from '@phosphor-icons/react';
import { formatDistanceToNowStrict } from 'date-fns';
import { useState, type ReactNode } from 'react';

import { FeatureGateScreen } from '../../customize/shared/feature-gate-screen';
import { useLocale, useTranslations } from '../../i18n';
import { SidebarToggle } from '../../internal/layout/sidebar-toggle';
import { agoLocale } from '../../internal/lib/relative-time';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { EmptyArt } from '../../primitives/empty-art';
import { EmptyState } from '../../primitives/empty-state';
import { ErrorState } from '../../primitives/error-state';
import { ExpandableSearch } from '../../primitives/expandable-search';
import { Skeleton } from '../../primitives/skeleton';
import { SortMenu, useStoredSort } from '../../primitives/sort-menu';
import { Tabs, TabsList, TabsTrigger } from '../../primitives/tabs';
import { UiLink as Link, useUiRouter, useUiViewerId } from '../../providers/ui-provider';
import { SpaceSettingsMenu } from './space-detail-page';
import { SpaceFormModal } from './space-form-modal';
import { SPACE_SETTINGS_PARAM } from './space-settings-modal';
import { SpaceIconBare } from './space-icon';
import { spaceAudience, spaceParticipants } from './space-people';
import { SessionParticipantStack } from '../../session/participants/session-participants';

type SpaceSort = 'activity' | 'name' | 'created';
const SORTS: SpaceSort[] = ['activity', 'name', 'created'];
const SORT_STORAGE_KEY = 'kortix:spaces-sort';
const SKELETON_KEYS = ['a', 'b', 'c', 'd', 'e'];
type SpaceScope = 'all' | 'mine' | 'shared';
const SCOPES: SpaceScope[] = ['all', 'mine', 'shared'];
/** The Artifacts page's column: one centred width for the title, the toolbar and the list. */
const PAGE = 'mx-auto w-full max-w-5xl px-4 md:px-10';

/**
 * The workspace's Spaces (flag `session_groups`), laid out like the Artifacts page:
 * a large title, a sticky toolbar (All / Yours / Shared with you, search, sort,
 * New space), then one list of one-line rows.
 */
export function SpacesPage({ projectId }: { projectId: string }) {
  const t = useTranslations('sessionSpaces');
  const flag = useFeatureFlag(projectId, 'session_groups');
  const groups = useWorkspaceSessionGroups(flag.enabled ? projectId : null);
  const viewerId = useUiViewerId();
  const router = useUiRouter();
  const [search, setSearch] = useState('');
  const [sort, setSort] = useStoredSort<SpaceSort>(SORT_STORAGE_KEY, SORTS, 'activity');
  const [creating, setCreating] = useState(false);
  const [scope, setScope] = useState<SpaceScope>('all');
  const [stuck, setStuck] = useState(false);

  if (flag.isLoading) return null;
  if (!flag.enabled) {
    return <FeatureGateScreen featureKey="session_groups" featureName={t('title')} description={t('gateDescription')} />;
  }

  const spaces = groups.data ?? [];
  const query = search.trim().toLowerCase();
  const shown = sortSpaces(
    query
      ? spaces.filter(
          (space) => space.name.toLowerCase().includes(query) || (space.description ?? '').toLowerCase().includes(query),
        )
      : spaces,
    sort,
  );
  // Without a known viewer every space counts as theirs.
  const isMine = (space: ProjectSessionGroup) => !viewerId || space.created_by === viewerId;
  const inScope = shown.filter((space) => (scope === 'all' ? true : scope === 'mine' ? isMine(space) : !isMine(space)));
  const open = (space: ProjectSessionGroup) => {
    const href = uiRoutes().sessionSpace?.(projectId, space.group_id);
    if (href) router.push(href);
  };
  // Space settings open on the space page, which owns the Drive explorer its Files pane needs.
  const openSettings = (space: ProjectSessionGroup) => {
    const href = uiRoutes().sessionSpace?.(projectId, space.group_id);
    if (href) router.push(`${href}?${SPACE_SETTINGS_PARAM}=general`);
  };
  const sortLabel = { activity: t('sortActivity'), name: t('sortName'), created: t('sortCreated') };
  const scopeLabel = { all: t('scopeAll'), mine: t('yourSpaces'), shared: t('sharedWithYou') };

  let body: ReactNode;
  if (groups.isLoading) {
    body = (
      <ul aria-hidden className="space-y-1 px-3">
        {SKELETON_KEYS.map((key) => (
          <li key={key} className="flex h-11 items-center gap-3">
            <Skeleton className="size-6 shrink-0 rounded-lg py-0" />
            <Skeleton className="h-3.5 w-40 py-0" />
          </li>
        ))}
      </ul>
    );
  } else if (groups.isError) {
    body = (
      <ErrorState
        size="sm"
        title={t('loadFailed')}
        action={
          <Button variant="outline" onClick={() => void groups.refetch()}>
            {t('tryAgain')}
          </Button>
        }
      />
    );
  } else if (spaces.length === 0) {
    body = <EmptyState media={<EmptyArt icon={StackIcon} />} title={t('emptyTitle')} description={t('emptyDescription')} />;
  } else if (inScope.length === 0) {
    body = (
      <EmptyState media={<EmptyArt icon={MagnifyingGlassIcon} />} title={t('noResultsTitle')} description={t('noResultsDescription')} />
    );
  } else {
    body = (
      <ul className="-mx-2 flex flex-col">
        {inScope.map((space) => (
          <SpaceRow key={space.group_id} projectId={projectId} space={space} onEdit={() => openSettings(space)} />
        ))}
      </ul>
    );
  }

  return (
    <div className="bg-background relative flex h-svh max-h-svh min-h-0 flex-1 flex-col overflow-hidden">
      {/* No header bar: the page title is the heading, and the sidebar opener floats in the
          page's top-left corner (shown only while the sidebar is hidden), as on Artifacts. */}
      <div className="absolute start-3.5 top-1.5 z-20">
        <SidebarToggle />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto" onScroll={(event) => setStuck(event.currentTarget.scrollTop > 64)}>
        <div className={cn(PAGE, 'pt-14 pb-1')}>
          <h1 className="text-foreground text-2xl font-medium tracking-tight">{t('title')}</h1>
        </div>
        <div
          data-stuck={stuck || undefined}
          className="group/bar bg-background data-[stuck]:border-border sticky top-0 z-10 border-b border-transparent transition-colors duration-(--duration-fast)"
        >
          <div className={cn(PAGE, 'flex min-h-12 items-center gap-x-3 gap-y-1.5 py-2 max-sm:flex-wrap max-md:group-data-[stuck]/bar:ps-12')}>
            {spaces.length > 0 ? (
              <Tabs value={scope} onValueChange={(next) => setScope(next as SpaceScope)} className="min-w-0 shrink-[4]">
                <div className="[scrollbar-width:none] overflow-x-auto">
                  <TabsList type="secondary" size="sm" aria-label={t('title')} className="w-max">
                    {SCOPES.map((value) => (
                      <TabsTrigger key={value} value={value}>
                        {scopeLabel[value]}
                      </TabsTrigger>
                    ))}
                  </TabsList>
                </div>
              </Tabs>
            ) : null}
            <div className="ms-auto flex min-w-0 items-center gap-1">
              {spaces.length > 0 ? (
                <>
                  <ExpandableSearch
                    value={search}
                    onValueChange={setSearch}
                    label={t('searchPlaceholder')}
                    size="sm"
                    className="w-40 sm:w-56"
                  />
                  <SortMenu
                    value={sort}
                    onValueChange={setSort}
                    variant="ghost"
                    options={SORTS.map((mode) => ({ value: mode, label: sortLabel[mode] }))}
                    label={t('sortBy', { mode: sortLabel[sort] })}
                  />
                </>
              ) : null}
              <Button className="ms-1" onClick={() => setCreating(true)}>
                <PlusIcon className="shrink-0" />
                <span className="hidden sm:inline">{t('newSpace')}</span>
              </Button>
            </div>
          </div>
        </div>
        <div className={cn(PAGE, 'pt-4 pb-20')}>{body}</div>
      </div>
      <SpaceFormModal projectId={projectId} space={null} open={creating} onOpenChange={setCreating} onSaved={open} />
    </div>
  );
}

/**
 * One space on one line: its icon and name, then fixed columns on the right
 * (who is in it, who can open it, when it last moved, its menu) so every row
 * lines up. The menu shows on hover or focus, and always on touch.
 */
function SpaceRow({ projectId, space, onEdit }: { projectId: string; space: ProjectSessionGroup; onEdit: () => void }) {
  const t = useTranslations('sessionSpaces');
  const href = uiRoutes().sessionSpace?.(projectId, space.group_id);
  const audience = spaceAudience(space);
  const locale = useLocale();
  const when = relativeTime(space.last_activity_at ?? space.updated_at, locale);
  if (!href) return null;
  let access: { icon: ReactNode; label: string };
  if (audience.kind === 'everyone') access = { icon: <UsersThreeIcon className="size-3.5" />, label: t('everyone') };
  else if (audience.kind === 'private') access = { icon: <LockSimpleIcon className="size-3.5" />, label: t('private') };
  else access = { icon: <UsersIcon className="size-3.5" />, label: t('sharedShort') };
  return (
    <li className="group/row hover:bg-hover focus-within:bg-hover duration-fast flex items-center rounded-lg pr-2 transition-colors">
      <Link
        href={href}
        prefetch
        className="focus-visible:ring-ring flex h-11 min-w-0 flex-1 items-center gap-3 rounded-lg px-3 outline-none focus-visible:ring-2"
      >
        <SpaceIconBare space={space} className="size-5 text-base" />
        <span className="text-foreground min-w-0 flex-1 truncate text-sm first-letter:uppercase">{space.name}</span>
        {audience.kind === 'people' ? (
          <span className="hidden sm:flex">
            <SessionParticipantStack participants={spaceParticipants(space)} label={t('peopleCount', { count: space.people?.length ?? 0 })} />
          </span>
        ) : null}
        <span className="text-muted-foreground hidden w-24 shrink-0 items-center gap-1.5 text-xs sm:flex">
          {access.icon}
          <span className="truncate">{access.label}</span>
        </span>
        <span className="text-muted-foreground w-28 shrink-0 text-right text-xs whitespace-nowrap tabular-nums">{when}</span>
      </Link>
      <span className="ml-1 flex w-8 shrink-0 items-center justify-center">
        {space.can_manage === true ? (
          <SpaceSettingsMenu
            projectId={projectId}
            space={space}
            onEdit={onEdit}
            trigger={
              <Button
                variant="ghost"
                size="icon"
                aria-label={t('options')}
                className="text-muted-foreground hover:text-foreground duration-fast opacity-0 transition-opacity group-hover/row:opacity-100 group-focus-within/row:opacity-100 pointer-coarse:opacity-100 data-[state=open]:opacity-100"
              >
                <DotsThreeIcon weight="bold" className="size-4" />
              </Button>
            }
          />
        ) : null}
      </span>
    </li>
  );
}

function sortSpaces(spaces: ProjectSessionGroup[], sort: SpaceSort): ProjectSessionGroup[] {
  const sorted = [...spaces];
  if (sort === 'name') return sorted.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  if (sort === 'created') return sorted.sort((a, b) => b.created_at.localeCompare(a.created_at));
  const moved = (space: ProjectSessionGroup) => space.last_activity_at ?? space.updated_at;
  return sorted.sort((a, b) => moved(b).localeCompare(moved(a)));
}

/** "3h ago" from an ISO time; empty when it does not parse. */
function relativeTime(iso: string, locale: string): string | null {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  return formatDistanceToNowStrict(at, { addSuffix: true, locale: agoLocale(locale) });
}
