'use client';

import { useLocale, useTranslations } from '@/i18n/use-translations';
import type { ProjectGoal } from '@kortix/sdk';
import { useProjectConfig, useProjectGoals } from '@kortix/sdk/react';
import { cn, useUiViewerId } from '@kortix/ui';
import { Button } from '@kortix/ui/button';
import { CountBadge } from '@kortix/ui/count-badge';
import { EmptyArt } from '@kortix/ui/empty-art';
import { EmptyState } from '@kortix/ui/empty-state';
import { ErrorState } from '@kortix/ui/error-state';
import { Hint } from '@kortix/ui/hint';
import { InputGroupSearch, InputGroupSearchClear, InputGroupSearchIcon, InputGroupSearchInput } from '@kortix/ui/input-group';
import { useLoadReveal } from '@kortix/ui/load-reveal';
import { SortMenu, useStoredSort } from '@kortix/ui/sort-menu';
import { Tabs, TabsList, TabsTrigger } from '@kortix/ui/tabs';
import {
  ALL_SPACES,
  goalAssignedTo,
  GoalCriteriaProgress,
  goalHref,
  goalIconState,
  goalNeedsAttention,
  goalNeedsYou,
  goalPaused,
  goalProgress,
  GoalStatusIcon,
  SidebarToggle,
  spaceFilterLabel,
  SpaceFilterTabs,
  spaceScope,
  useGoalClock,
  useGoalPerson,
  useGoalStateText,
  useSpaceFilter,
  useSpacesEnabled,
} from '@kortix/ui/workspace';
import { MagnifyingGlassIcon, PlusIcon, TargetIcon } from '@phosphor-icons/react';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { memo, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { GoalStarter } from './goal-starter';
import { GOALS_PAGE as PAGE, GoalsListSkeleton } from './goals-skeleton';

const NewGoalModal = dynamic(
  () => import('./new-goal-modal').then((m) => m.NewGoalModal),
  { ssr: false },
);

type GoalSort = 'activity' | 'name' | 'created';
const GOAL_SORTS: GoalSort[] = ['activity', 'name', 'created'];

/** Goals in the picked order; each group below keeps it. */
function sortGoals(goals: ProjectGoal[], sort: GoalSort): ProjectGoal[] {
  const sorted = [...goals];
  if (sort === 'name') {
    return sorted.sort((a, b) => a.record.title.localeCompare(b.record.title, undefined, { sensitivity: 'base' }));
  }
  const at = (goal: ProjectGoal) => (sort === 'created' ? goal.record.created_at : goal.record.updated_at);
  return sorted.sort((a, b) => at(b).localeCompare(at(a)));
}

/**
 * /workspaces/[id]/goals — every goal the API lets the viewer read (their own,
 * the ones assigned to them, the ones in folders shared with them, all of
 * them for a project admin), grouped by who acts
 * next: the goals that need the viewer, the ones with a problem, the ones the
 * agent is working, the paused ones, and the closed ones. Each row says in
 * one sentence where the goal stands and what happens next
 * (`useGoalStateText`, the same sentence the goal's page leads with), and
 * re-reads every 60 seconds (`useProjectGoals`), so an overdue wake shows up
 * without a reload. "Assigned to me" keeps the goals assigned to the viewer.
 */
export function GoalsPage({ projectId }: { projectId: string }) {
  const t = useTranslations('goals');
  const tSpaces = useTranslations('spaces');
  const goals = useProjectGoals(projectId);
  const reveal = useLoadReveal(goals.isLoading);
  const config = useProjectConfig(projectId);
  // A goal sits in its bound space, else its agent's space, else Project-wide.
  // Spaces are Work in progress: with `chat` off every goal is project-wide.
  const spacesOn = useSpacesEnabled(projectId);
  const { spaces, groups, spaceOf } = useMemo(
    () =>
      spaceScope(
        goals.data ?? [],
        config,
        spacesOn,
        (goal: ProjectGoal) => goal.goal,
      ),
    [goals.data, config, spacesOn],
  );
  const labels = useMemo(() => new Map(groups.map((group) => [group.name, group.label])), [groups]);
  const [space, setSpace] = useSpaceFilter(projectId);
  const viewerId = useUiViewerId();
  const [mine, setMine] = useState(false);
  // `?new=1` (the sidebar panel's +) opens New goal on arrival; the parameter then leaves the URL.
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const askedNew = searchParams.get('new') === '1';
  const [creating, setCreating] = useState(askedNew);
  // Also when the page is already open: each new `?new=1` opens it once.
  const [seenNew, setSeenNew] = useState(askedNew);
  if (askedNew !== seenNew) {
    setSeenNew(askedNew);
    if (askedNew) setCreating(true);
  }
  useEffect(() => {
    if (!askedNew) return;
    const params = new URLSearchParams(searchParams.toString());
    params.delete('new');
    const query = params.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
  }, [askedNew, pathname, router, searchParams]);
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const now = useGoalClock();
  // Search folds into its icon, as on the Artifacts page; "/" opens it from anywhere on the page.
  const [searchOpen, setSearchOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const searchButtonRef = useRef<HTMLButtonElement>(null);
  const showSearch = searchOpen || !!search;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]')) return;
      event.preventDefault();
      setSearchOpen(true);
      requestAnimationFrame(() => searchRef.current?.focus());
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  // The toolbar sticks under the scrolled-away title; its hairline shows only once it sticks.
  // Cache title height via ResizeObserver so scroll events never force synchronous layout.
  const [stuck, setStuck] = useState(false);
  const titleRef = useRef<HTMLDivElement>(null);
  const titleHeightRef = useRef(0);
  useEffect(() => {
    const el = titleRef.current;
    if (!el) return;
    titleHeightRef.current = el.offsetHeight;
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const h = entries[0]?.borderBoxSize?.[0]?.blockSize ?? el.offsetHeight;
      titleHeightRef.current = h;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const [sort, setSort] = useStoredSort<GoalSort>('kortix:goals-sort', GOAL_SORTS, 'activity');
  const tSort = useTranslations('listSort');
  const tCommon = useTranslations('common');
  const sortLabel: Record<GoalSort, string> = {
    activity: tSort('lastActivity'),
    name: tSort('name'),
    created: tSort('created'),
  };
  const query = deferredSearch.trim().toLowerCase();
  const { all, needsYou, attention, paused, working, closed } = useMemo(() => {
    const filtered = sortGoals(
      (goals.data ?? []).filter(
        (goal) =>
          (space === ALL_SPACES || spaceOf(goal) === space) &&
          (!mine || goalAssignedTo(goal, viewerId)) &&
          (!query ||
            goal.record.title.toLowerCase().includes(query) ||
            goal.record.summary.toLowerCase().includes(query)),
      ),
      sort,
    );
    const needsYouBucket: ProjectGoal[] = [];
    const attentionBucket: ProjectGoal[] = [];
    const pausedBucket: ProjectGoal[] = [];
    const workingBucket: ProjectGoal[] = [];
    const closedBucket: ProjectGoal[] = [];
    for (const g of filtered) {
      const isClosed = g.health.state === 'closed';
      const isNeedsYou = goalNeedsYou(g);
      const isAttention = goalNeedsAttention(g);
      const isPaused = goalPaused(g);
      if (isNeedsYou) needsYouBucket.push(g);
      if (isAttention) attentionBucket.push(g);
      if (isPaused) pausedBucket.push(g);
      if (isClosed) closedBucket.push(g);
      if (!isClosed && !isNeedsYou && !isAttention && !isPaused) workingBucket.push(g);
    }
    return {
      all: filtered,
      needsYou: needsYouBucket,
      attention: attentionBucket,
      paused: pausedBucket,
      working: workingBucket,
      closed: closedBucket,
    };
  }, [goals.data, space, spaceOf, mine, viewerId, query, sort]);
  const spaceLabel = (goal: ProjectGoal) =>
    spacesOn && space === ALL_SPACES ? labels.get(spaceOf(goal)) : undefined;
  const hasGoals = (goals.data ?? []).length > 0;
  const newGoal = (
    <Button
      className="gap-1.5"
      onClick={() => setCreating(true)}
      data-testid="goals-new"
    >
      <PlusIcon className="size-3.5 shrink-0" aria-hidden />
      {t('newGoal')}
    </Button>
  );

  return (
    // The Artifacts page's frame: the title scrolls away, the toolbar under it sticks, and the
    // sidebar opener floats in the top-left corner while the sidebar is hidden.
    <div className="relative flex h-svh flex-col overflow-hidden">
      <div className="absolute start-3.5 top-1.5 z-20">
        <SidebarToggle />
      </div>
      {creating ? (
        <NewGoalModal projectId={projectId} open={creating} onOpenChange={setCreating} />
      ) : null}
      <div
        className="min-h-0 flex-1 overflow-y-auto"
        onScroll={(event) => {
          const next = event.currentTarget.scrollTop > titleHeightRef.current;
          setStuck((prev) => (prev === next ? prev : next));
        }}
      >
        <div ref={titleRef} className={cn(PAGE, 'pt-14 pb-1')}>
          <h1 className="text-foreground text-2xl font-medium tracking-tight">{t('title')}</h1>
        </div>
        <div
          data-stuck={stuck || undefined}
          className="group/bar bg-background data-[stuck]:border-border sticky top-0 z-10 border-b border-transparent transition-colors duration-(--duration-fast)"
        >
          {/* One row when it fits; a phone wraps the tools under the tabs. Narrow and stuck, the
              bar starts after the floating sidebar opener. */}
          <div
            className={cn(
              PAGE,
              'flex min-h-12 items-center max-sm:flex-wrap gap-x-3 gap-y-1.5 py-2 max-md:group-data-[stuck]/bar:ps-12',
            )}
          >
            {hasGoals ? (
              <Tabs
                value={mine ? 'mine' : 'all'}
                onValueChange={(value) => setMine(value === 'mine')}
                className={cn('min-w-0 shrink-[4]', showSearch && 'max-sm:hidden')}
              >
                <div className="[scrollbar-width:none] overflow-x-auto">
                  <TabsList type="secondary" size="sm" aria-label={t('assignedToMe')} className="w-max">
                    <TabsTrigger value="all">{t('allGoals')}</TabsTrigger>
                    <TabsTrigger value="mine">{t('assignedToMe')}</TabsTrigger>
                  </TabsList>
                </div>
              </Tabs>
            ) : null}
            {hasGoals ? (
              <div className={cn('ms-auto flex min-w-0 items-center gap-1', showSearch && 'max-sm:w-full')}>
                {/* From `sm` up the row never wraps: the tabs give way first (and scroll), then the field, down to its floor. */}
                {showSearch ? (
                  <InputGroupSearch className="w-full min-w-28 sm:w-56">
                    <InputGroupSearchIcon>
                      <MagnifyingGlassIcon />
                    </InputGroupSearchIcon>
                    <InputGroupSearchInput
                      ref={searchRef}
                      autoFocus
                      placeholder={t('search')}
                      aria-label={t('search')}
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      onBlur={() => setSearchOpen(false)}
                      onKeyDown={(e) => {
                        if (e.key !== 'Escape') return;
                        setSearch('');
                        setSearchOpen(false);
                        // The field unmounts: focus returns to the button that opened it.
                        requestAnimationFrame(() => searchButtonRef.current?.focus());
                      }}
                      variant="popover"
                      // 29px (`xs`), the height of the `sm` buttons and tabs beside it; the text stays their 14px.
                      size="sm"
                      className="text-sm"
                    />
                    {search ? (
                      <InputGroupSearchClear aria-label={tCommon('clear')} onClick={() => setSearch('')} />
                    ) : null}
                  </InputGroupSearch>
                ) : (
                  <Hint label={t('search')} side="bottom">
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={t('search')}
                      onClick={() => setSearchOpen(true)}
                      data-testid="goals-search"
                      ref={searchButtonRef}
                    >
                      <MagnifyingGlassIcon />
                    </Button>
                  </Hint>
                )}
                <SortMenu
                  variant="ghost"
                  value={sort}
                  onValueChange={setSort}
                  options={GOAL_SORTS.map((mode) => ({ value: mode, label: sortLabel[mode] }))}
                  label={tSort('sortBy', { mode: sortLabel[sort] })}
                />
                {newGoal}
              </div>
            ) : null}
          </div>
        </div>
        <div className={cn(PAGE, 'flex min-h-full flex-col gap-8 pt-6 pb-20')}>
          {goals.isError ? (
            <ErrorState
              size="sm"
              title={t('loadError')}
              action={
                <Button variant="outline" onClick={() => goals.refetch()}>
                  {t('retry')}
                </Button>
              }
            />
          ) : goals.isLoading ? (
            <div aria-busy>
              <GoalsListSkeleton />
            </div>
          ) : (
            // One element from the first load on: a tab, a search or a refetch keeps it, so the fade runs once.
            <div className={cn('flex flex-col gap-8', reveal)}>
              {!hasGoals ? (
              <section
                className="flex flex-col gap-6 pt-4 md:pt-10"
                aria-labelledby="goals-start-title"
                data-testid="goals-empty"
              >
                <div className="flex min-w-0 flex-col gap-1">
                  <h2
                    id="goals-start-title"
                    className="text-foreground text-lg font-medium text-balance"
                  >
                    {t('galleryTitle')}
                  </h2>
                  <p className="text-muted-foreground text-sm text-pretty">
                    {t('galleryDescription')}
                  </p>
                </div>
                <GoalStarter projectId={projectId} />
              </section>
              ) : (
              <>
                <SpaceFilterTabs spaces={spaces} groups={groups} value={space} onValueChange={setSpace} />
                {all.length === 0 ? (
                  <EmptyState
                    size="sm"
                    media={<EmptyArt icon={TargetIcon} />}
                    title={
                      query
                        ? t('noMatch')
                        : mine
                        ? t('noneAssigned')
                        : t('spaceEmpty', {
                            space: spaceFilterLabel(space, spaces, tSpaces('projectWide')),
                          })
                    }
                    action={
                      <Button
                        variant="outline"
                        onClick={() => {
                          setSearch('');
                          if (mine) setMine(false);
                          else setSpace(ALL_SPACES);
                        }}
                      >
                        {t('showAll')}
                      </Button>
                    }
                  />
                ) : null}
                <GoalGroup
                  projectId={projectId}
                  title={t('needsYou')}
                  goals={needsYou}
                  spaceLabel={spaceLabel}
                  now={now}
                  countTone="waiting"
                />
                <GoalGroup
                  projectId={projectId}
                  title={t('needsAttention')}
                  goals={attention}
                  spaceLabel={spaceLabel}
                  now={now}
                />
                <GoalGroup
                  projectId={projectId}
                  title={t('working')}
                  goals={working}
                  spaceLabel={spaceLabel}
                  now={now}
                />
                <GoalGroup
                  projectId={projectId}
                  title={t('pausedGroup')}
                  goals={paused}
                  spaceLabel={spaceLabel}
                  now={now}
                />
                <GoalGroup
                  projectId={projectId}
                  title={t('closed')}
                  goals={closed}
                  spaceLabel={spaceLabel}
                  now={now}
                />
              </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function GoalGroup({
  projectId,
  title,
  goals,
  spaceLabel,
  now,
  countTone = 'neutral',
}: {
  projectId: string;
  title: string;
  goals: ProjectGoal[];
  now: number;
  countTone?: 'waiting' | 'neutral';
  /** The space of a row: only while every space is shown. */
  spaceLabel: (goal: ProjectGoal) => string | undefined;
}) {
  if (goals.length === 0) return null;
  return (
    // `-mx-3`: the rows' text sits on the page edge (the title's); their hover fill reaches past it.
    <section className="-mx-3 flex flex-col gap-1" aria-label={title}>
      <h2 className="text-muted-foreground flex items-center gap-1.5 px-3 text-xs font-medium">
        {title}
        <CountBadge count={goals.length} tone={countTone} />
      </h2>
      <ul className="flex flex-col">
        {goals.map((goal) => (
          <GoalRow
            key={goal.goalId}
            projectId={projectId}
            goal={goal}
            space={spaceLabel(goal)}
            now={now}
          />
        ))}
      </ul>
    </section>
  );
}

/**
 * One goal: the outcome, where it stands or the question it waits on, who it
 * is for, and criteria met. No state chip: the group heading and the sentence
 * already say it.
 */
const GoalRow = memo(function GoalRow({
  projectId,
  goal,
  space,
  now,
}: {
  projectId: string;
  goal: ProjectGoal;
  space?: string;
  now: number;
}) {
  const t = useTranslations('goals');
  const locale = useLocale();
  const stateText = useGoalStateText();
  const personOf = useGoalPerson(projectId);
  const viewerId = useUiViewerId();
  const doc = goal.goal;
  const forWhom = !doc?.assigned_user
    ? null
    : goalAssignedTo(goal, viewerId)
      ? t('forYou')
      : personOf(doc.assigned_user) && personOf(doc.assigned_user) !== t('anotherMember')
        ? t('forPerson', { person: personOf(doc.assigned_user) ?? '' })
        : t('forMember');
  const progress = goalProgress(doc);
  const meta = [
    typeof doc?.agent === 'string' ? doc.agent : null,
    forWhom,
    space,
    goal.scope === 'company' ? t('scope.company') : null,
  ].filter(Boolean);

  return (
    <li className="[content-visibility:auto] [contain-intrinsic-size:auto_56px]">
      <Link
        href={goalHref(projectId, goal) ?? '#'}
        className="hover:bg-hover flex items-start gap-3 rounded-lg px-3 py-2.5"
        data-testid="goal-row"
      >
        <GoalStatusIcon
          state={goalIconState(goal)}
          progress={progress.total ? progress.met / progress.total : 0}
          className="mt-0.5"
        />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-foreground truncate text-sm">{doc?.objective ?? goal.slug}</span>
          {/* The sentence gives way first: who it is for stays readable beside a long question. */}
          <span className="text-muted-foreground flex min-w-0 text-xs">
            <span className="min-w-0 truncate">{stateText(goal, locale, now)}</span>
            {meta.length ? (
              <span className="shrink-0 whitespace-nowrap">{`\u00a0· ${meta.join(' · ')}`}</span>
            ) : null}
          </span>
        </span>
        <span className="hidden shrink-0 self-center sm:inline-flex">
          {/* The icon's pie draws the progress; the row keeps the number. */}
          <GoalCriteriaProgress goal={goal} ring={false} />
        </span>
      </Link>
    </li>
  );
});
