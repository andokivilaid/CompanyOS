/**
 * ProjectSessionsPage — every session of a project, at `/projects/[id]/sessions`
 * (opened from the project drawer's Search row, `autoFocusSearch` true so the
 * field is already focused; a session row's own navigation opens it without
 * that focus).
 *
 *   header   `PageHeader` (Jay, 2026-09-22): hamburger, "Sessions" title, and
 *            a Filter action at the right — the same header every other
 *            project tool page uses.
 *   search   SearchListHeader. Server-side (`q`, debounced 250 ms) over every
 *            session the viewer may see: title, starter, session id. A parent
 *            that matched only through a child opens on that child.
 *   scope    All / Mine / Shared / Automated chips: `started_by` (KRTX-639).
 *            All is every session, whatever started it: the drawer leaves
 *            Slack-started sessions out, so this page is the way to them
 *            (KRTX-5918).
 *   filter   Filter sheet (`SettingsGroup` of toggleable status rows: Needs
 *            you / Running / Stopped / Failed; Running covers starting
 *            sessions). Empty selection shows every status; toggling narrows
 *            the timeline to just the checked ones. Basic on purpose — no
 *            date range or sort, unlike web's fuller filter panel. Picked
 *            statuses show as a chip under the search field; the chip, the
 *            sheet and the no-match state share one Reset (search + statuses).
 *            Search and filter live in `useSessionFilterStore` per project, so
 *            they survive opening a session and coming back (KRTX-250).
 *   archived The filter sheet's Archived row (KRTX-2418) swaps the list for
 *            the viewer's archived sessions (`view: 'archived'`), sub-agent
 *            ones too; scope, search and statuses still narrow it. The chip
 *            under the search names it, and Reset returns to the list. Long
 *            press, then Unarchive. Empty: "Sessions you archive will show up
 *            here."
 *   list     Today / Yesterday / This week / Older, each a group of
 *            `SettingsRow`s (the settings screens' layout); a group's title
 *            shows only when more than one group has sessions. One virtualised
 *            list item per row (`SettingsGroupItem`) and per group title
 *            (`sessionListItems`), so a long "Older" group mounts only what
 *            is on screen.
 *            Rows are top-level sessions. Row: status mark · title · starter
 *            (`initiator`: name, trigger slug, channel, API key) · child count
 *            and caret · time. A tap on the caret loads the children 20 at a
 *            time inside the tile ("Show more"). Its sub-session
 *            rows always follow inside the same tile, joined by a connector
 *            under the status mark, titles on the parent title's edge, time
 *            at the far right (`SubsessionTree`); a tap opens the parent
 *            session on that sub-session.
 *            A page can be empty and still carry a cursor (KRTX-1727): the
 *            list reads past such pages on its own, then offers "Show older
 *            sessions", never "No sessions yet".
 *   button   New session, pinned at the bottom right over a fade of the page:
 *            the project drawer's bottom bar (`PinnedBar`). The list scrolls
 *            under it. It returns to project home, whose composer starts the
 *            session.
 *   iOS      Search and New session share the bottom bar (`BottomSearchBar`):
 *            the search circle bottom left, the New session pill bottom
 *            right; no search field under the header. `autoFocusSearch`
 *            opens it expanded and focused.
 *
 * Tap a row → the session opens in the view route, which replaces this page
 * (useCoveringRoute), so the stack stays one screen over project home.
 * Long press → `SessionActionsSheet` (Rename, Share, Pin, Archive, Restart
 * sandbox, Stop, Delete), opened through `openSessionActions` on `ProjectRouteValue` — the
 * same sheet instance the thread's `···` and the drawer's session-row long
 * press use (COR-140 Task 5, `components/session/SessionActionsSheet.tsx`).
 * iOS with the native module: the long press opens the system context menu
 * instead (`NativeContextMenu`, the drawer rows' menu: `useSessionContextMenu`),
 * and the row lifts out of its tile.
 *
 * The list is always newest activity first (no sort control). Title, status,
 * grouping, relative time, search and status filtering all come from
 * lib/session/session-list (unit-tested).
 */

import * as React from 'react';
import {
  FlatList,
  StyleSheet,
  View,
  type LayoutChangeEvent,
  type ListRenderItem,
  type TextInputInstance,
  type ViewProps,
} from 'react-native';
import {
  createAnimatedComponent,
  useAnimatedStyle,
  type AnimatedProps,
  type FlatListPropsWithLayout,
} from 'react-native-reanimated';
import { useTranslation } from 'react-i18next';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useColorScheme } from 'nativewind';
import { useIsFocused } from 'expo-router/react-navigation';
import { directSubsessions } from '@kortix/sdk';
import { useSessionsNeedingInput } from '@kortix/sdk/react';
import { PlusIcon, XIcon } from '@/lib/icons';

