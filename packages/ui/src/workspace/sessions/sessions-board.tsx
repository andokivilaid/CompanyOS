'use client';

import { canonicalAgentName } from '@kortix/shared';
import {
  stopProjectSession,
  type ProjectSession,
  type SessionBoardState,
} from '@kortix/sdk';
import { qk, useFeatureFlag, useProjectSessions, useVisibleAgents } from '@kortix/sdk/react';
import {
  ArrowSquareOutIcon,
  CircleDashedIcon,
  MagnifyingGlassIcon,
  PlusIcon,
  SquareIcon,
} from '@phosphor-icons/react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';

import { useLocale, useTranslations } from '../../i18n';
import { AgentIcon } from '../../icons';
import { AgentInlineMark, agentDisplayName } from '../../internal/components/agent-mark';
import { useDebounce } from '../../internal/hooks/use-debounced-value';
import { useSessionNeedsYouCounts } from '../../internal/hooks/use-review-session-summary';
import { newSessionHref, uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { ButtonGroup } from '../../primitives/button-group';
import { EmptyState } from '../../primitives/empty-state';
import { ErrorState } from '../../primitives/error-state';
import { FadedScrollArea } from '../../primitives/faded-scroll-area';
import { Hint } from '../../primitives/hint';
import {
  InputGroupSearch,
  InputGroupSearchClear,
  InputGroupSearchIcon,
  InputGroupSearchInput,
} from '../../primitives/input-group';
import { Kbd } from '../../primitives/kbd';
import Loading from '../../primitives/loading';
import { Select, SelectContent, SelectItem, SelectTrigger } from '../../primitives/select';
import { Skeleton } from '../../primitives/skeleton';
import { errorToast, successToast } from '../../primitives/toast';
import { UiLink, useUiPathname, useUiRouter, useUiSearchParams } from '../../providers/ui-provider';
import { sessionCanBeStopped } from '../../session/actions/session-label';
import { boardKeyAction, moveBoardSelection } from './board-dispatch';
import {
  boardActivityAt,
  boardAgentLabel,
  boardAgentOf,
  boardRowOrder,
  boardSessionTitle,
  boardStateOf,
  compactAge,
  groupBoard,
  matchesBoardFilters,
  type BoardGroup,
  type BoardGroupId,
} from './board-grouping';
import { BoardPeek } from './board-peek';
import { BoardStateGlyph, BoardStateMark } from './board-state-mark';
import { parseSessionsUrlState, patchSessionsUrlSearch } from './sessions-url-state';

/** The board polls while it is open: agents change state every few seconds. */
const BOARD_POLL_MS = 5_000;
/** Rows per page. The board shows the newest activity; Load more reads further back. */
const BOARD_PAGE_SIZE = 100;
const SEARCH_DEBOUNCE_MS = 250;
const ALL = 'all';
const STATES: readonly SessionBoardState[] = [
  'needs_input',
  'working',
  'idle',
  'completed',
  'failed',
  'stopped',
];

/** Aligned grid across board rows: State · Title · Agent · Latest message · Age · Hover actions. */
const BOARD_ROW_GRID =
  'grid grid-cols-[1.25rem_minmax(0,1fr)_minmax(3rem,max-content)_auto] items-center gap-2 @2xl/sessions:grid-cols-[1.25rem_minmax(0,15rem)_9.5rem_minmax(0,1fr)_minmax(3rem,max-content)_4rem]';

function useMinuteClock(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/**
 * The live agent overview (`/workspaces/<id>/sessions?view=board`): every
 * session grouped by what needs attention right now (Pinned, Needs input,
 * Working, Ready for review, Completed, Failed · Stopped). Simple search +
 * icon-backed State and Agent selects synced to URL params.
 */
export function SessionsBoard({ projectId }: { projectId: string }) {
  const t = useTranslations('multiAgent.board');
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tSessions = useTranslations('workspaceSessions');
  const router = useUiRouter();
  const pathname = useUiPathname();
  const searchParams = useUiSearchParams();
  const queryClient = useQueryClient();
  const channelsOn = useFeatureFlag(projectId, 'chat').enabled;
  const now = useMinuteClock();

  const searchString = searchParams?.toString() ?? '';
  const urlState = useMemo(
    () => parseSessionsUrlState(new URLSearchParams(searchString)),
    [searchString],
  );

  const replaceUrl = useCallback(
    (patch: Parameters<typeof patchSessionsUrlSearch>[1]) => {
      // A second click can land after navigation but before React renders the new query.
      const current = window.location.pathname === pathname ? window.location.search.slice(1) : searchString;
      const next = patchSessionsUrlSearch(current, patch);
      if (next === current) return;
      router.replace(next ? `${pathname}?${next}` : pathname, { scroll: false });
    },
    [pathname, router, searchString],
  );

  const [search, setSearch] = useState(urlState.q);
  const [seenUrlQ, setSeenUrlQ] = useState(urlState.q);
  if (urlState.q !== seenUrlQ) {
    setSeenUrlQ(urlState.q);
    setSearch(urlState.q);
  }
  const debouncedSearch = useDebounce(search.trim(), SEARCH_DEBOUNCE_MS);
  useEffect(() => {
    if (debouncedSearch !== search.trim() || debouncedSearch === urlState.q) return;
    replaceUrl({ q: debouncedSearch });
  }, [search, debouncedSearch, urlState.q, replaceUrl]);

  const stateFilter = urlState.boardState ?? ALL;
  const agentFilter = urlState.agent ?? ALL;

  const setStateFilter = (next: string) => {
    replaceUrl({ boardState: next === ALL ? null : (next as SessionBoardState) });
  };
  const setAgentFilter = (next: string) => {
    replaceUrl({ agent: next === ALL ? null : next });
  };

  const [expanded, setExpanded] = useState<ReadonlySet<BoardGroupId>>(() => new Set());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [peekId, setPeekId] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const sessionsQuery = useProjectSessions(projectId, {
    limit: BOARD_PAGE_SIZE,
    refetchInterval: BOARD_POLL_MS,
    pollFirstPageOnly: true,
    refetchOnWindowFocus: true,
  });
  const sessions = sessionsQuery.sessions;
  const needsYou = useSessionNeedsYouCounts(projectId);
  const projectAgents = useVisibleAgents({ projectId });
  const knownAgentSlugs = useMemo(
    () => new Set(projectAgents.map((agent) => canonicalAgentName(agent.name))),
    [projectAgents],
  );

  // Deduplicated, human-labeled agent options: workspace agents + any agent on loaded rows.
  const filterAgents = useMemo(() => {
    const slugs = new Set<string>(knownAgentSlugs);
    for (const session of sessions) {
      const slug = boardAgentOf(session);
      if (slug) slugs.add(slug);
    }
    return [...slugs]
      .map((slug) => ({
        slug,
        label: agentDisplayName(slug),
        known: knownAgentSlugs.has(slug),
      }))
      .sort((a, b) => Number(b.known) - Number(a.known) || a.label.localeCompare(b.label));
  }, [knownAgentSlugs, sessions]);

  const filters = useMemo(
    () => ({
      states: stateFilter === ALL ? [] : [stateFilter as SessionBoardState],
      agents: agentFilter === ALL ? [] : [agentFilter],
      text: debouncedSearch || undefined,
    }),
    [stateFilter, agentFilter, debouncedSearch],
  );
  const filtering =
    filters.states.length > 0 || filters.agents.length > 0 || Boolean(filters.text);

  const visible = useMemo(
    () =>
      sessions.filter((session) =>
        matchesBoardFilters(
          session,
          filters,
          boardSessionTitle(session),
          needsYou[session.session_id] ?? 0,
        ),
      ),
    [sessions, filters, needsYou],
  );
  const groups = useMemo(
    () => groupBoard(visible, { needsYouBySession: needsYou, expanded, filtering }),
    [visible, needsYou, expanded, filtering],
  );
  const order = useMemo(() => boardRowOrder(groups), [groups]);
  const byId = useMemo(() => new Map(sessions.map((session) => [session.session_id, session])), [sessions]);
  const peekSession = peekId ? (byId.get(peekId) ?? null) : null;
  const selection = selectedId && order.includes(selectedId) ? selectedId : null;

  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: qk.project.sessionsScope(projectId) });

  const stop = useMutation({
    mutationFn: (sessionId: string) => stopProjectSession(projectId, sessionId),
    onSuccess: () => {
      successToast(t('stopped'));
      void invalidate();
    },
    onError: (error) =>
      errorToast(t('stopFailed'), { description: error instanceof Error ? error.message : undefined }),
  });

  const openSession = (sessionId: string) => router.push(uiRoutes().session(projectId, sessionId));
  const stopSession = (sessionId: string) => {
    const session = byId.get(sessionId);
    if (session && sessionCanBeStopped(session) && !stop.isPending) stop.mutate(sessionId);
  };
  const move = (step: 1 | -1) => {
    const next = moveBoardSelection(order, selection, step);
    setSelectedId(next);
    if (peekId && next) setPeekId(next);
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target?.isContentEditable ||
        ['INPUT', 'TEXTAREA', 'SELECT'].includes(target?.tagName ?? '')
      ) {
        return;
      }
      event.preventDefault();
      searchInputRef.current?.focus();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const onListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const action = boardKeyAction(event, event.target as HTMLElement);
    if (!action) return;
    event.preventDefault();
    switch (action) {
      case 'up':
        return move(-1);
      case 'down':
        return move(1);
      case 'peek':
        if (selection) setPeekId(peekId === selection ? null : selection);
        return;
      case 'open':
        if (selection) openSession(selection);
        return;
      case 'stop':
        if (selection) stopSession(selection);
        return;
      case 'close':
        setPeekId(null);
        return;
    }
  };

  const clearFilters = () => {
    setSearch('');
    replaceUrl({ q: '', boardState: null, agent: null });
  };

  const loaded = sessionsQuery.data !== undefined;
  const selectedAgentLabel = agentFilter === ALL ? t('allAgents') : agentDisplayName(agentFilter);

  return (
    <div className="flex min-h-0 flex-1 flex-col pt-2">
      {/* Clean toolbar matching the List view: Search + State select + Agent select + New */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 pb-3">
        <InputGroupSearch className="w-full @2xl/sessions:max-w-80">
          <InputGroupSearchIcon>
            <MagnifyingGlassIcon />
          </InputGroupSearchIcon>
          <InputGroupSearchInput
            ref={searchInputRef}
            className="pr-9 pointer-fine:text-sm"
            size="sm"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                if (search) setSearch('');
                else event.currentTarget.blur();
              }
            }}
            placeholder={tSessions('searchById')}
            aria-label={tI18nComplete.raw('text8cb650539ec8')}
          />
          {search ? (
            <InputGroupSearchClear
              className="opacity-100"
              onClick={() => {
                setSearch('');
                searchInputRef.current?.focus();
              }}
            />
          ) : null}
        </InputGroupSearch>

        <Select value={stateFilter} onValueChange={setStateFilter}>
          <SelectTrigger aria-label={t('stateFilter')} className="w-40 @max-lg/sessions:min-w-0 @max-lg/sessions:flex-1">
            <span className="flex min-w-0 items-center gap-2">
              {stateFilter === ALL ? (
                <CircleDashedIcon className="text-muted-foreground size-4 shrink-0" />
              ) : (
                <BoardStateGlyph state={stateFilter as SessionBoardState} />
              )}
              <span className="truncate">
                {stateFilter === ALL ? t('allStates') : t(`state.${stateFilter as SessionBoardState}`)}
              </span>
            </span>
          </SelectTrigger>
          <SelectContent align="start">
            <SelectItem value={ALL}>
              <span className="flex items-center gap-2">
                <CircleDashedIcon className="text-muted-foreground size-4 shrink-0" />
                <span>{t('allStates')}</span>
              </span>
            </SelectItem>
            {STATES.map((state) => (
              <SelectItem key={state} value={state}>
                <span className="flex items-center gap-2">
                  <BoardStateGlyph state={state} />
                  <span>{t(`state.${state}`)}</span>
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select value={agentFilter} onValueChange={setAgentFilter}>
          <SelectTrigger aria-label={t('agentFilter')} className="w-44 @max-lg/sessions:min-w-0 @max-lg/sessions:flex-1">
            <span className="flex min-w-0 items-center gap-2">
              {agentFilter === ALL ? (
                <AgentIcon className="text-muted-foreground size-4 shrink-0" />
              ) : (
                <AgentInlineMark slug={agentFilter} size={14} known={knownAgentSlugs.has(agentFilter)} />
              )}
              <span className="truncate">{selectedAgentLabel}</span>
            </span>
          </SelectTrigger>
          <SelectContent align="start">
            <SelectItem value={ALL}>
              <span className="flex items-center gap-2">
                <AgentIcon className="text-muted-foreground size-4 shrink-0" />
                <span>{t('allAgents')}</span>
              </span>
            </SelectItem>
            {filterAgents.map((agent) => (
              <SelectItem key={agent.slug} value={agent.slug}>
                <span className="flex items-center gap-2">
                  <AgentInlineMark slug={agent.slug} size={14} known={agent.known} />
                  <span className="truncate">{agent.label}</span>
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        {filtering ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="text-muted-foreground"
            onClick={clearFilters}
          >
            {t('clearFilters')}
          </Button>
        ) : null}

        {!channelsOn ? (
          <Button asChild variant="secondary" className="ml-auto shrink-0">
            <UiLink href={newSessionHref(projectId)} prefetch>
              <PlusIcon />
              {tI18nComplete.raw('text18fdd549b2ed')}
            </UiLink>
          </Button>
        ) : null}
      </div>

      {!loaded && !sessionsQuery.isError ? (
        <div className="-mx-3 space-y-1 pt-2" aria-hidden>
          {['w-56', 'w-40', 'w-64', 'w-44', 'w-52'].map((width) => (
            <div key={width} className={cn(BOARD_ROW_GRID, 'h-11 px-3')}>
              <Skeleton className="size-2 shrink-0 rounded-full py-0" />
              <Skeleton className={cn('h-3.5 py-0', width)} />
              <Skeleton className="h-3 w-20 py-0 @max-2xl/sessions:hidden" />
              <Skeleton className="h-3 w-48 py-0 @max-2xl/sessions:hidden" />
              <Skeleton className="ml-auto h-3 w-8 py-0" />
              <span />
            </div>
          ))}
        </div>
      ) : sessionsQuery.isError && sessions.length === 0 ? (
        <ErrorState
          size="sm"
          title={t('loadError')}
          action={
            <Button variant="outline" onClick={() => sessionsQuery.refetch()}>
              {t('retry')}
            </Button>
          }
        />
      ) : sessions.length === 0 ? (
        <EmptyState
          size="sm"
          icon={AgentIcon}
          title={t('emptyTitle')}
          description={t('emptyDescription')}
        />
      ) : groups.length === 0 ? (
        <EmptyState
          size="sm"
          icon={MagnifyingGlassIcon}
          title={t('noMatches')}
          action={
            <Button variant="outline" onClick={clearFilters}>
              {t('clearFilters')}
            </Button>
          }
        />
      ) : (
        <div className="relative min-h-0 flex-1">
          {/* Out by the row padding, so labels and dots start under the heading and search field. */}
          <div className="absolute inset-y-0 -inset-x-3">
            <FadedScrollArea fadeColor="from-background" className="pt-1">
              <div
                ref={listRef}
                role="listbox"
                tabIndex={0}
                aria-label={t('listLabel')}
                aria-activedescendant={selection ? `board-row-${selection}` : undefined}
                onKeyDown={onListKeyDown}
                className="focus-visible:ring-ring space-y-4 rounded-lg pb-6 outline-none focus-visible:ring-2"
              >
                {groups.map((group) => (
                  <BoardGroupSection
                    key={group.id}
                    group={group}
                    projectId={projectId}
                    now={now}
                    needsYou={needsYou}
                    knownAgentSlugs={knownAgentSlugs}
                    selectedId={selection}
                    stoppingId={stop.isPending ? (stop.variables ?? null) : null}
                    onSelect={(sessionId) => {
                      setSelectedId(sessionId);
                      setPeekId(sessionId);
                    }}
                    onStop={stopSession}
                    onExpand={() => setExpanded((previous) => new Set(previous).add(group.id))}
                  />
                ))}
                {sessionsQuery.hasNextPage ? (
                  <div className="flex justify-center">
                    <Button
                      variant="outline"
                      disabled={sessionsQuery.isFetchingNextPage}
                      onClick={() => sessionsQuery.fetchNextPage()}
                    >
                      {sessionsQuery.isFetchingNextPage ? t('loadingMore') : t('loadMore')}
                    </Button>
                  </div>
                ) : null}
              </div>
            </FadedScrollArea>
          </div>
        </div>
      )}

      {sessions.length > 0 ? (
        <p className="text-muted-foreground flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 pt-2 text-xs max-sm:hidden">
          <span className="inline-flex items-center gap-1">
            <Kbd>↑</Kbd>
            <Kbd>↓</Kbd>
            {t('keys.move')}
          </span>
          <span className="inline-flex items-center gap-1">
            <Kbd>{t('keys.space')}</Kbd>
            {t('keys.peek')}
          </span>
          <span className="inline-flex items-center gap-1">
            <Kbd>{t('keys.enter')}</Kbd>
            {t('keys.open')}
          </span>
          <span className="inline-flex items-center gap-1">
            <Kbd>x</Kbd>
            {t('keys.stop')}
          </span>
        </p>
      ) : null}

      <BoardPeek
        projectId={projectId}
        session={peekSession}
        title={peekSession ? boardSessionTitle(peekSession) : ''}
        needsYouCount={peekSession ? (needsYou[peekSession.session_id] ?? 0) : 0}
        onClose={() => {
          setPeekId(null);
          listRef.current?.focus();
        }}
        onMove={move}
      />
    </div>
  );
}

function BoardGroupSection({
  group,
  projectId,
  now,
  needsYou,
  knownAgentSlugs,
  selectedId,
  stoppingId,
  onSelect,
  onStop,
  onExpand,
}: {
  group: BoardGroup;
  projectId: string;
  now: number;
  needsYou: Record<string, number>;
  knownAgentSlugs: ReadonlySet<string>;
  selectedId: string | null;
  stoppingId: string | null;
  onSelect: (sessionId: string) => void;
  onStop: (sessionId: string) => void;
  onExpand: () => void;
}) {
  const t = useTranslations('multiAgent.board');
  return (
    <section role="group" aria-label={t(`group.${group.id}`)} className="space-y-0.5">
      <h3 className="text-muted-foreground border-border mx-3 flex h-8 items-center gap-1.5 border-b text-xs font-medium">
        <span className="truncate">{t(`group.${group.id}`)}</span>
        <span className="text-xs tabular-nums">{group.total}</span>
      </h3>
      {group.sessions.map((session) => (
        <BoardRow
          key={session.session_id}
          session={session}
          projectId={projectId}
          now={now}
          needsYouCount={needsYou[session.session_id] ?? 0}
          knownAgentSlugs={knownAgentSlugs}
          selected={selectedId === session.session_id}
          stopping={stoppingId === session.session_id}
          onSelect={onSelect}
          onStop={onStop}
        />
      ))}
      {group.hidden > 0 ? (
        <Button variant="ghost" size="xs" className="text-muted-foreground ml-1" onClick={onExpand}>
          {t('more', { count: group.hidden })}
        </Button>
      ) : null}
    </section>
  );
}

function BoardRow({
  session,
  projectId,
  now,
  needsYouCount,
  knownAgentSlugs,
  selected,
  stopping,
  onSelect,
  onStop,
}: {
  session: ProjectSession;
  projectId: string;
  now: number;
  needsYouCount: number;
  knownAgentSlugs: ReadonlySet<string>;
  selected: boolean;
  stopping: boolean;
  onSelect: (sessionId: string) => void;
  onStop: (sessionId: string) => void;
}) {
  const t = useTranslations('multiAgent.board');
  const locale = useLocale();
  const state = boardStateOf(session, needsYouCount);
  const title = boardSessionTitle(session);
  const agentSlug = boardAgentOf(session);
  const agentLabel = boardAgentLabel(session);
  const excerpt = session.result_excerpt?.replace(/\s+/g, ' ').trim();
  const activity = boardActivityAt(session);

  return (
    <div
      id={`board-row-${session.session_id}`}
      role="option"
      aria-selected={selected}
      data-board-row={session.session_id}
      onClick={() => onSelect(session.session_id)}
      className={cn(
        BOARD_ROW_GRID,
        'group/board-row h-11 min-w-0 cursor-pointer rounded-xl px-3 transition-none',
        selected ? 'bg-active' : 'hover:bg-hover',
      )}
    >
      <span className="flex items-center justify-start">
        <BoardStateMark state={state} showLabel={false} />
      </span>

      <span className="text-foreground min-w-0 truncate text-sm" title={title}>
        {title}
      </span>

      <span
        className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs @max-2xl/sessions:hidden"
        title={agentLabel ?? undefined}
      >
        {agentSlug ? (
          <>
            <AgentInlineMark slug={agentSlug} size={14} known={knownAgentSlugs.has(agentSlug)} />
            <span className="min-w-0 truncate">{agentLabel}</span>
          </>
        ) : (
          <span>—</span>
        )}
      </span>

      <span
        className="text-muted-foreground min-w-0 truncate text-xs @max-2xl/sessions:hidden"
        title={excerpt}
      >
        {excerpt ?? ''}
      </span>

      <time
        dateTime={activity}
        className="text-muted-foreground text-right text-xs tabular-nums"
      >
        {compactAge(activity, now, locale)}
      </time>

      <div className="flex justify-end">
        <ButtonGroup className="opacity-0 transition-opacity duration-fast group-hover/board-row:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100">
          <Hint label={t('openSession')}>
            <Button
              asChild
              variant="ghost"
              size="icon-xs"
              onClick={(event) => event.stopPropagation()}
            >
              <UiLink
                href={uiRoutes().session(projectId, session.session_id)}
                aria-label={t('openSession')}
              >
                <ArrowSquareOutIcon />
              </UiLink>
            </Button>
          </Hint>
          {sessionCanBeStopped(session) ? (
            <Hint label={t('stopSession')}>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={t('stopSession')}
                disabled={stopping}
                onClick={(event) => {
                  event.stopPropagation();
                  onStop(session.session_id);
                }}
              >
                {stopping ? <Loading /> : <SquareIcon />}
              </Button>
            </Hint>
          ) : null}
        </ButtonGroup>
      </div>
    </div>
  );
}
