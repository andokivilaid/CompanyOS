'use client';

import { useLastTarget, useMountAfterOpen } from '../../hooks/use-lazy-dialog';
import { uiRoutes } from '../../lib/routes';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { agentDisplayName } from '../../internal/components/agent-mark';
import { ActionBar, ActionBarDock, type ActionBarAction } from '../../primitives/action-bar';
import { Button } from '../../primitives/button';
import { ButtonGroup } from '../../primitives/button-group';
import { Disclosure, DisclosureContent, DisclosureTrigger } from '../../primitives/disclosure';
import { FadedScrollArea } from '../../primitives/faded-scroll-area';
import { Skeleton } from '../../primitives/skeleton';
import { errorToast, successToast, warningToast } from '../../primitives/toast';
import { EmptyState } from '../../primitives/empty-state';
import { ErrorState } from '../../primitives/error-state';
import { useSessionNeedsYouCounts } from '../../internal/hooks/use-review-session-summary';
import { SidebarToggle } from '../../internal/layout/sidebar-toggle';
import {
  projectSessionsRefetchInterval,
  resolveSessionListViewState,
  sessionLastActivityAt,
} from '../../session/actions/project-session-list-helpers';
import { groupSessions, type SessionSection } from '../sidebar/session-grouping';
import { resolveSectionLabels } from '../sidebar/session-section-labels';
import { formatSessionLabel } from '../sidebar/modal/session-labels';
import { useDebounce } from '../../internal/hooks/use-debounced-value';
import { useIsCreatingProjectSession } from '../../internal/hooks/projects/new-session-guard';
import { useLocale, useTranslations } from '../../i18n';
import { cn } from '../../internal/lib/utils';
import {
  selectExpandedIds,
  useSessionExpandedStore,
} from '../../internal/stores/session-expanded-store';
import {
  selectAccessFilters,
  selectAgentFilter,
  selectCollapsedSections,
  selectGroupMode,
  selectHiddenSections,
  selectLabelFilters,
  selectOrderMode,
  selectOwnerFilters,
  selectSourceFilters,
  selectStatusFilters,
  useSessionFilterStore,
} from '../../internal/stores/session-filter-store';
import {
  deleteProjectSession,
  restartProjectSession,
  setSessionArchived,
  stopProjectSession,
  type ProjectSession,
} from '@kortix/sdk';
import {
  qk,
  removeCachedProjectSession,
  useFeatureFlag,
  useProjectSessions,
  useSessionChildren,
} from '@kortix/sdk/react';
import { CaretRightIcon, KanbanIcon, ListIcon, MagnifyingGlassIcon } from '@phosphor-icons/react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { formatDistanceToNowStrict } from 'date-fns';
import { useUiPathname, useUiRouter, useUiSearchParams } from '../../providers/ui-provider';
import { useSessionListActions } from '../../session/actions/use-session-list-actions';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import {
  cachedSessionsScope,
  filterProjectSessions,
  mapWithConcurrency,
  pruneSelection,
  sessionIsDeletable,
  summarizeBulkDelete,
  toggleSelection,
} from './project-sessions-helpers';
import { DeletedSessionRow, getExactFormat } from './deleted-session-row';
import { SessionDetail } from './session-detail';
import {
  SESSION_TABLE_GRID,
  SessionRow,
  SessionTableHead,
  type SessionRowActions,
} from './session-row';
import { SessionsEmptyState } from './sessions-empty-state';
import { SessionsToolbar, type ActiveSessionFilterChip } from './sessions-toolbar';
import {
  matchesAgentFilter,
  parseSessionsUrlState,
  patchSessionsUrlSearch,
  type SessionsLayout,
  type SessionsTab,
} from './sessions-url-state';
import { UNKNOWN_OWNER_KEY } from './session-owner-filters';

const SessionsBoard = lazy(() =>
  import('./sessions-board').then((m) => ({ default: m.SessionsBoard })),
);
const SessionsBulkDeleteDialog = lazy(() =>
  import('./sessions-bulk-delete-dialog').then((m) => ({ default: m.SessionsBulkDeleteDialog })),
);
const ShareSessionModal = lazy(() =>
  import('../sidebar/modal/share-session-modal').then((m) => ({ default: m.ShareSessionModal })),
);
const SessionLabelsModal = lazy(() =>
  import('../sidebar/modal/session-labels-modal').then((m) => ({ default: m.SessionLabelsModal })),
);
const RenameSessionModal = lazy(() =>
  import('../sidebar/modal/rename-session-modal').then((m) => ({ default: m.RenameSessionModal })),
);
const SessionDeleteModal = lazy(() =>
  import('../../session/actions/session-delete-modal').then((m) => ({ default: m.SessionDeleteModal })),
);

const RESTORE_DAYS = 30;
const SURFACE = 'page' as const;
// Match the row padding plus checkbox column, keeping both inside the scroll area.
const SESSION_COLUMN_INSET = 'pl-9';
const SEARCH_DEBOUNCE_MS = 250;
const CHILDREN_PAGE_SIZE = 20;
const DELETE_CONCURRENCY = 4;

const SKELETON_ROW_WIDTHS = ['w-56', 'w-40', 'w-64', 'w-44', 'w-72', 'w-36', 'w-52', 'w-48'];