import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { PixelDeadFlower } from '@/components/kortix/PixelDeadFlower';
import { AppRefreshControl } from '@/components/kortix/refresh-control';
import {
  CollapsibleLargeHeader,
  CollapsibleLargeTitle,
  useCollapsibleHeaderScroll,
} from '@/components/kortix/collapsible-large-header';
import { PinnedBar, usePinnedBarInset } from '@/components/kortix/pinned-bar';
import { SearchListHeader } from '@/components/kortix/search-list-header';
import { BottomSearchBar, useBottomSearchInset, usesBottomSearch } from '@/components/kortix/bottom-search-bar';
import { SettingsGroupItem, SettingsNoSeparator, SettingsRow } from '@/components/kortix/settings-list';
import { useCoveringRoute, useProjectDrawerOpen, useProjectRoute } from '@/components/session/ProjectRoutes';
import { SessionStatusMark } from '@/components/session/SessionStatusMark';
import { SessionsFilterDropdown } from '@/components/session/SessionsFilterDropdown';
import {
  SubsessionCountBadge,
  SubsessionTree,
  SubsessionTreeMemory,
  subsessionCountLabel,
} from '@/components/session/SessionSubsessionTree';
import { ExpandControl, SessionChildren, StarterLabel } from '@/components/session/SessionTreeParts';
import { useSessionStarterOf } from '@/components/session/DrawerSessionRows';
import { useSessionContextMenu } from '@/components/session/use-session-actions';
import { NativeContextMenu } from '@/modules/kortix-context-menu';
import { haptics } from '@/lib/haptics';
import { useProjectSessionsPaged } from '@/lib/projects/hooks';
import { sessionListState, shouldLoadMoreSessions } from '@/lib/session/session-pages';
import {
  SESSION_SCOPES,
  childCountOf,
  isParentExpanded,
  searchQueryParam,
  sessionsPageFilter,
  sessionsPageRows,
  type SessionScope,
} from '@/lib/session/session-tree';
import { useAuthContext } from '@/contexts';
import { useDebouncedValue } from '@/lib/ui/use-debounced-value';
import { parentKey, useSessionTreeStore } from '@/stores/session-tree-store';
import { needsYouBySession, type NeedsYouWaitingOn } from '@/lib/session/needs-you';
import { useReviewNeedsYou } from '@/lib/review/use-review';
import type { ProjectSession } from '@/lib/projects/projects-client';
import type { SessionStarter } from '@/lib/session/session-tree';
import {
  showSubsessionCountBadge,
  filterSessionsByStatus,
  groupSessionsByActivity,
  sessionDisplayStatus,
  sessionDisplayTitle,
  sessionLastActivityAt,
  sessionStatusFilterSummary,
  sessionStatusLabel,
  shortRelative,
  spokenRelative,
  type SessionStatusFilter,
} from '@/lib/session/session-list';
import { THEME, withAlpha } from '@/lib/utils/theme';
import { EMPTY_SESSION_FILTER, useSessionFilterStore } from '@/stores/session-filter-store';

/** Relative times ("5m") re-render on this interval so they do not freeze. */
const NOW_TICK_MS = 60_000;
/**
 * The clock, floored to the tick (KRTX-2879). The labels and groups are
 * minute-grained, so a poll in the same minute keeps `now` and the memoized
 * rows skip the render; an exact `Date.now()` re-rendered every row per poll.
 */
const tickNow = () => Math.floor(Date.now() / NOW_TICK_MS) * NOW_TICK_MS;
/** `Button size="lg"`: the pinned New session button, as in the project drawer. */
const NEW_SESSION_BUTTON_HEIGHT = 44;

const sessionListItemKey = (item: SessionListItem) => item.key;

/** The search field waits this long after the last keystroke before it asks the server. */
const SEARCH_DEBOUNCE_MS = 250;

/** Space between two groups: the settings screens' 18pt. */
const GROUP_GAP = 18;
const LIST_STYLE = { flex: 1 } as const;

const AnimatedSessionFlatList = (
  typeof createAnimatedComponent === 'function'
    ? createAnimatedComponent(FlatList) ?? FlatList
    : FlatList
) as unknown as React.ComponentType<FlatListPropsWithLayout<SessionListItem>>;

const AnimatedOverlayView = (
  typeof createAnimatedComponent === 'function'
    ? createAnimatedComponent(View) ?? View
    : View
) as unknown as React.ComponentType<AnimatedProps<ViewProps>>;

// ── Row ──────────────────────────────────────────────────────────────────────

interface SessionRowProps {
  session: ProjectSession;
  now: number;
  isDark: boolean;
  /** A sub-agent session (spawned by another session in this group, COR-162):
   *  indented under its parent with a continuous curved connector touching both
   *  the parent ring's bottom edge and this child ring's left edge. */
  nested?: boolean;
  /** True when another sibling child (or "Show more") follows below this child row. */
  trunkBelow?: boolean;
  /** What waits on the user in this session: review-inbox items, open agent
   *  questions, approvals (`needsYouBySession`). > 0 marks it `needs-you`. */
  needsYouCount: number;
  /** What the wait blocks: picks the needs-you glyph (question or diff). */
  needsYouWaitingOn?: NeedsYouWaitingOn;
  /** Who started the run (`initiator`), after the title. */
  starter?: SessionStarter;
  /** The parent's children show under it (KRTX-639); `undefined` = no children. */
  childRows?: React.ReactNode;
  expanded?: boolean;
  onToggleChildren?: (session: ProjectSession) => void;
  /** A row tap opens the session on its root; a sub-session row passes that sub-session's id. */
  onOpen: (session: ProjectSession, focusRuntimeId?: string) => void;
  onActions: (session: ProjectSession) => void;
}

/**
 * Exact `SettingsRow` + `SessionStatusMark` geometry:
 * - `SettingsRow` leading padding (`ROW_PAD_START`) = 22pt, leading slot = 20pt.
 * - Parent status ring center X = 22 + 10 = 32pt; ring radius = 7pt (14pt ring).
 * - Child status ring shifts right by `CHILD_RING_INDENT` (22pt) so its center
 *   is at 54pt and its left edge sits at 54 - 7 = 47pt.
 * - A 1.5pt connector stroke (matching `RingGlyph`'s 1.5pt border) runs from
 *   the parent ring's bottom edge (`50% + 7pt`) straight down along `x = 32pt`
 *   and curves smoothly (`borderBottomLeftRadius: 10`) into the child ring's
 *   exact left edge (`x = 47pt`, `y = 50%`).
 */
const RING_RADIUS = 7;
const TREE_STROKE = 1.5;
const PARENT_TRUNK_X = 22 + 10;
const CHILD_RING_INDENT = 22;
const CHILD_RING_LEFT_X = PARENT_TRUNK_X + CHILD_RING_INDENT - RING_RADIUS;
const TRUNK_LEFT = PARENT_TRUNK_X - TREE_STROKE / 2;
const ELBOW_WIDTH = CHILD_RING_LEFT_X - TRUNK_LEFT + 0.5;
const TRUNK_X_TOP_LEVEL = PARENT_TRUNK_X;
const TEXT_X_TOP_LEVEL = 22 + 20 + 19;

/**
 * One `SettingsRow`: status mark · title · time (· sub-session count). No
 * chevron: the time holds the right edge. When expanded with child sessions,
 * parent and children share a distinct secondary tinted container joined by a
 * continuous curved connector between their status rings.
 */
const SessionRow = React.memo(function SessionRow({
  session,
  now,
  isDark,
  nested = false,
  trunkBelow = false,
  needsYouCount,
  needsYouWaitingOn,
  starter,
  childRows,
  expanded = false,
  onToggleChildren,
  onOpen,
  onActions,
}: SessionRowProps) {
  const childCount = childCountOf(session);
  const title = sessionDisplayTitle(session);
  const status = sessionDisplayStatus(session, needsYouCount);
  const lastActivity = sessionLastActivityAt(session);
  const subsessions = React.useMemo(() => directSubsessions(session), [session]);
  const subsessionCount = subsessions.length;
  const openSubsession = React.useCallback(
    (childId: string) => onOpen(session, childId),
    [onOpen, session]
  );
  // iOS: the system context menu owns the long press; the row drops its own.
  const nativeMenu = useSessionContextMenu(session);
  const nativeOn = NativeContextMenu != null && nativeMenu != null;
  const accessibilityLabel = [
    title,
    nested ? 'sub-agent session' : null,
    sessionStatusLabel(status),
    spokenRelative(lastActivity, now),
    subsessionCount > 0 ? subsessionCountLabel(subsessionCount) : null,
    starter ? `started by ${starter.label}` : null,
  ]
    .filter(Boolean)
    .join(', ');

  const palette = isDark ? THEME.dark : THEME.light;
  const connectorColor = React.useMemo(
    () =>
      typeof withAlpha === 'function' && palette.mutedForeground?.startsWith('hsl(')
        ? withAlpha(palette.mutedForeground, isDark ? 0.42 : 0.36)
        : palette.border,
    [isDark, palette.border, palette.mutedForeground],
  );
  const showingChildren = Boolean(expanded && childRows && childCount > 0);

  const settingsRow = (
    <SettingsRow
      leading={
        nested ? (
          <View style={{ paddingLeft: CHILD_RING_INDENT }}>
            <SessionStatusMark status={status} waitingOn={needsYouWaitingOn} />
          </View>
        ) : (
          <SessionStatusMark status={status} waitingOn={needsYouWaitingOn} />
        )
      }
      label={title}
      value={shortRelative(lastActivity, now)}
      labelAccessory={
        starter || showSubsessionCountBadge(subsessionCount) ? (
          <View className="flex-row items-center gap-2">
            {starter ? <StarterLabel starter={starter} /> : null}
            {showSubsessionCountBadge(subsessionCount) ? <SubsessionCountBadge count={subsessionCount} /> : null}
          </View>
        ) : undefined
      }
      right={
        childCount > 0 && onToggleChildren ? (
          <ExpandControl
            count={childCount}
            expanded={expanded}
            onToggle={() => onToggleChildren(session)}
            title={title}
          />
        ) : null
      }
      onPress={() => onOpen(session)}
      onLongPress={nativeOn ? undefined : () => onActions(session)}
      longPressLabel={nativeOn ? undefined : 'Session actions'}
      // The native menu has no screen-reader long press: its actions are the
      // row's named actions instead (Rename, Share, Delete, …).
      namedActions={nativeOn ? nativeMenu?.accessibilityActions : undefined}
      onNamedAction={nativeOn ? nativeMenu?.runAccessibilityAction : undefined}
      accessibilityLabel={accessibilityLabel}
      accessibilityHint="Opens the session"
    />
  );
  // Only the row lifts, not its children or sub-session tree; the tile's
  // outer corners are 16pt (`rounded-2xl`).
  const row =
    nativeOn && NativeContextMenu ? (
      <NativeContextMenu actions={nativeMenu.actions} previewCornerRadius={16} onPressAction={nativeMenu.onPressAction}>
        {settingsRow}
      </NativeContextMenu>
    ) : (
      settingsRow
    );

  // Nested child row: wraps the row with the vertical trunk (when siblings
  // follow) and the curved elbow touching the left edge of this child's ring.
  if (nested) {
    return (
      <View style={{ position: 'relative' }}>
        {row}
        {trunkBelow ? (
          <View
            pointerEvents="none"
            style={{
              position: 'absolute',
              top: 0,
              bottom: 0,
              left: TRUNK_LEFT,
              borderLeftWidth: TREE_STROKE,
              borderColor: connectorColor,
            }}
          />
        ) : null}
        <View
          pointerEvents="none"
          style={{
            position: 'absolute',
            top: 0,
            bottom: '50%',
            marginBottom: -TREE_STROKE / 2,
            left: TRUNK_LEFT,
            width: ELBOW_WIDTH,
            borderLeftWidth: TREE_STROKE,
            borderBottomWidth: TREE_STROKE,
            borderBottomLeftRadius: 10,
            borderColor: connectorColor,
          }}
        />
        {subsessionCount > 0 ? (
          <View className="pb-2">
            <SubsessionTree
              parentId={session.session_id}
              subsessions={subsessions}
              parentTitle={title}
              activeRuntimeId={null}
              trunkX={TRUNK_X_TOP_LEVEL + CHILD_RING_INDENT}
              textX={TEXT_X_TOP_LEVEL + CHILD_RING_INDENT}
              now={now}
              onPressSubsession={openSubsession}
            />
          </View>
        ) : null}
      </View>
    );
  }

  if (subsessionCount === 0 && !showingChildren) return row;

  return (
    <View
      style={
        showingChildren
          ? {
              backgroundColor: palette.secondary,
              borderTopWidth: StyleSheet.hairlineWidth,
              borderBottomWidth: StyleSheet.hairlineWidth,
              borderColor: palette.border,
            }
          : undefined
      }>
      <View style={{ position: 'relative' }}>
        {row}
        {showingChildren ? (
          <View
            pointerEvents="none"
            style={{
              position: 'absolute',
              top: '50%',
              marginTop: RING_RADIUS,
              bottom: 0,
              left: TRUNK_LEFT,
              borderLeftWidth: TREE_STROKE,
              borderColor: connectorColor,
            }}
          />
        ) : null}
      </View>
      {showingChildren ? (
        <SettingsNoSeparator>
          <View style={{ paddingBottom: 4 }}>{childRows}</View>
        </SettingsNoSeparator>
      ) : null}
      {/* No thread is open while this page shows (useCoveringRoute), so no
          sub-session row is highlighted. */}
      {subsessionCount > 0 ? (
        <View className="pb-2">
          <SubsessionTree
            parentId={session.session_id}
            subsessions={subsessions}
            parentTitle={title}
            activeRuntimeId={null}
            trunkX={TRUNK_X_TOP_LEVEL}
            textX={TEXT_X_TOP_LEVEL}
            now={now}
            onPressSubsession={openSubsession}
          />
        </View>
      ) : null}
    </View>
  );
});