function SessionListSkeleton() {
  return (
    <div className="space-y-1 pt-2" aria-hidden data-testid="session-list-skeleton">
      {SKELETON_ROW_WIDTHS.map((width) => (
        <div key={width} className={cn(SESSION_TABLE_GRID, 'h-11 px-2')}>
          <span />
          <span className="flex items-center gap-2.5 pr-3">
            <Skeleton className="size-7 shrink-0 rounded-md py-0" />
            <Skeleton className={cn('h-3.5 py-0', width)} />
          </span>
          <Skeleton className="h-3 w-20 py-0 @max-3xl/sessions:hidden" />
          <Skeleton className="h-3 w-14 py-0 @max-3xl/sessions:hidden" />
          <Skeleton className="h-3 w-20 py-0 @max-3xl/sessions:hidden" />
          <Skeleton className="ml-auto h-3 w-8 py-0" />
          <span />
        </div>
      ))}
    </div>
  );
}

function SessionsSection({
  section,
  showHeader,
  open,
  onOpenChange,
  children,
}: {
  section: SessionSection;
  showHeader: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  if (!showHeader) return <div className="space-y-0.5">{children}</div>;

  return (
    <Disclosure
      open={open}
      onOpenChange={onOpenChange}
      className="group/section space-y-0.5"
      transition={{ duration: 0.15, ease: 'easeOut' }}
    >
      <DisclosureTrigger>
        <div className={cn(
          'group/section-header text-muted-foreground flex h-8 cursor-pointer items-center gap-1.5 pr-2 text-xs font-medium',
          SESSION_COLUMN_INSET,
        )}>
          <span className="truncate">{section.label}</span>
          <span className="text-muted-foreground text-xs tabular-nums">
            {section.sessions.length}
          </span>
          <CaretRightIcon
            aria-hidden
            className="size-3 shrink-0 opacity-0 transition-[opacity,transform] duration-normal ease-out group-hover/section-header:opacity-100 group-data-[state=open]/section:rotate-90"
          />
        </div>
      </DisclosureTrigger>
      <DisclosureContent contentClassName="space-y-0.5">{children}</DisclosureContent>
    </Disclosure>
  );
}

function SessionChildrenRows({
  projectId,
  parentId,
  q,
  onChildrenChange,
  renderRow,
}: {
  projectId: string;
  parentId: string;
  q?: string;
  onChildrenChange: (parentId: string, rows: ProjectSession[] | null) => void;
  renderRow: (session: ProjectSession) => ReactNode;
}) {
  const tSidebar = useTranslations('sidebar');
  const children = useSessionChildren(projectId, parentId, { limit: CHILDREN_PAGE_SIZE, q });
  useLayoutEffect(() => {
    onChildrenChange(parentId, children.sessions);
    return () => onChildrenChange(parentId, null);
  }, [parentId, children.sessions, onChildrenChange]);

  if (children.isError && children.sessions.length === 0) {
    return (
      <div className={cn(SESSION_COLUMN_INSET, 'text-destructive/80 py-1 text-xs')}>{tSidebar('sessionList.loadError')}</div>
    );
  }
  if (children.data === undefined) {
    return (
      <div className={SESSION_COLUMN_INSET}>
        <Skeleton className="h-9 py-0" aria-hidden />
      </div>
    );
  }
  return (
    <div className="space-y-0.5" data-session-children={parentId}>
      {children.sessions.map((child) => renderRow(child))}
      {children.hasNextPage && (
        <Button
          variant="ghost"
          size="xs"
          className="text-muted-foreground ml-7"
          disabled={children.isFetchingNextPage}
          onClick={() => children.fetchNextPage()}
        >
          {children.isFetchingNextPage
            ? tSidebar('loadingMore')
            : children.isFetchNextPageError
              ? tSidebar('retry')
              : tSidebar('sessionList.showMore')}
        </Button>
      )}
    </div>
  );
}

export function ProjectSessionsView({ projectId }: { projectId: string }) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tSidebar = useTranslations('sidebar');
  const tFilter = useTranslations('sidebar.filter');
  const tPinArchive = useTranslations('sidebar.pinArchive');
  const tDeleted = useTranslations('sidebar.recentlyDeleted');
  const tSessionDelete = useTranslations('sessionDelete');
  const tBoard = useTranslations('multiAgent.board');
  const locale = useLocale();
  const formatTimestamp = useCallback(
    (value: string): { relative: string; exact: string } => {
      try {
        const date = new Date(value);
        return {
          relative: formatDistanceToNowStrict(date, { addSuffix: false }),
          exact: getExactFormat(locale).format(date),
        };
      } catch {
        return { relative: tI18nComplete.raw('textb764cdc0eab7'), exact: value };
      }
    },
    [locale, tI18nComplete],
  );
  const queryClient = useQueryClient();
  const router = useUiRouter();
  const pathname = useUiPathname();
  const searchParams = useUiSearchParams();
  const channelsOn = useFeatureFlag(projectId, 'chat').enabled;

  // Read URL state as the canonical source for layout, tab, search, and filters.
  const searchString = searchParams?.toString() ?? '';
  const urlState = useMemo(
    () => parseSessionsUrlState(new URLSearchParams(searchString)),
    [searchString],
  );
  const layout = urlState.layout;
  const startedBy = urlState.tab;
  const archivedTab = startedBy === 'archived';
  const deletedTab = startedBy === 'deleted';
  const listInset = layout === 'list' && !deletedTab && SESSION_COLUMN_INSET;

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

  // Local input mirrors URL `?q=` immediately; debounced query writes back to URL
  // and drives the server search so typing never spams history or requests.
  const [search, setSearch] = useState(urlState.q);
  const [seenUrlQ, setSeenUrlQ] = useState(urlState.q);
  if (urlState.q !== seenUrlQ) {
    setSeenUrlQ(urlState.q);
    setSearch(urlState.q);
  }
  const searchQuery = useDebounce(search.trim(), SEARCH_DEBOUNCE_MS);
  const searching = searchQuery.length > 0;

  useEffect(() => {
    if (searchQuery !== search.trim() || searchQuery === urlState.q) return;
    replaceUrl({ q: searchQuery });
  }, [search, searchQuery, urlState.q, replaceUrl]);

  const selectLayout = (next: SessionsLayout) => {
    if (next === layout) return;
    replaceUrl({ layout: next });
  };

  const selectTab = (tab: SessionsTab) => {
    if (tab === startedBy) return;
    setSelected(new Set());
    replaceUrl({ tab });
  };

  const clearPageFilters = (clearSearch = false) => {
    setSelected(new Set());
    if (clearSearch) setSearch('');
    replaceUrl({
      tab: 'all', statuses: [], sources: [], owners: [], access: [], labels: [], agent: null,
      ...(clearSearch ? { q: '' } : {}),
    });
  };

  const searchInputRef = useRef<HTMLInputElement>(null);

  // Restore the menu from the URL before subscribing to user changes. This also
  // handles clearing the last filter on Board or opening a link with no filters.
  useEffect(() => {
    if (layout !== 'list') return;
    const store = useSessionFilterStore.getState();
    store.resetFilters(projectId, SURFACE);
    for (const v of urlState.statuses) store.toggleStatusFilter(projectId, v, SURFACE);
    for (const v of urlState.sources) store.toggleSourceFilter(projectId, v, SURFACE);
    for (const v of urlState.owners) store.toggleOwnerFilter(projectId, v, SURFACE);
    for (const v of urlState.access) store.toggleAccessFilter(projectId, v, SURFACE);
    for (const v of urlState.labels) store.toggleLabelFilter(projectId, v, SURFACE);
    if (urlState.agent) store.setAgentFilter(projectId, urlState.agent, SURFACE);

    return useSessionFilterStore.subscribe((state) => {
      replaceUrl({
        statuses: selectStatusFilters(projectId, SURFACE)(state),
        sources: selectSourceFilters(projectId, SURFACE)(state),
        owners: selectOwnerFilters(projectId, SURFACE)(state),
        access: selectAccessFilters(projectId, SURFACE)(state),
        labels: selectLabelFilters(projectId, SURFACE)(state),
        agent: selectAgentFilter(projectId, SURFACE)(state),
      });
    });
  }, [layout, projectId, urlState, replaceUrl]);

  const [closedInSearch, setClosedInSearch] = useState<{ q: string; ids: string[] }>({
    q: '',
    ids: [],
  });
  const expandedParents = useSessionExpandedStore(selectExpandedIds(projectId));
  const toggleExpandedParent = useSessionExpandedStore((state) => state.toggleExpanded);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [bulkConfirmOpen, setBulkConfirmOpen] = useState(false);
  const [sessionToRename, setSessionToRename] = useState<{ id: string; name: string } | null>(null);
  const [sessionToShare, setSessionToShare] = useState<ProjectSession | null>(null);
  const [sessionToLabel, setSessionToLabel] = useState<ProjectSession | null>(null);
  const [sessionToDelete, setSessionToDelete] = useState<{ id: string; label: string } | null>(
    null,
  );
  const bulkConfirmMounted = useMountAfterOpen(bulkConfirmOpen);
  const shareTarget = useLastTarget(sessionToShare);
  const labelTarget = useLastTarget(sessionToLabel);
  const renameTarget = useLastTarget(sessionToRename);
  const deleteTarget = useLastTarget(sessionToDelete);
  const creatingSession = useIsCreatingProjectSession(projectId);

  const groupMode = useSessionFilterStore(selectGroupMode(projectId, SURFACE));
  const orderMode = useSessionFilterStore(selectOrderMode(projectId, SURFACE));
  const statusFilters = useSessionFilterStore(selectStatusFilters(projectId, SURFACE));
  const sourceFilters = useSessionFilterStore(selectSourceFilters(projectId, SURFACE));
  const ownerFilters = useSessionFilterStore(selectOwnerFilters(projectId, SURFACE));
  const accessFilters = useSessionFilterStore(selectAccessFilters(projectId, SURFACE));
  const labelFilters = useSessionFilterStore(selectLabelFilters(projectId, SURFACE));
  const agentFilter = useSessionFilterStore(selectAgentFilter(projectId, SURFACE));
  const hiddenSections = useSessionFilterStore(selectHiddenSections(projectId, SURFACE));
  const collapsedSections = useSessionFilterStore(selectCollapsedSections(projectId, SURFACE));
  const collapsedSectionSet = useMemo(() => new Set(collapsedSections), [collapsedSections]);
  const toggleSectionCollapsed = useSessionFilterStore((s) => s.toggleSectionCollapsed);
  const toggleStatusFilter = useSessionFilterStore((s) => s.toggleStatusFilter);
  const toggleSourceFilter = useSessionFilterStore((s) => s.toggleSourceFilter);
  const toggleOwnerFilter = useSessionFilterStore((s) => s.toggleOwnerFilter);
  const toggleAccessFilter = useSessionFilterStore((s) => s.toggleAccessFilter);
  const toggleLabelFilter = useSessionFilterStore((s) => s.toggleLabelFilter);
  const setAgentFilter = useSessionFilterStore((s) => s.setAgentFilter);

  const manage = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_MEMBERS_MANAGE);
  const listFilters = {
    parent: archivedTab || deletedTab ? undefined : 'root',
    startedBy: startedBy === 'all' || archivedTab || deletedTab ? undefined : startedBy,
    q: searchQuery || undefined,
    labels: labelFilters.length > 0 ? labelFilters : undefined,
    view: archivedTab ? 'archived' : deletedTab ? 'deleted' : undefined,
  } as const;

  const sessionsQuery = useProjectSessions(projectId, {
    enabled: !manage.isLoading,
    keepPreviousData: true,
    scope: manage.isLoading
      ? (cachedSessionsScope(queryClient, projectId, listFilters) ?? 'visible')
      : manage.allowed
        ? 'project'
        : 'visible',
    ...listFilters,
    refetchInterval: (loaded) =>
      projectSessionsRefetchInterval({
        sessions: loaded,
        hasOpenSession: false,
      }),
    refetchOnWindowFocus: true,
  });

  const invalidateSessions = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: qk.project.sessionsScope(projectId) });
  }, [projectId, queryClient]);

  const sessions = sessionsQuery.sessions;
  const needsYouBySession = useSessionNeedsYouCounts(projectId);

  const visibleSessions = useMemo(() => {
    const filtered = filterProjectSessions(sessions, statusFilters, sourceFilters, tI18nComplete, {
      owners: ownerFilters,
      access: accessFilters,
    });
    if (!agentFilter) return filtered;
    return filtered.filter((session) => matchesAgentFilter(session, agentFilter));
  }, [sessions, statusFilters, sourceFilters, ownerFilters, accessFilters, agentFilter, tI18nComplete]);

  const grouped = useMemo(
    () =>
      groupSessions(
        visibleSessions,
        {
          mode: groupMode,
          order: orderMode,
          reviewCountBySession: needsYouBySession,
          hiddenSections,
          ownerLabels: {
            you: tSidebar('filter.ownerValue.you'),
            unknown: tSidebar('filter.ownerValue.unknown'),
          },
        },
        tI18nComplete,
      ),
    [tSidebar, visibleSessions, groupMode, orderMode, needsYouBySession, hiddenSections, tI18nComplete],
  );

  // Build readable active filter chips so every applied facet is visible & 1-click removable.
  const activeFilterChips = useMemo<ActiveSessionFilterChip[]>(() => {
    const chips: ActiveSessionFilterChip[] = [];
    const sectionLabels = resolveSectionLabels(tFilter);
    const ownerNameByKey = new Map<string, string>();
    for (const s of sessions) {
      if (s.created_by) {
        ownerNameByKey.set(
          s.created_by,
          s.is_owner ? tFilter('ownerValue.you') : (s.owner_name ?? s.owner_email ?? s.created_by),
        );
      }
    }
    if (agentFilter) {
      chips.push({
        key: `agent:${agentFilter}`,
        category: tI18nComplete.raw('text11b39c93777e'),
        label: agentDisplayName(agentFilter),
        onRemove: () => setAgentFilter(projectId, null, SURFACE),
      });
    }
    for (const status of statusFilters) {
      chips.push({
        key: `status:${status}`,
        category: tFilter('status'),
        label: tFilter(`statusValue.${status}`),
        onRemove: () => toggleStatusFilter(projectId, status, SURFACE),
      });
    }
    for (const source of sourceFilters) {
      const label = source === 'shared' ? tFilter('sourceValue.shared') : (sectionLabels[source] ?? source);
      chips.push({
        key: `source:${source}`,
        category: tFilter('source'),
        label,
        onRemove: () => toggleSourceFilter(projectId, source, SURFACE),
      });
    }
    for (const label of labelFilters) {
      chips.push({
        key: `label:${label}`,
        category: tFilter('labels'),
        label: formatSessionLabel(label),
        onRemove: () => toggleLabelFilter(projectId, label, SURFACE),
      });
    }
    for (const owner of ownerFilters) {
      const label =
        owner === UNKNOWN_OWNER_KEY
          ? tFilter('ownerValue.unknown')
          : (ownerNameByKey.get(owner) ?? owner);
      chips.push({
        key: `owner:${owner}`,
        category: tFilter('owner'),
        label,
        onRemove: () => toggleOwnerFilter(projectId, owner, SURFACE),
      });
    }
    for (const access of accessFilters) {
      chips.push({
        key: `access:${access}`,
        category: tFilter('access'),
        label: tFilter(`accessValue.${access}`),
        onRemove: () => toggleAccessFilter(projectId, access, SURFACE),
      });
    }
    return chips;
  }, [
    agentFilter,
    statusFilters,
    sourceFilters,
    labelFilters,
    ownerFilters,
    accessFilters,
    sessions,
    projectId,
    tFilter,
    tI18nComplete,
    setAgentFilter,
    toggleStatusFilter,
    toggleSourceFilter,
    toggleLabelFilter,
    toggleOwnerFilter,
    toggleAccessFilter,
  ]);

  const timestamps = useMemo(() => {
    const map = new Map<string, { relative: string; exact: string }>();
    for (const session of sessions) {
      map.set(session.session_id, formatTimestamp(sessionLastActivityAt(session)));
    }
    return map;
  }, [sessions, formatTimestamp]);

  // The paged list contains parents only. Include loaded children while their group is mounted.
  const [childRows, setChildRows] = useState(() => new Map<string, ProjectSession[]>());
  const onChildrenChange = useCallback((parentId: string, rows: ProjectSession[] | null) => {
    setChildRows((current) => {
      const next = new Map(current);
      if (rows) next.set(parentId, rows);
      else next.delete(parentId);
      return next;
    });
  }, []);
  const selectableSessions = useMemo(() => {
    const rows = grouped.sections.flatMap((section) =>
      grouped.showHeaders && collapsedSectionSet.has(section.id) ? [] : section.sessions,
    );
    return rows
      .flatMap((row) => [row, ...(childRows.get(row.session_id) ?? [])])
      .filter(sessionIsDeletable);
  }, [grouped, collapsedSectionSet, childRows]);

  const showingStaleDeletedTransition =
    sessionsQuery.isPlaceholderData &&
    (deletedTab
      ? sessions.some((session) => !session.deleted_at)
      : sessions.some((session) => Boolean(session.deleted_at)));

  const listState = resolveSessionListViewState({
    hasData: sessionsQuery.data !== undefined && !showingStaleDeletedTransition,
    isError: sessionsQuery.isError,
    totalCount: sessions.length,
    visibleCount: visibleSessions.length,
    serverFiltered: labelFilters.length > 0,
    scanning: sessionsQuery.isScanning,
    hasMore: sessionsQuery.hasNextPage,
  });

  const loadMoreButton = (
    <div className="flex justify-center pb-2">
      <Button
        variant="outline"
        disabled={sessionsQuery.isFetchingNextPage}
        onClick={() => sessionsQuery.fetchNextPage()}
      >
        {sessionsQuery.isFetchingNextPage
          ? tSidebar('loadingMore')
          : sessionsQuery.isFetchNextPageError
            ? tSidebar('retry')
            : tSidebar('loadMoreSessions')}
      </Button>
    </div>
  );

  const visibleSelection = useMemo(
    () => (selected.size === 0 ? selected : pruneSelection(selected, selectableSessions)),
    [selected, selectableSessions],
  );

  // A hidden selection must not come back when the group reopens.
  useLayoutEffect(() => {
    if (visibleSelection !== selected) setSelected(visibleSelection);
  }, [selected, visibleSelection]);

  const clearSelection = useCallback(() => {
    setSelected(new Set());
  }, []);

  // Escape clears selection; "/" focuses the inline search bar.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && visibleSelection.size > 0) {
        clearSelection();
        return;
      }
      if (layout !== 'list' || event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) {
        return;
      }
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
  }, [layout, visibleSelection.size, clearSelection]);

  const restartMutation = useMutation({
    mutationFn: ({ sessionId }: { sessionId: string; label: string }) =>
      restartProjectSession(projectId, sessionId),
    onSuccess: (_data, { label }) => {
      successToast(tI18nComplete('textdd465809683b', { value0: label }));
      invalidateSessions();
    },
    onError: (error) =>
      errorToast(error instanceof Error ? error.message : tI18nComplete.raw('text1604d2906a45')),
  });

  const stopMutation = useMutation({
    mutationFn: ({ sessionId }: { sessionId: string; label: string }) =>
      stopProjectSession(projectId, sessionId),
    onSuccess: (_data, { label }) => {
      successToast(tI18nComplete('textb86777c5ad5c', { value0: label }));
      invalidateSessions();
    },
    onError: (error) =>
      errorToast(error instanceof Error ? error.message : tI18nComplete.raw('texte0e30badc30c')),
  });

  const bulkDeleteMutation = useMutation({
    mutationFn: async (sessionIds: string[]) => {
      const results = await mapWithConcurrency(
        sessionIds,
        DELETE_CONCURRENCY,
        async (sessionId) => {
          try {
            await deleteProjectSession(projectId, sessionId);
            return { sessionId, ok: true };
          } catch {
            return { sessionId, ok: false };
          }
        },
      );
      return summarizeBulkDelete(results, tI18nComplete);
    },
    onMutate: (sessionIds) => {
      const [restore] = sessionIds.map((sessionId) =>
        removeCachedProjectSession(queryClient, projectId, sessionId),
      );
      return restore;
    },
    onSuccess: (summary, _sessionIds, restore) => {
      if (summary.failed.length > 0) {
        restore?.();
        for (const sessionId of summary.succeeded) {
          removeCachedProjectSession(queryClient, projectId, sessionId);
        }
      }
      if (summary.failed.length === 0) successToast(summary.message);
      else if (summary.succeeded.length === 0) errorToast(summary.message);
      else warningToast(summary.message);

      setBulkConfirmOpen(false);
      clearSelection();
      invalidateSessions();
    },
    onError: (error, _sessionIds, restore) => {
      restore?.();
      errorToast(error instanceof Error ? error.message : tI18nComplete.raw('text928228f0f221'));
      setBulkConfirmOpen(false);
    },
  });

  const bulkArchiveMutation = useMutation({
    mutationFn: async ({ sessionIds, archived }: { sessionIds: string[]; archived: boolean }) => {
      const results = await mapWithConcurrency(sessionIds, DELETE_CONCURRENCY, async (sessionId) => {
        try {
          await setSessionArchived(projectId, sessionId, archived);
          return true;
        } catch {
          return false;
        }
      });
      const succeeded = results.filter(Boolean).length;
      return { archived, succeeded, failed: results.length - succeeded };
    },
    onSuccess: ({ archived, succeeded, failed }) => {
      if (succeeded > 0) {
        successToast(tPinArchive(archived ? 'bulkArchived' : 'bulkUnarchived', { count: succeeded }));
      }
      if (failed > 0) errorToast(tPinArchive('bulkFailed', { count: failed }));
      clearSelection();
      invalidateSessions();
    },
  });

  const listActions = useSessionListActions(projectId);

  const restoreMutation = useMutation({
    mutationFn: async (session: ProjectSession) => {
      const { restoreWhenRemoved } = await import('../../session/actions/session-delete-modal');
      return restoreWhenRemoved(projectId, session.session_id);
    },
    onSuccess: (_result, session) => {
      successToast(tSessionDelete('restored'), {
        actions: [
          {
            label: tDeleted('openSession'),
            onClick: () => router.push(uiRoutes().session(projectId, session.session_id)),
          },
        ],
      });
      invalidateSessions();
    },
    onError: (err) => {
      errorToast(err instanceof Error && err.message ? err.message : tSessionDelete('restoreFailed'));
    },
  });
  const restoreSession = restoreMutation.mutate;

  const restart = restartMutation.mutate;
  const stop = stopMutation.mutate;
  const rowActions: SessionRowActions = useMemo(
    () => ({
      onRename: (id, name) => setSessionToRename({ id, name }),
      onEditLabels: setSessionToLabel,
      onShare: setSessionToShare,
      onDelete: (id, label) => setSessionToDelete({ id, label }),
      onRestart: (sessionId, label) => restart({ sessionId, label }),
      onStop: (sessionId, label) => stop({ sessionId, label }),
      onPin: (sessionId, pinned) => void listActions.setPinned(sessionId, pinned),
      onArchive: (sessionId, archived) => void listActions.setArchived(sessionId, archived),
    }),
    [restart, stop, listActions],
  );

  const handleToggleOpen = useCallback((sessionId: string, open: boolean) => {
    setExpanded(open ? sessionId : null);
  }, []);
  const handleToggleSelect = useCallback((sessionId: string) => {
    setSelected((current) => toggleSelection(current, sessionId));
  }, []);

  const allSelected =
    selectableSessions.length > 0 && visibleSelection.size === selectableSessions.length;
  const selectedCount = bulkDeleteMutation.isPending
    ? bulkDeleteMutation.variables.length
    : visibleSelection.size;

  const toggleSelectAll = useCallback(() => {
    if (allSelected) clearSelection();
    else setSelected(new Set(selectableSessions.map((session) => session.session_id)));
  }, [allSelected, clearSelection, selectableSessions]);

  const expandedParentSet = useMemo(() => new Set(expandedParents), [expandedParents]);
  const closedInSearchSet = useMemo(
    () => new Set(closedInSearch.q === searchQuery ? closedInSearch.ids : []),
    [closedInSearch, searchQuery],
  );
  const childMatchSessionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const session of sessions) {
      if (session.search_match === 'child') ids.add(session.session_id);
    }
    return ids;
  }, [sessions]);

  const isParentOpen = (session: ProjectSession) => {
    if (searching && session.search_match === 'child') {
      return !closedInSearchSet.has(session.session_id);
    }
    return expandedParentSet.has(session.session_id);
  };
  const handleToggleChildren = useCallback(
    (sessionId: string) => {
      if (searching && childMatchSessionIds.has(sessionId)) {
        setClosedInSearch((prev) => {
          const ids = prev.q === searchQuery ? prev.ids : [];
          return {
            q: searchQuery,
            ids: ids.includes(sessionId) ? ids.filter((id) => id !== sessionId) : [...ids, sessionId],
          };
        });
        return;
      }
      toggleExpandedParent(projectId, sessionId);
    },
    [searching, childMatchSessionIds, searchQuery, toggleExpandedParent, projectId],
  );

  const renderRow = (session: ProjectSession, topLevel = false): ReactNode => {
    const time = timestamps.get(session.session_id) ?? formatTimestamp(sessionLastActivityAt(session));
    const isOpen = expanded === session.session_id;
    const childCount = topLevel ? (session.child_count ?? 0) : 0;
    const childrenOpen = childCount > 0 && isParentOpen(session);
    return (
      <div
        key={session.session_id}
        className={cn(
          'space-y-0.5',
          // One quiet surface holds a row with whatever it opened.
          (childrenOpen || isOpen) && 'bg-foreground/[0.025] rounded-xl',
        )}
      >
        <SessionRow
          session={session}
          time={time}
          open={isOpen}
          onToggleOpen={handleToggleOpen}
          hasSelection={selectedCount > 0}
          selected={visibleSelection.has(session.session_id)}
          canSelect={!deletedTab}
          onToggleSelect={handleToggleSelect}
          restarting={
            restartMutation.isPending && restartMutation.variables?.sessionId === session.session_id
          }
          stopping={
            stopMutation.isPending && stopMutation.variables?.sessionId === session.session_id
          }
          actions={rowActions}
          needsYouCount={needsYouBySession[session.session_id] ?? 0}
          isChild={!topLevel}
          childCount={childCount}
          childrenOpen={childrenOpen}
          onToggleChildren={
            // Opening the children closes the details, so the first child sits
            // directly under its parent.
            isOpen && !childrenOpen
              ? (id) => {
                  handleToggleOpen(id, false);
                  handleToggleChildren(id);
                }
              : handleToggleChildren
          }
        >
          {isOpen ? (
            <SessionDetail
              projectId={projectId}
              session={session}
              formatted={{
                created: formatTimestamp(session.created_at).exact,
                deleted: session.deleted_at ? formatTimestamp(session.deleted_at).exact : null,
              }}
            />
          ) : null}
        </SessionRow>
        {childrenOpen ? (
          <SessionChildrenRows
            projectId={projectId}
            parentId={session.session_id}
            onChildrenChange={onChildrenChange}
            q={searching && session.search_match === 'child' ? searchQuery : undefined}
            renderRow={(child) => renderRow(child)}
          />
        ) : null}
      </div>
    );
  };

  const bulkBusy = bulkDeleteMutation.isPending || bulkArchiveMutation.isPending;
  const selectionBarActions = useMemo<ActionBarAction[]>(() => {
    const items: ActionBarAction[] = [
      {
        id: 'select-all',
        label: allSelected
          ? tI18nComplete.raw('text83b12c2216ef')
          : tI18nComplete.raw('text1fc9a387654d'),
        disabled: selectableSessions.length === 0,
        onSelect: toggleSelectAll,
      },
      {
        id: 'archive',
        label: tPinArchive(archivedTab ? 'bulkUnarchive' : 'bulkArchive'),
        loading: bulkArchiveMutation.isPending,
        onSelect: () =>
          bulkArchiveMutation.mutate({ sessionIds: [...visibleSelection], archived: !archivedTab }),
      },
      {
        id: 'delete',
        label: tI18nComplete.raw('texte2d0a54968ea'),
        tone: 'destructive',
        loading: bulkDeleteMutation.isPending,
        onSelect: () => setBulkConfirmOpen(true),
      },
    ];
    return items;
  }, [
    allSelected,
    archivedTab,
    bulkArchiveMutation,
    bulkDeleteMutation.isPending,
    selectableSessions.length,
    tI18nComplete,
    tPinArchive,
    toggleSelectAll,
    visibleSelection,
  ]);

  return (
    <>
      <div className="relative flex h-full min-h-0 flex-col overflow-hidden">
        <SidebarToggle placement="floating" />
        <div className="@container/sessions mx-auto flex min-h-0 w-full min-w-0 max-w-5xl flex-1 flex-col px-4 pb-4 sm:px-6">
          <header className={cn(
            'flex shrink-0 items-center justify-between gap-3 pt-2 pb-3 md:pt-6',
            listInset || 'max-md:pl-10',
          )}>
            <h2 className="text-foreground text-xl font-medium">
              {tI18nComplete.raw('text6fa3cbf451b2')}
            </h2>
            <ButtonGroup aria-label={tBoard('layoutLabel')}>
              <Button
                type="button"
                variant={layout === 'list' ? 'secondary' : 'outline'}
                className="relative pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-2"
                aria-pressed={layout === 'list'}
                onClick={() => selectLayout('list')}
              >
                <ListIcon />
                {tBoard('layoutList')}
              </Button>
              <Button
                type="button"
                variant={layout === 'board' ? 'secondary' : 'outline'}
                className="relative pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-2"
                aria-pressed={layout === 'board'}
                onClick={() => selectLayout('board')}
              >
                <KanbanIcon />
                {tBoard('layoutBoard')}
              </Button>
            </ButtonGroup>
          </header>
          {layout === 'board' ? (
            <Suspense fallback={<SessionListSkeleton />}>
              <SessionsBoard projectId={projectId} />
            </Suspense>
          ) : (
            <>
              <div className={cn('shrink-0 pt-1 pb-2', listInset)}>
                <SessionsToolbar
                  projectId={projectId}
                  sessions={sessions}
                  reviewCountBySession={needsYouBySession}
                  search={search}
                  onSearchChange={setSearch}
                  searchInputRef={searchInputRef}
                  activeFilters={activeFilterChips}
                  scope={startedBy}
                  onScopeChange={selectTab}
                  onClearAllFilters={() => clearPageFilters()}
                  creatingSession={creatingSession}
                  showNewSession={!channelsOn}
                />
              </div>

              {listState === 'loading' ? (
                <SessionListSkeleton />
              ) : listState === 'error' ? (
                <ErrorState
                  size="sm"
                  title={tI18nComplete.raw('textb6d85433a7ee')}
                  description={
                    sessionsQuery.error instanceof Error ? sessionsQuery.error.message : undefined
                  }
                  action={
                    <Button variant="outline" onClick={() => sessionsQuery.refetch()}>
                      {tI18nComplete.raw('text942087cc2d41')}
                    </Button>
                  }
                />
              ) : listState === 'more' ? (
                <div className="pt-6">{loadMoreButton}</div>
              ) : listState === 'empty' && !searching && archivedTab ? (
                <EmptyState size="sm" title={tPinArchive('empty')} />
              ) : listState === 'empty' && !searching && deletedTab ? (
                <EmptyState size="sm" title={tDeleted('empty', { days: RESTORE_DAYS })} />
              ) : deletedTab && listState !== 'empty' ? (
                <div className="relative min-h-0 flex-1">
                  <div className="absolute inset-0">
                    <FadedScrollArea fadeColor="from-background" className="pt-2">
                      <div className="space-y-1 pb-6" aria-live="polite" data-recently-deleted>
                        {sessions.map((session) => (
                          <DeletedSessionRow
                            key={session.session_id}
                            session={session}
                            restoring={
                              restoreMutation.isPending &&
                              restoreMutation.variables?.session_id === session.session_id
                            }
                            onRestore={restoreSession}
                          />
                        ))}
                        {sessionsQuery.hasNextPage && loadMoreButton}
                      </div>
                    </FadedScrollArea>
                  </div>
                </div>
              ) : listState === 'empty' && !searching && startedBy === 'all' && activeFilterChips.length === 0 ? (
                <SessionsEmptyState className="flex-1 pb-24" />
              ) : grouped.sections.length === 0 || listState === 'empty' ? (
                <EmptyState
                  size="sm"
                  icon={MagnifyingGlassIcon}
                  title={tI18nComplete.raw('text2732406e3be5')}
                  description={
                    visibleSessions.length > 0
                      ? tI18nComplete.raw('text67f2187d81d7')
                      : tI18nComplete.raw('text2749b54ef956')
                  }
                  action={
                    <Button
                      variant="outline"
                      onClick={() => clearPageFilters(true)}
                    >
                      {tI18nComplete.raw('text7179ea0035fc')}
                    </Button>
                  }
                />
              ) : (
                <div className="relative min-h-0 flex-1">
                  <div className="absolute inset-0">
                    <FadedScrollArea fadeColor="from-background">
                      <div
                        role="table"
                        aria-label={tI18nComplete.raw('text6fa3cbf451b2')}
                        className={cn(
                          'min-w-0 pb-16 transition-opacity duration-fast',
                          sessionsQuery.isPlaceholderData && 'opacity-70',
                        )}
                        aria-live="polite"
                      >
                        <SessionTableHead
                          selectedCount={selectedCount}
                          selectableCount={selectableSessions.length}
                          allSelected={allSelected}
                          onToggleSelectAll={toggleSelectAll}
                        />
                        <div className="space-y-3 pt-2">
                          {grouped.sections.map((section) => (
                            <SessionsSection
                              key={section.id}
                              section={section}
                              showHeader={grouped.showHeaders}
                              open={!collapsedSectionSet.has(section.id)}
                              onOpenChange={() => toggleSectionCollapsed(projectId, section.id, SURFACE)}
                            >
                              {section.sessions.map((session) => renderRow(session, true))}
                            </SessionsSection>
                          ))}
                          {sessionsQuery.hasNextPage && loadMoreButton}
                        </div>
                      </div>
                    </FadedScrollArea>
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        {/* Floating bottom ActionBar on selection — exact Settings → People UX */}
        {layout === 'list' && !deletedTab && selectedCount > 0 ? (
          <ActionBarDock>
            <ActionBar
              title={`${selectedCount} ${tI18nComplete.raw('textd7cbbb688b2e')}`}
              actions={selectionBarActions}
              busy={bulkBusy}
              close={{
                label: tI18nComplete.raw('text22206bc67806'),
                onSelect: clearSelection,
              }}
            />
          </ActionBarDock>
        ) : null}
      </div>

      {bulkConfirmMounted ? (
        <Suspense fallback={null}>
          <SessionsBulkDeleteDialog
            count={selectedCount}
            open={bulkConfirmOpen}
            isPending={bulkDeleteMutation.isPending}
            onOpenChange={setBulkConfirmOpen}
            onConfirm={() => bulkDeleteMutation.mutate([...visibleSelection])}
          />
        </Suspense>
      ) : null}

      {shareTarget ? (
        <Suspense fallback={null}>
          <ShareSessionModal
            projectId={projectId}
            session={shareTarget}
            open={!!sessionToShare}
            onOpenChange={(open) => !open && setSessionToShare(null)}
            onSaved={invalidateSessions}
          />
        </Suspense>
      ) : null}
      {labelTarget ? (
        <Suspense fallback={null}>
          <SessionLabelsModal
            projectId={projectId}
            session={labelTarget}
            open={!!sessionToLabel}
            onOpenChange={(open) => !open && setSessionToLabel(null)}
          />
        </Suspense>
      ) : null}
      {renameTarget ? (
        <Suspense fallback={null}>
          <RenameSessionModal
            projectId={projectId}
            sessionId={renameTarget.id}
            currentName={renameTarget.name}
            open={!!sessionToRename}
            onOpenChange={(open) => !open && setSessionToRename(null)}
          />
        </Suspense>
      ) : null}
      {deleteTarget ? (
        <Suspense fallback={null}>
          <SessionDeleteModal
            projectId={projectId}
            sessionId={deleteTarget.id}
            sessionLabel={deleteTarget.label}
            open={!!sessionToDelete}
            onOpenChange={(open) => !open && setSessionToDelete(null)}
            onDeleted={invalidateSessions}
          />
        </Suspense>
      ) : null}
    </>
  );
}