// ── List items ───────────────────────────────────────────────────────────────

/**
 * One list item: a group title, or one row with its place in its group
 * (`SettingsGroupItem` corners). `first` marks the first item of every group
 * after the first: the group gap goes above it.
 */
export type SessionListItem =
  | { kind: 'title'; key: string; title: string; first: boolean }
  | { kind: 'row'; key: string; session: ProjectSession; index: number; count: number; first: boolean };

/** The groups as one flat list, in order. Titles only when `showHeaders`. */
export function sessionListItems(
  sections: readonly { id: string; label: string; sessions: ProjectSession[] }[],
  showHeaders: boolean
): SessionListItem[] {
  const items: SessionListItem[] = [];
  sections.forEach((section, sectionIndex) => {
    let first = sectionIndex > 0;
    if (showHeaders) {
      items.push({ kind: 'title', key: `title:${section.id}`, title: section.label, first });
      first = false;
    }
    section.sessions.forEach((session, index) => {
      items.push({
        kind: 'row',
        key: session.session_id,
        session,
        index,
        count: section.sessions.length,
        first: index === 0 && first,
      });
    });
  });
  return items;
}

// ── Page ─────────────────────────────────────────────────────────────────────

export interface ProjectSessionsPageProps {
  /** Focus the search field on mount — the drawer's Search row. */
  autoFocusSearch?: boolean;
}

export function ProjectSessionsPage({ autoFocusSearch = false }: ProjectSessionsPageProps = {}) {
  const { projectId, openDrawer, newSession, openSessionActions } = useProjectRoute();
  const isDrawerOpen = useProjectDrawerOpen();
  // Opens a row's session once; also replaces this page with the view when a
  // session opens without a row tap (drawer row, notification, deep link).
  const openSession = useCoveringRoute();
  const isFocused = useIsFocused();
  // One loader at a time (KRTX-244): this page's loaders draw only while it is
  // the surface in front — not under the open drawer (which loads the same
  // list with its own loader), not while the view replaces it on a row tap.
  const showLoaders = isFocused && !isDrawerOpen;
  const insets = useSafeAreaInsets();
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const { t } = useTranslation();
  const headerScroll = useCollapsibleHeaderScroll();
  const scrollY = headerScroll?.scrollY;
  const headerOnScroll = headerScroll?.onScroll;
  const headerInset = headerScroll?.headerInset ?? 0;
  // Seeded with large title (~48pt) so rows never overlap before the single
  // `onLayout` measurement settles.
  const [topChromeHeight, setTopChromeHeight] = React.useState(48);
  const onTopChromeLayout = React.useCallback((e: LayoutChangeEvent) => {
    const next = Math.ceil(e.nativeEvent.layout.height);
    setTopChromeHeight((prev) => (prev === next ? prev : next));
  }, []);
  const topChromeStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: -(scrollY ? scrollY.value : 0) }],
  }));

  // Poll for provisioning rows only while this page is on top.
  // KRTX-639: the server searches and filters. Top-level sessions, a page (50)
  // at a time, narrowed by starter (`started_by`) and search text (`q`, over
  // every session the viewer may see, not the loaded pages). Children load
  // per parent on expand.
  const viewerId = useAuthContext().user?.id ?? null;
  const storedFilter =
    useSessionFilterStore((state) => state.byProject[projectId]) ?? EMPTY_SESSION_FILTER;
  const searchFocusNonce = useSessionFilterStore((state) => state.searchFocusNonce);
  const topSearchInputRef = React.useRef<TextInputInstance>(null);
  const query = storedFilter.query;
  const debouncedQuery = useDebouncedValue(query, SEARCH_DEBOUNCE_MS);
  const serverQuery = searchQueryParam(debouncedQuery);
  // Archived (KRTX-2418): the viewer's archived sessions instead of the list.
  const archived = storedFilter.archived;
  const sessionsQuery = useProjectSessionsPaged(projectId, {
    poll: isFocused,
    ...sessionsPageFilter({ scope: storedFilter.scope, archived, q: serverQuery }),
  });
  const allSessions = React.useMemo(
    () => sessionsPageRows(sessionsQuery.sessions, archived),
    [sessionsQuery.sessions, archived]
  );

  // No haptic on a row tap: ProjectScreen's open handler fires the one tap.

  // ── Clock for grouping and relative time ──
  // Ticks only while the page is in front; coming back catches up at once.
  const [now, setNow] = React.useState(tickNow);
  React.useEffect(() => {
    if (!isFocused) return undefined;
    setNow(tickNow());
    const id = setInterval(() => setNow(tickNow()), NOW_TICK_MS);
    return () => clearInterval(id);
  }, [isFocused]);
  React.useEffect(() => {
    setNow(tickNow());
  }, [sessionsQuery.dataUpdatedAt]);

  // ── Search, starter, status filter, and grouping ──
  // Per project, in `useSessionFilterStore`: opening a session unmounts this
  // page, and coming back must find the same search and filter (KRTX-250).
  // Empty set = no status filter (every session passes).
  const statusFilter = React.useMemo<ReadonlySet<SessionStatusFilter>>(
    () => new Set(storedFilter.statuses),
    [storedFilter.statuses]
  );
  const hasSessions = allSessions.length > 0;
  const statusFilterActive = statusFilter.size > 0;
  const scopeActive = storedFilter.scope !== 'all';
  const scopeLabel = scopeActive
    ? (SESSION_SCOPES.find((item) => item.value === storedFilter.scope)?.label ?? null)
    : null;
  // Scope (non-All), Statuses, or Archived — the dropdown's grouped controls:
  // when any is active, the funnel fills and the summary chip shows.
  const dropdownFilterActive = scopeActive || statusFilterActive || archived;
  const filterActive = query.trim().length > 0 || dropdownFilterActive;
  const dropdownFilterSummary = [
    scopeLabel,
    archived ? t('sessions.archivedView') : null,
    statusFilterActive ? sessionStatusFilterSummary(statusFilter) : null,
  ]
    .filter(Boolean)
    .join(' · ');

  const setQuery = React.useCallback(
    (text: string) => useSessionFilterStore.getState().setQuery(projectId, text),
    [projectId]
  );
  const selectScope = React.useCallback(
    (scope: SessionScope) => {
      useSessionFilterStore.getState().setScope(projectId, scope);
    },
    [projectId]
  );
  const toggleStatusFilter = React.useCallback(
    (status: SessionStatusFilter) => {
      haptics.selection();
      useSessionFilterStore.getState().toggleStatus(projectId, status);
    },
    [projectId]
  );
  const toggleArchived = React.useCallback(() => {
    haptics.selection();
    useSessionFilterStore.getState().toggleArchived(projectId);
  }, [projectId]);
  // The page's one Reset: search, statuses, scope and Archived together.
  const resetFilters = React.useCallback(() => {
    haptics.tap();
    useSessionFilterStore.getState().resetProject(projectId);
  }, [projectId]);

  // Sessions that wait on the user: the review inbox and GET needs-input, the
  // sessions whose agent waits on a question (KRTX-1739). ProjectScreen, the
  // project stack's layout, polls both while this route shows; this reads the
  // same query caches without a second poll.
  const reviewNeedsYou = useReviewNeedsYou(projectId, { poll: false });
  const needsInput = useSessionsNeedingInput(projectId, { enabled: false });
  const needsYou = React.useMemo(
    () => needsYouBySession(reviewNeedsYou.items, needsInput.data),
    [reviewNeedsYou.items, needsInput.data]
  );

  // The status filter is client-side over the loaded rows (the server has no
  // status param); search and starter are the server's.
  const filtered = React.useMemo(
    () => filterSessionsByStatus(allSessions, statusFilter, needsYou),
    [allSessions, statusFilter, needsYou]
  );
  const grouped = React.useMemo(() => groupSessionsByActivity(filtered, now), [filtered, now]);
  const listItems = React.useMemo(
    () => sessionListItems(grouped.sections, grouped.showHeaders),
    [grouped]
  );

  // ── Refresh ──
  const [refreshing, setRefreshing] = React.useState(false);
  // `refetch` is stable; the query object is new on every render.
  const refetchSessions = sessionsQuery.refetch;
  const onRefresh = React.useCallback(async () => {
    setRefreshing(true);
    try {
      await refetchSessions();
    } finally {
      setRefreshing(false);
    }
  }, [refetchSessions]);

  const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = sessionsQuery;
  const onEndReached = React.useCallback(() => {
    if (shouldLoadMoreSessions({ hasNextPage, isFetchingNextPage, isRefreshing: refreshing })) {
      void fetchNextPage();
    }
  }, [hasNextPage, isFetchingNextPage, refreshing, fetchNextPage]);

  // The server answered for the current search once its first page landed.
  // The list shows "No matching sessions" only then, never while a new query
  // is still in flight (the debounce, or the fetch).
  const searchSettled = debouncedQuery === query && !sessionsQuery.isFetching;

  // ── Render ──
  // One list item per row and per group title (`sessionListItems`): each row
  // is a `SettingsGroupItem`, so the groups read as the settings screens'
  // `SettingsGroup`s. The title shows only when more than one group has
  // sessions.
  //
  // KRTX-639: a top-level row with children shows a count and a caret. The
  // children load 20 at a time when it opens (`SessionChildren`) and render
  // nested inside the parent's tile. A search that matched only through a
  // child opens the parent and narrows its children to the match.
  const choices = useSessionTreeStore((state) => state.choices);
  const setChoice = useSessionTreeStore((state) => state.setChoice);
  const showStarter = storedFilter.scope !== 'mine';
  const starterOf = useSessionStarterOf(viewerId);
  const isExpanded = React.useCallback(
    (session: ProjectSession) =>
      isParentExpanded({
        explicit: choices[parentKey(projectId, session.session_id)],
        isActiveParent: false,
        searchMatch: serverQuery ? session.search_match : undefined,
      }),
    [choices, projectId, serverQuery]
  );
  const toggleParent = React.useCallback(
    (session: ProjectSession) => setChoice(parentKey(projectId, session.session_id), !isExpanded(session)),
    [setChoice, projectId, isExpanded]
  );
  // A child row of an expanded parent (`SessionChildren`).
  const renderChild = React.useCallback(
    (child: ProjectSession, trunkBelow: boolean) => (
      <SessionRow
        key={child.session_id}
        session={child}
        now={now}
        isDark={isDark}
        nested
        trunkBelow={trunkBelow}
        needsYouCount={needsYou.get(child.session_id)?.count ?? 0}
        needsYouWaitingOn={needsYou.get(child.session_id)?.waitingOn}
        onOpen={openSession}
        onActions={openSessionActions}
      />
    ),
    [now, isDark, needsYou, openSession, openSessionActions]
  );
  const renderItem = React.useCallback<ListRenderItem<SessionListItem>>(
    ({ item }) => {
      const gap = item.first ? { marginTop: GROUP_GAP } : undefined;
      if (item.kind === 'title') {
        // `SettingsGroup`'s title.
        return (
          <Text variant="muted" className="mb-2 px-4" style={gap}>
            {item.title}
          </Text>
        );
      }
      const session = item.session;
      const expanded = isExpanded(session);
      return (
        <View style={gap}>
          <SettingsGroupItem index={item.index} count={item.count}>
            <SessionRow
              session={session}
              now={now}
              isDark={isDark}
              needsYouCount={needsYou.get(session.session_id)?.count ?? 0}
              needsYouWaitingOn={needsYou.get(session.session_id)?.waitingOn}
              starter={showStarter ? starterOf(session) : undefined}
              expanded={expanded}
              onToggleChildren={toggleParent}
              childRows={
                expanded ? (
                  <SessionChildren
                    projectId={projectId}
                    parent={session}
                    q={session.search_match === 'child' ? serverQuery : undefined}
                    moreInset={CHILD_RING_INDENT}
                    showLoader={showLoaders}
                    renderChild={renderChild}
                  />
                ) : undefined
              }
              onOpen={openSession}
              onActions={openSessionActions}
            />
          </SettingsGroupItem>
        </View>
      );
    },
    [
      now,
      isDark,
      needsYou,
      showStarter,
      starterOf,
      isExpanded,
      toggleParent,
      projectId,
      serverQuery,
      showLoaders,
      renderChild,
      openSession,
      openSessionActions,
    ]
  );

  // ── New session: the project drawer's pinned button, at the bottom right ──
  // iOS: search and New session share the bottom bar (`BottomSearchBar`, 44pt).
  const bottomSearch = usesBottomSearch();
  const pinnedBarInset = usePinnedBarInset(NEW_SESSION_BUTTON_HEIGHT);
  const bottomSearchInset = useBottomSearchInset();
  const listBottomInset = bottomSearch ? bottomSearchInset : pinnedBarInset;
  const pageBackground = isDark ? THEME.dark.background : THEME.light.background;
  const mutedColor = isDark ? THEME.dark.mutedForeground : THEME.light.mutedForeground;
  const handleNewSession = React.useCallback(() => {
    haptics.tap();
    newSession();
  }, [newSession]);
  const listContentContainerStyle = React.useMemo(
    () => ({
      flexGrow: 1,
      paddingHorizontal: 16,
      paddingTop: headerInset + topChromeHeight + 4,
      // The list scrolls under the pinned New session button; its last
      // row rests above it.
      paddingBottom: listBottomInset,
    }),
    [headerInset, topChromeHeight, listBottomInset],
  );
  const refreshControl = React.useMemo(
    () => (
      <AppRefreshControl
        refreshing={refreshing}
        onRefresh={onRefresh}
        progressViewOffset={headerInset}
      />
    ),
    [refreshing, onRefresh, headerInset],
  );

  // loading / error / empty / more / rows — shared with the project drawer
  // (lib/session/session-pages) so a failed fetch, or a first load paused
  // offline, never reads as "No sessions yet" (COR-146). With a search, a
  // starter or a status filter active, an empty list is "No matching
  // sessions" — and only once the server has answered for the current search.
  // `more` (KRTX-1727): no row on the pages read so far, but a next page.
  const rawListState = sessionListState({
    isPending: sessionsQuery.isPending,
    isError: sessionsQuery.isError,
    hasSessions,
    hasMore: hasNextPage,
  });
  const noRowYet = rawListState === 'more';
  const loading = rawListState === 'loading';
  const loadFailed = rawListState === 'error';
  // The project has no sessions at all: only knowable with no filter on.
  const projectEmpty = !filterActive && rawListState === 'empty';
  // Archived with nothing else narrowing it: nothing is archived yet.
  const archiveEmpty = archived && !statusFilterActive && !query.trim() && storedFilter.scope === 'all';
  const emptyMessage = loadFailed
    ? 'Unable to load sessions. Pull to refresh.'
    : projectEmpty
      ? 'No sessions yet'
      : archiveEmpty
        ? t('sessions.archivedEmpty')
        : 'No matching sessions';
  // Rows may exist on later pages: none loaded yet (`more`), or none of the
  // loaded ones pass the status filter. Offer the next page instead of a
  // verdict.
  const moreBehindStatusFilter = noRowYet || (statusFilterActive && filtered.length === 0 && hasNextPage);

  // Imperatively focus the top SearchListHeader (Android / non-bottom-search)
  // when opened from the sidebar's Search row once the drawer finishes closing.
  const searchFocusReady = isFocused && !isDrawerOpen && !loading;
  const lastTopFocusNonce = React.useRef(searchFocusNonce);
  const pendingTopFocus = React.useRef(autoFocusSearch || searchFocusNonce > 0);
  React.useEffect(() => {
    if (searchFocusNonce !== lastTopFocusNonce.current) {
      lastTopFocusNonce.current = searchFocusNonce;
      if (searchFocusNonce > 0) pendingTopFocus.current = true;
    }
  }, [searchFocusNonce]);
  React.useEffect(() => {
    if (bottomSearch || !searchFocusReady || !pendingTopFocus.current) return;
    const timer = setTimeout(() => {
      topSearchInputRef.current?.focus();
      pendingTopFocus.current = false;
    }, 180);
    return () => clearTimeout(timer);
  }, [bottomSearch, searchFocusReady, searchFocusNonce]);

  return (
    <View className="flex-1 bg-background">
      <CollapsibleLargeHeader
        title="Sessions"
        scrollY={scrollY}
        onOpenDrawer={openDrawer}
        rightActions={
          <SessionsFilterDropdown
            scope={storedFilter.scope}
            statuses={statusFilter}
            archived={archived}
            active={dropdownFilterActive}
            onSelectScope={selectScope}
            onToggleStatus={toggleStatusFilter}
            onToggleArchived={toggleArchived}
            onReset={resetFilters}
          />
        }
      />

      {loading ? (
        <View className="flex-1" style={{ paddingTop: headerInset }}>
          <CollapsibleLargeTitle title="Sessions" scrollY={scrollY} />
          <View className="flex-1 items-center justify-center" style={{ paddingBottom: insets.bottom }}>
            {showLoaders ? <KortixLoader /> : null}
          </View>
        </View>
      ) : (
        <View className="flex-1">
          {/* Expanded sub-session trees survive virtualisation. */}
          <SubsessionTreeMemory>
            <AnimatedSessionFlatList
              data={listItems}
              keyExtractor={sessionListItemKey}
              renderItem={renderItem}
              onScroll={headerOnScroll}
              scrollEventThrottle={16}
              windowSize={5}
              maxToRenderPerBatch={6}
              initialNumToRender={10}
              updateCellsBatchingPeriod={50}
              overScrollMode="never"
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode="on-drag"
              showsVerticalScrollIndicator={false}
              onEndReached={onEndReached}
              onEndReachedThreshold={0.6}
              ListFooterComponent={
                isFetchingNextPage && listItems.length > 0 && showLoaders ? (
                  <View className="items-center py-4">
                    <KortixLoader size="small" />
                  </View>
                ) : undefined
              }
              style={LIST_STYLE}
              contentContainerStyle={listContentContainerStyle}
              ListEmptyComponent={
                projectEmpty ? (
                  // The project has no sessions at all: the drawer's wilted
                  // flower. Errors and empty filter results keep their text.
                  <View
                    className="flex-1 items-center justify-center px-8"
                    accessible
                    accessibilityRole="image"
                    accessibilityLabel={emptyMessage}>
                    <PixelDeadFlower color={mutedColor} size={96} animate={isFocused} />
                  </View>
                ) : (!loadFailed && !searchSettled) || sessionsQuery.isScanning ? (
                  // The server has not answered for this search yet, or the
                  // list reads past empty pages on its own: no verdict.
                  <View
                    className="flex-1 items-center justify-center px-8"
                    accessible
                    accessibilityLabel="Searching sessions">
                    {showLoaders ? <KortixLoader size="small" /> : null}
                  </View>
                ) : (
                  <View className="flex-1 items-center justify-center gap-3 px-8">
                    {noRowYet ? null : (
                      <Text variant="muted" className="text-center">
                        {emptyMessage}
                      </Text>
                    )}
                    {moreBehindStatusFilter ? (
                      <Button
                        variant="secondary"
                        size="sm"
                        className="rounded-full"
                        disabled={isFetchingNextPage}
                        onPress={() => {
                          if (isFetchingNextPage) return;
                          void fetchNextPage();
                        }}>
                        <Text>Show older sessions</Text>
                      </Button>
                    ) : null}
                    {!loadFailed && filterActive ? (
                      <Button variant="secondary" size="sm" className="rounded-full" onPress={resetFilters}>
                        <Text>Reset</Text>
                      </Button>
                    ) : null}
                  </View>
                )
              }
              refreshControl={refreshControl}
            />
          </SubsessionTreeMemory>

          {/* In-flow large title + search/active filter summary locked 1:1 to `scrollY`
              via UI-thread `translateY` so they scroll under the floating header
              without layout thrash. */}
          <AnimatedOverlayView
            pointerEvents="box-none"
            onLayout={onTopChromeLayout}
            style={[{ position: 'absolute', top: headerInset, left: 0, right: 0, zIndex: 10 }, topChromeStyle]}>
            <View pointerEvents="none">
              <CollapsibleLargeTitle title="Sessions" scrollY={scrollY} />
            </View>
            {!bottomSearch && (hasSessions || filterActive || noRowYet) ? (
              <SearchListHeader
                value={query}
                onChangeText={setQuery}
                placeholder="Search sessions"
                inputRef={topSearchInputRef}
                inputProps={{
                  accessibilityLabel: 'Search sessions',
                  autoFocus: autoFocusSearch,
                  returnKeyType: 'search',
                }}
              />
            ) : null}
            {dropdownFilterActive ? (
              // Active scope, status, or Archived filter, visible without
              // opening the dropdown. Tap = Reset all filters.
              <View className="flex-row px-4 pb-2" pointerEvents="box-none">
                <Button
                  variant="secondary"
                  size="sm"
                  className="rounded-full"
                  onPress={resetFilters}
                  accessibilityLabel={`Filtered by ${dropdownFilterSummary}. Reset`}
                  accessibilityHint="Shows every session again">
                  <Text>{dropdownFilterSummary}</Text>
                  <Icon as={XIcon} size={14} className="text-muted-foreground" />
                </Button>
              </View>
            ) : null}
          </AnimatedOverlayView>
        </View>
      )}

      {/* The project drawer's pinned bar (`PinnedBar`), its New session button at
          the bottom right. Hidden while the page loads. */}
      {loading ? null : bottomSearch ? (
        <BottomSearchBar
          value={query}
          onChangeText={setQuery}
          placeholder="Search sessions"
          searchLabel="Search sessions"
          searchEnabled={hasSessions || filterActive || noRowYet}
          autoFocusOnMount={autoFocusSearch}
          focusTrigger={searchFocusNonce}
          focusReady={searchFocusReady}
          // The bar's own haptic stands in for `handleNewSession`'s.
          action={{ label: 'New session', icon: PlusIcon, onPress: newSession }}
          background={pageBackground}
        />
      ) : (
        <PinnedBar
          controlHeight={NEW_SESSION_BUTTON_HEIGHT}
          background={pageBackground}
          className="justify-end px-5">
          <Button size="lg" className="rounded-full" onPress={handleNewSession}>
            <Icon as={PlusIcon} size={20} className="text-primary-foreground" />
            <Text>New session</Text>
          </Button>
        </PinnedBar>
      )}
    </View>
  );
}
