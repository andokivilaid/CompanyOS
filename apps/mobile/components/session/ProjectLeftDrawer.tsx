/**
 * ProjectLeftDrawer — the project sidebar. It opens from every project page
 * (the hamburger, or a rightward swipe) as a peek card: the sidebar takes 82%
 * of the window (max 360pt, `projectDrawerWidth`) and lies still behind the
 * page; the page slides right over it as a curved card (`DrawerPeekCard`,
 * ProjectScreen), and the sidebar darkens while the card covers it
 * (`DrawerSidebarDim`). A tap or a swipe on the visible strip closes it.
 *
 * Top to bottom:
 * - Switcher row (COR-124/COR-157, Task 4): the workspace chalk tile, the
 *   workspace name, and a switcher caret. Tap calls `onOpenSwitcher`:
 *   ProjectScreen opens `ProjectSwitcherSheet` over the drawer.
 * - Primary nav rows, the first rows of the scrolling list: Search, Files, Library
 *   (when Drive artifacts or Apps are available), Review (with a trailing
 *   count pill while items wait), Goals, and Triggers when permitted.
 * - "Pinned" first (KRTX-2418): the sessions the viewer pinned, any starter
 *   and any depth, open by default.
 *   A pinned session is not repeated below, also while Pinned is collapsed.
 * - Three sections of top-level sessions, by who started the run (KRTX-639):
 *   "Sessions" (yours, open), "Shared" (other members', collapsed) and
 *   "Automated" (triggers, other channels, API keys; collapsed). Waiting
 *   sessions remain in their normal sections with a waiting status mark and
 *   amber dot. Slack-started sessions are in none of them, with no control to
 *   show them (KRTX-5918): the Sessions page lists them, and one the viewer
 *   pins shows under Pinned. A section with no row to show has no header and no
 *   "Show more", whatever its cursor, unless its loaded pages held Slack
 *   sessions: then both stay while a next page remains, so its older rows are
 *   reachable. A section's "Show more" reads pages until one adds a row it
 *   shows (`fetchUntilShownRowsGrow`). No section renders while the viewer's
 *   own list or the pinned list still loads. A page can be empty and still
 *   carry a cursor (KRTX-1727): each list reads past such pages on its own, and
 *   with no row in any list and an own next page the drawer offers "Show more",
 *   never "No sessions yet". A side section whose loaded rows all show
 *   elsewhere reads its next pages once on its own.
 *   Each is its own paged query (`parent=root`), newest activity first
 *   (status mark · title; the session on screen is highlighted). A parent
 *   shows its child count and a caret, collapsed by default: a tap loads its
 *   children 20 at a time ("Show more"). The open session's parent starts
 *   open, and a child never renders without its parent
 *   (`buildDrawerItems`, lib/session/session-tree.ts). Shared and Automated
 *   rows name their starter under the title.
 *   A row whose root runtime session has sub-sessions (`directSubsessions`)
 *   shows their count after its title and ALWAYS lists them under its row,
 *   joined by a connector (`SubsessionTree`) — every such row, not only the
 *   session on screen. A sub-session row shows that sub-session: in place
 *   when its parent is the open thread, else it opens the parent first.
 *   Pages load as the list nears its end; a pull refreshes it.
 *   Long press opens `SessionActionsSheet` (Rename, Share, Pin, Archive,
 *   Restart sandbox, Stop, Delete) over the drawer — the drawer stays open, the same
 *   exception the switcher row makes. On iOS with the native module the row
 *   lifts into the system context menu instead (`DrawerSessionRows`,
 *   `useSessionContextMenu`), the same items.
 * - Pinned bottom bar (`PinnedBar`, a fade of the drawer surface): the user's
 *   profile photo in its plan's gradient ring (`PlanRingAvatar`; → the
 *   Settings sheet at /projects/[id]/account) · New session (an
 *   accent-tinted pill as wide as its label, at the trailing edge). On
 *   iOS 26 both sit on native Liquid Glass (`GlassButtons` inside one
 *   `GlassGroup`); elsewhere the avatar is bare
 *   and New session is the primary pill.
 *
 * Every action closes the drawer first, except the switcher row: it opens a
 * sheet over the drawer, and only a pick inside that sheet closes the drawer;
 * and, on iOS, the avatar: the Settings sheet presents over the open drawer,
 * which is still open when the sheet closes.
 * The navigation runs one frame after the close (`closeThen`): the close
 * then animates on the UI thread while the new page renders, instead of
 * waiting for that render. Search, Files, Artifacts and Account go through
 * `onNavigateRoute`, and Review through `onOpenPage`. A navigation guard
 * ignores a second tap while the drawer closes, so a double tap never
 * navigates twice.
 *
 * Layout rules: apps/mobile/design.md → Project sidebar.
 */

import { isSlackSession } from '@kortix/shared/session/session-starter';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Platform, Pressable, StyleSheet, View, type FlatList, type LayoutChangeEvent, type ListViewToken } from 'react-native';
import { useTranslation } from 'react-i18next';
import { coverWithNextPage, uncoverIfAlreadyOpen, type NextPage } from '@/lib/session/next-page';
import { sessionDisplayTitle } from '@/lib/session/session-list';
import { PAGE_TABS } from '@/stores/tab-store';
import { useIsFocused } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useColorScheme } from 'nativewind';
import { LinearGradient } from 'expo-linear-gradient';
import {
  BooksRegularIcon,
  FileTextIcon,
  CaretDownIcon,
  CaretRightIcon,
  MagnifyingGlassIcon,
  PlusIcon,
  GitPullRequestIcon,
} from '@/lib/icons';
import { useDrawerProgress } from 'react-native-drawer-layout';
import Animated, {
  Extrapolation,
  interpolate,
  useAnimatedReaction,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useSharedValue,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';

import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { PixelDeadFlower } from '@/components/kortix/PixelDeadFlower';
import { AppRefreshControl } from '@/components/kortix/refresh-control';
import { useProjectDrawerOpen } from '@/components/session/ProjectRoutes';
import { DrawerSessionNode, NESTED_SESSION_INDENT, useSessionStarterOf } from './DrawerSessionRows';
import { SubsessionTreeMemory } from '@/components/session/SessionSubsessionTree';
import { CountBadge } from '@/components/kortix/count-badge';
import { GlassButtons, GlassGroup, LIQUID_GLASS_AVAILABLE, useLiquidGlassAvailable } from '@/components/kortix/liquid-glass';
import { PinnedBar, usePinnedBarInset } from '@/components/kortix/pinned-bar';
import { NavPill, SwitcherRow } from './DrawerNavRows';
import { SessionChildren, type SessionChildrenProps } from '@/components/session/SessionTreeParts';
import { PlanRingAvatar } from '@/components/settings/PlanRingAvatar';
import { useActivePlanName } from '@/hooks/useActivePlanName';
import { useProfileEditor } from '@/hooks/useProfileEditor';
import { haptics } from '@/lib/haptics';
import { useRefetchOnOpen } from '@/components/session/use-refetch-on-open';
import { useCans, useFeatureFlag, useProjectApps } from '@kortix/sdk/react';
import type { Bot } from '@kortix/sdk';
import { useProject, useProjectSessionsPaged } from '@/lib/projects/hooks';
import { drawerRunningPollInterval } from '@/lib/projects/poll-policy';
import { NAV_ACTIONS, REVIEW_ACCESS, appsRowVisible, artifactsRowVisible, navAccessAllowed } from '@/lib/session/nav-access';
import { fetchUntilShownRowsGrow, sessionListState, shouldLoadMoreSessions } from '@/lib/session/session-pages';
import type { ProjectSession } from '@/lib/projects/projects-client';
import {
  PROJECT_ACCOUNT_ROUTE,
  PROJECT_ARTIFACTS_ROUTE,
  PROJECT_FILES_ROUTE,
  PROJECT_SESSIONS_ROUTE,
  type DrawerPageId,
  type ProjectDrawerRoute,
} from '@/lib/session/project-stack';
import {
  buildDrawerItems,
  drawerRootRows,
  isParentExpanded,
  sessionsInView,
  type DrawerItem,
  type DrawerSectionId,
} from '@/lib/session/session-tree';
import { parentKey, sectionKey, useSessionTreeStore } from '@/stores/session-tree-store';
import { useSessionFilterStore } from '@/stores/session-filter-store';
import { useAuthContext } from '@/contexts';
import type { SessionNeedsYou } from '@/lib/session/needs-you';
import { useAccentTint } from '@/lib/ui/accent-tint';
import { BUTTON_LABEL_MAX_FONT_SCALE } from '@/lib/ui/font-scale';
import { THEME, toHexColor, withAlpha } from '@/lib/utils/theme';

/** `Button size="lg"` height: the bottom bar's avatar and new-session pill match it. */
const BAR_CONTROL_HEIGHT = 44;
/** Fixed capsule radius for the 44pt bottom bar controls (skips onLayout radius flash). */
const BAR_RADIUS = BAR_CONTROL_HEIGHT / 2;
/** The drawer's bottom bar sits this far above the home indicator (the shared bar's 16, plus 8). */
const DRAWER_BAR_BOTTOM_GAP = 24;
/** Extra room between the list's last row and the bottom bar. */
const DRAWER_LIST_END_EXTRA = 16;
/**
 * The avatar inside its 44pt glass circle on iOS 26: a 4pt rim of glass shows
 * around it. Without glass the avatar is the whole 44pt control.
 */
const AVATAR_ON_GLASS = 36;
/**
 * Every row sits in a 4pt column (`px-1`). Rows pad 16pt (`px-4`), so icons,
 * status marks and section labels start on the 20pt line.
 */
const ROW_COLUMN = 'px-1';
/**
 * "Show more" under a section: the ghost button's 12pt padding puts its label
 * on the row titles' edge (4 + 16 + 20pt slot + 12pt gap = 52 = 40 + 12).
 */
const SHOW_MORE_INSET = 'pl-10';
/**
 * Height of the fade at the top of the session list. It also is the scroll
 * distance over which the fade appears: invisible at rest, so the first row is
 * never dimmed, fully shown once a row has scrolled under the switcher row.
 */
const LIST_TOP_FADE_HEIGHT = 24;
/** The bottom bar's fade reaches this far above its controls: rows clear the avatar and New session. */
const DRAWER_BAR_FADE_ABOVE = 96;
/** A session row's height (44pt touch target), to estimate the rows the bottom bar covers. */
const DRAWER_ROW_HEIGHT = 44;
/** The open refetch waits out the drawer's ~260ms open spring (`DRAWER_OPEN`). */
const DRAWER_REFETCH_DELAY_MS = 340;
/** A section header's slop: its 36pt row (12 + 20 + 4) grows to the 44pt target. */
const SECTION_HEADER_HIT_SLOP = { top: 4, bottom: 4 } as const;
/** The open thread's row, scrolled into view on open, sits this far down the list. */
const ACTIVE_ROW_VIEW_POSITION = 0.3;
/** Drawer progress at or below this counts as closed (fully off screen). */
const DRAWER_CLOSED_PROGRESS = 0.01;
/** Safe reactive Liquid Glass check (handles test mocks where the hook is stubbed). */
const useGlass =
  typeof useLiquidGlassAvailable === 'function' ? useLiquidGlassAvailable : () => LIQUID_GLASS_AVAILABLE;
/** Layout style for the drawer bottom bar's shared `GlassGroup`. */
const BOTTOM_BAR_GROUP_STYLE = {
  flex: 1,
  flexDirection: 'row',
  alignItems: 'center',
  // The avatar holds the leading edge; New session, sized to its label, the trailing one.
  justifyContent: 'space-between',
  gap: 8,
} as const;
const SECTION_HEADER_TEXT_STYLE = { fontSize: 13, lineHeight: 18, letterSpacing: -0.05 } as const;
const NEW_SESSION_LABEL_STYLE = { fontSize: 16, lineHeight: 22 } as const;
const DRAWER_LIST_STYLE = { flex: 1 } as const;
const MAINTAIN_VISIBLE_DRAWER = { minIndexForVisible: 0, autoscrollToTopThreshold: 8 } as const;

/**
 * The empty session list's art. The petal loop runs only while the drawer is
 * open: the drawer content stays mounted while closed. The visibility state
 * lives here, so opening the drawer re-renders this node only.
 */
function DrawerEmptyFlower({ color }: { color: string }) {
  const progress = useDrawerProgress();
  const [visible, setVisible] = useState(false);
  useAnimatedReaction(
    () => progress.value > DRAWER_CLOSED_PROGRESS,
    (next, prev) => {
      if (next !== prev) scheduleOnRN(setVisible, next);
    }
  );
  return <PixelDeadFlower color={color} animate={visible} />;
}

/**
 * The drawer's `open`, for the children blocks' and list header's loaders. A
 * context, not a `renderItem`/`listHeader` dependency: a drawer open or close
 * then re-renders those loader nodes only, not every list cell or header row.
 */
const DrawerOpenContext = React.createContext(false);

interface DrawerMoreContextValue {
  loading: Readonly<Record<SideSection, boolean>>;
  onShowMore: (section: SideSection) => void;
}
const DrawerMoreContext = React.createContext<DrawerMoreContextValue | null>(null);

function DrawerListLoader() {
  const open = React.useContext(DrawerOpenContext);
  return <View className="items-center py-8">{open ? <KortixLoader size="small" /> : null}</View>;
}

const DrawerSectionHeaderCell = React.memo(function DrawerSectionHeaderCell({
  section,
  title,
  open,
  onToggle,
}: {
  section: DrawerSectionId;
  title: string;
  open: boolean;
  onToggle: (section: DrawerSectionId, nextOpen: boolean) => void;
}) {
  const handlePress = useCallback(() => onToggle(section, !open), [onToggle, section, open]);
  return (
    <View className={ROW_COLUMN}>
      <Pressable
        onPress={handlePress}
        accessibilityRole="button"
        accessibilityLabel={`${title}, ${open ? 'collapse' : 'expand'}`}
        accessibilityState={{ expanded: open }}
        hitSlop={SECTION_HEADER_HIT_SLOP}
        className="flex-row items-center justify-between px-4 pt-5 pb-1.5">
        <Text
          className="font-roobert-medium text-muted-foreground"
          style={SECTION_HEADER_TEXT_STYLE}
          maxFontSizeMultiplier={1.35}
          numberOfLines={1}>
          {title}
        </Text>
        <Icon as={open ? CaretDownIcon : CaretRightIcon} size={13} className="text-muted-foreground" />
      </Pressable>
    </View>
  );
});

const DrawerShowMoreCell = React.memo(function DrawerShowMoreCell({ section }: { section: SideSection }) {
  const more = React.useContext(DrawerMoreContext);
  const loading = more ? more.loading[section] : false;
  const onShowMore = more?.onShowMore;
  const handlePress = useCallback(() => {
    onShowMore?.(section);
  }, [onShowMore, section]);
  return <ShowMoreRow loading={loading} onPress={handlePress} />;
});

/**
 * `open`, turned on one frame later. The open's render only starts the slide
 * (`toggleDrawer` runs on the UI thread from the Drawer's layout effect); the
 * poll and the first Shared and Automated reads switch on in the next frame,
 * a commit of their own, so the commit that starts the slide stays small.
 * Turned off at once: a close stops the poll in the closing commit.
 */
export function useOpenAfterFrame(open: boolean): boolean {
  const [deferred, setDeferred] = useState(open);
  useEffect(() => {
    if (!open) {
      setDeferred(false);
      return;
    }
    if (typeof requestAnimationFrame !== 'function') {
      setDeferred(true);
      return;
    }
    let live = true;
    const frame = requestAnimationFrame(() => {
      if (live) setDeferred(true);
    });
    return () => {
      live = false;
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
    };
  }, [open]);
  return open && deferred;
}

function DrawerSessionChildren(props: Omit<SessionChildrenProps, 'showLoader'>) {
  const open = React.useContext(DrawerOpenContext);
  return <SessionChildren {...props} showLoader={open} />;
}

/** A section's "Show more": "Loading…" and disabled while its page loads. */
function ShowMoreRow({ loading = false, onPress }: { loading?: boolean; onPress: () => void }) {
  const { t } = useTranslation();
  return (
    <View className={`${ROW_COLUMN} ${SHOW_MORE_INSET} items-start`}>
      <Button
        variant="ghost"
        size="sm"
        disabled={loading}
        onPress={() => {
          haptics.tap();
          onPress();
        }}>
        <Text>{loading ? t('sidebar.loading', 'Loading…') : t('sidebar.showMore', 'Show more')}</Text>
      </Button>
    </View>
  );
}

// ─── ProjectLeftDrawer ───────────────────────────────────────────────────────

export interface ProjectLeftDrawerProps {
  projectId: string;
  /**
   * The project session on screen (an open thread or a connecting session).
   * Its row is highlighted; tapping it only closes the drawer (ProjectScreen).
   */
  activeProjectSessionId?: string | null;
  /**
   * The runtime session id the open thread shows (tab store `activeSessionId`): the
   * root of `activeProjectSessionId`, or one of its sub-sessions. Null while
   * no thread is on screen. Picks which sub-session row is highlighted.
   */
  activeRuntimeSessionId?: string | null;
  /** The open session's parent (`sessionParentId`): that parent opens by default (KRTX-639). */
  activeParentSessionId?: string | null;
  /** Items that wait for the user — the Review row's trailing count pill. */
  reviewNeedsYouCount?: number;
  /**
   * Session id → what it waits on (`needsYouBySession` over the review inbox).
   * Waiting sessions remain in their normal sections and show a waiting status
   * mark and amber dot indicator.
   */
  needsYouBySession?: ReadonlyMap<string, SessionNeedsYou>;
  /** The Bot whose chat is on screen (`kortix_bot`): its row is highlighted. */
  activeBotId?: string | null;
  /** Top-level drawer destination currently on screen (`files`, `library`, `review`). */
  activeNavKey?: 'files' | 'library' | 'review' | 'sessions' | null;
  /** A Bot row (`kortix_bot`): open the viewer's chat with that Bot. */
  onOpenBot?: (bot: Bot) => void;
  /** A Bot's ask in another session (`kortix_bot`): open the session that answers it, by its id. */
  onOpenSessionById?: (sessionId: string) => void;
  /** New session: open project home, whose composer starts the session. */
  onNewSession: () => void;
  onOpenProjectSession: (session: ProjectSession) => void;
  /**
   * A sub-session row: show that runtime session — in place when its parent
   * is the open thread, else after opening the parent (ProjectScreen,
   * `drawerThreadMove`).
   */
  onOpenSubsession: (parent: ProjectSession, childId: string) => void;
  /** Sessions, Files, Artifacts, or Account: push over home, or replace the covering screen. */
  onNavigateRoute: (route: ProjectDrawerRoute, routeParams?: Record<string, string>) => void;
  /** Review: a tab-store page, shown in the view route. */
  onOpenPage: (pageId: DrawerPageId) => void;
  /**
   * Long press on a session row: opens `SessionActionsSheet` over the drawer
   * (COR-140 Task 5) — the drawer does not close for it, the same exception
   * the switcher row makes. Unused where the row's native context menu
   * owns the long press (iOS).
   */
  onSessionActions: (session: ProjectSession) => void;
  /**
   * The switcher row: open `ProjectSwitcherSheet` over the drawer. The drawer
   * stays open behind it; only a pick in the sheet closes the drawer.
   */
  onOpenSwitcher: () => void;
  /** Close the drawer. Every action calls this before it navigates. */
  onClose: () => void;
  /**
   * The drawer is open (false as soon as it starts to close). Defaults to
   * `useProjectDrawerOpen()` from `ProjectDrawerOpenContext` so `ProjectScreen`
   * keeps `renderDrawer` stable across drawer toggles; optional override for
   * isolated unit tests. Its list loaders draw only while open (KRTX-244).
   */
  open?: boolean;
}

const drawerItemKey = (item: DrawerItem) =>
  item.kind === 'header'
    ? `header:${item.section}`
    : item.kind === 'more'
      ? `more:${item.section}`
      : `${item.kind}:${item.session.session_id}`;
/** The sections with their own Show more. */
type SideSection = 'pinned' | 'shared' | 'automated';
/** Pinned, Automated and Shared page size: small, they load only to show a header or a first screen. */
const SIDE_SECTION_PAGE_SIZE = 20;
/** Shared empty map: a fresh one per render would re-derive the lists. */
const EMPTY_NEEDS_YOU: ReadonlyMap<string, SessionNeedsYou> = new Map();

/**
 * Memoized: ProjectScreen re-renders it on every poll and sheet change, and
 * its props are stable.
 */
export const ProjectLeftDrawer = React.memo(function ProjectLeftDrawer({
  projectId,
  activeProjectSessionId = null,
  activeRuntimeSessionId = null,
  activeParentSessionId = null,
  reviewNeedsYouCount = 0,
  needsYouBySession = EMPTY_NEEDS_YOU,
  activeBotId: _activeBotId = null,
  activeNavKey = null,
  onOpenBot: _onOpenBot,
  onOpenSessionById: _onOpenSessionById,
  onNewSession,
  onOpenProjectSession,
  onOpenSubsession,
  onNavigateRoute,
  onOpenPage,
  onSessionActions,
  onOpenSwitcher,
  onClose,
  open: openProp,
}: ProjectLeftDrawerProps): React.ReactElement {
  const drawerOpenFromContext = useProjectDrawerOpen();
  const open = openProp ?? Boolean(drawerOpenFromContext);
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const insets = useSafeAreaInsets();
  const { t } = useTranslation();

  // The drawer stays mounted while a root screen (Billing, a settings page)
  // covers the project.
  // Poll for provisioning rows only while the project screen is focused.
  const isFocused = useIsFocused();

  // Review and Apps show only to a caller who can act on them (web's rule):
  // nothing renders before the verdict lands.
  const navCans = useCans({ projectId }, NAV_ACTIONS);
  const appsQuery = useProjectApps(projectId);
  const showReview = navAccessAllowed(navCans, REVIEW_ACCESS);
  const showApps = appsRowVisible(navCans, appsQuery.data?.length);
  // Artifacts: the platform stores a Drive, and the caller may read artifacts.
  const artifactsFlag = useFeatureFlag(projectId, 'artifacts');
  const showArtifacts = artifactsRowVisible(navCans, artifactsFlag.enabled);
  // One Library row (web's /apps): the project's artifacts and its Apps.
  const showLibrary = showArtifacts || showApps;

  // The switcher row's workspace tile and name.
  const { data: project } = useProject(projectId);
  const openSwitcher = useCallback(() => {
    haptics.tap();
    onOpenSwitcher();
  }, [onOpenSwitcher]);
  // KRTX-639: three independent paged queries of top-level sessions, by who
  // started the run. Children load per parent, on expand (`SessionChildren`).
  const viewerId = useAuthContext().user?.id ?? null;
  const starterOf = useSessionStarterOf(viewerId);
  const choices = useSessionTreeStore((state) => state.choices);
  const setChoice = useSessionTreeStore((state) => state.setChoice);
  const sectionOpen = (id: DrawerSectionId) =>
    choices[sectionKey(projectId, id)] ?? (id === 'sessions' || id === 'pinned');
  const sharedOpen = sectionOpen('shared');
  const automatedOpen = sectionOpen('automated');
  // The queries' view of `open`: on one frame after the open starts the
  // slide, off at once on close (`useOpenAfterFrame`).
  const queriesOpen = useOpenAfterFrame(open);
  // Polls only while the drawer is open: its content stays mounted while
  // closed, every poll result re-rendered it (~2 renders per 3 s), and the
  // open refetch below already shows a fresh list.
  const mine = useProjectSessionsPaged(projectId, { poll: isFocused && queriesOpen, parent: 'root', startedBy: 'me' });
  // KRTX-2418: the viewer's pinned sessions, any starter and any depth (a pin
  // is the viewer's choice), above the three sections.
  const pinned = useProjectSessionsPaged(projectId, { poll: false, view: 'pinned', limit: SIDE_SECTION_PAGE_SIZE });
  // Shared and Automated load one small page each from the drawer's first
  // open on, and stay loaded: a section shows only when it has a row, so the
  // open drawer must know whether it has one. Closed, nothing shows them, so
  // opening a project does not wait on them. Switched on in an effect after
  // the open frame so opening never triggers a synchronous setState during render.
  const [sidesWanted, setSidesWanted] = useState(open);
  useEffect(() => {
    if (queriesOpen && !sidesWanted) setSidesWanted(true);
  }, [queriesOpen, sidesWanted]);
  const shared = useProjectSessionsPaged(projectId, {
    poll: false,
    enabled: sidesWanted,
    parent: 'root',
    startedBy: 'others',
    limit: SIDE_SECTION_PAGE_SIZE,
  });
  const automated = useProjectSessionsPaged(projectId, {
    poll: false,
    enabled: sidesWanted,
    parent: 'root',
    startedBy: 'automated',
    limit: SIDE_SECTION_PAGE_SIZE,
  });
  const {
    isPending: projectSessionsPending,
    isError: projectSessionsErrored,
    hasNextPage,
    isFetchingNextPage,
    fetchNextPage,
    isScanning: mineScanning,
  } = mine;
  // The side sections' "Show more" rows. `fetchNextPage` is stable; the query
  // objects are new on every render, so the list reads these fields, not them.
  // A section reading past empty pages on its own (`isScanning`) reads as
  // loading too, also in the render between two of its pages.
  const sharedFetchingNext = shared.isFetchingNextPage || shared.isScanning;
  const automatedFetchingNext = automated.isFetchingNextPage || automated.isScanning;
  const pinnedFetchingNext = pinned.isFetchingNextPage || pinned.isScanning;
  const fetchNextShared = shared.fetchNextPage;
  const fetchNextAutomated = automated.fetchNextPage;
  const fetchNextPinned = pinned.fetchNextPage;
  const pinnedRows = useMemo(() => sessionsInView(pinned.sessions, 'pinned'), [pinned.sessions]);
  const mineRoots = useMemo(() => drawerRootRows(mine.sessions), [mine.sessions]);
  const sharedRoots = useMemo(() => drawerRootRows(shared.sessions), [shared.sessions]);
  const automatedRoots = useMemo(() => drawerRootRows(automated.sessions), [automated.sessions]);
  // Depends on the `refetch` functions (stable), not the query objects (new on
  // every render): the callback must not change on each fetch's re-render.
  const refetchMine = mine.refetch;
  const refetchShared = shared.refetch;
  const refetchAutomated = automated.refetch;
  const refetchPinned = pinned.refetch;
  const refetchAll = useCallback(async () => {
    await Promise.all([
      refetchMine(),
      refetchPinned(),
      // Joins the first open's fetch, still running, instead of restarting it.
      refetchShared({ cancelRefetch: false }),
      refetchAutomated({ cancelRefetch: false }),
    ]);
  }, [refetchMine, refetchPinned, refetchShared, refetchAutomated]);
  // The rows a side section shows from a list of its sessions: not claimed by
  // an earlier section (`buildDrawerItems` order).
  const shownCountFor = useCallback(
    (section: SideSection) => {
      const earlier = section === 'pinned' ? [] : [...pinnedRows, ...mineRoots, ...(section === 'automated' ? sharedRoots : [])];
      const claimed = new Set(earlier.map((session) => session.session_id));
      return (rows: ProjectSession[]) =>
        (section === 'pinned' ? sessionsInView(rows, 'pinned') : drawerRootRows(rows)).filter(
          (session) => !claimed.has(session.session_id)
        ).length;
    },
    [pinnedRows, mineRoots, sharedRoots]
  );
  // A side section's "Show more": reads pages until the section gains a row
  // it shows, so a press never ends with nothing new on screen. One read per
  // section at a time: the button stays "Loading…" between its pages.
  const [readingMore, setReadingMore] = useState<Partial<Record<SideSection, boolean>>>({});
  const readingMoreRef = useRef<Partial<Record<SideSection, boolean>>>({});
  const showMoreIn = useCallback(
    (section: SideSection) => {
      if (readingMoreRef.current[section]) return;
      const shownRows = shownCountFor(section);
      const [rows, fetchNext] =
        section === 'pinned'
          ? [pinned.sessions, fetchNextPinned]
          : section === 'shared'
            ? [shared.sessions, fetchNextShared]
            : [automated.sessions, fetchNextAutomated];
      const setReading = (value: boolean) => {
        readingMoreRef.current = { ...readingMoreRef.current, [section]: value };
        setReadingMore(readingMoreRef.current);
      };
      setReading(true);
      void fetchUntilShownRowsGrow({ fetchNext: () => fetchNext(), shownCount: shownRows, before: shownRows(rows) }).finally(() =>
        setReading(false)
      );
    },
    [shownCountFor, pinned.sessions, shared.sessions, automated.sessions, fetchNextPinned, fetchNextShared, fetchNextAutomated]
  );
  const isExpanded = useCallback(
    (session: ProjectSession) =>
      isParentExpanded({
        explicit: choices[parentKey(projectId, session.session_id)],
        isActiveParent: session.session_id === activeParentSessionId,
        searchMatch: undefined,
      }),
    [choices, projectId, activeParentSessionId]
  );
  // While the viewer's own list or Pinned still loads, no section renders so
  // Pinned does not push rows down under the finger when it arrives. Already-
  // loaded `mine`/`pinned` rows are NEVER blanked with a loader while `shared`
  // or `automated` fetch on first open (`sidesSettled` still holds the empty
  // wilted flower until they answer).
  const sessionsLoading = projectSessionsPending || pinned.isPending;
  // A side section with no row to show has no header, so no Show more: when
  // its loaded rows all sit in an earlier section and it has a next page, read
  // on once on its own (the same bounded read).
  const autoReadRef = useRef(new Set<string>());
  useEffect(() => {
    if (sessionsLoading) return;
    const sides = [
      ['pinned', pinned],
      ['shared', shared],
      ['automated', automated],
    ] as const;
    for (const [section, query] of sides) {
      const key = `${projectId}:${section}`;
      if (autoReadRef.current.has(key)) continue;
      if (!query.hasNextPage || query.isPending || query.isFetchingNextPage || query.isScanning) continue;
      if (shownCountFor(section)(query.sessions) > 0) continue;
      autoReadRef.current.add(key);
      showMoreIn(section);
    }
  }, [
    sessionsLoading,
    projectId,
    pinned.hasNextPage,
    pinned.isPending,
    pinned.isFetchingNextPage,
    pinned.isScanning,
    pinned.sessions,
    shared.hasNextPage,
    shared.isPending,
    shared.isFetchingNextPage,
    shared.isScanning,
    shared.sessions,
    automated.hasNextPage,
    automated.isPending,
    automated.isFetchingNextPage,
    automated.isScanning,
    automated.sessions,
    shownCountFor,
    showMoreIn,
  ]);
  const items = useMemo(
    () =>
      sessionsLoading
        ? []
        : buildDrawerItems(
            [
              {
                id: 'pinned',
                title: t('sessions.pinnedSection'),
                rows: pinnedRows,
                open: sectionOpen('pinned'),
                hasMore: pinned.hasNextPage,
              },
              {
                id: 'sessions',
                title: t('sidebar.sessions', 'Sessions'),
                rows: mineRoots,
                // A section with no row has no header (`buildDrawerItems`): the
                // state block below (loading, error, empty) speaks for an empty
                // own list.
                open: sectionOpen('sessions'),
                hasMore: hasNextPage,
                hidSlack: mine.sessions.some(isSlackSession),
              },
              {
                id: 'shared',
                title: t('sidebar.shared', 'Shared'),
                rows: sharedRoots,
                open: sharedOpen,
                hasMore: shared.hasNextPage,
                hidSlack: shared.sessions.some(isSlackSession),
              },
              {
                id: 'automated',
                title: t('sidebar.automated', 'Automated'),
                rows: automatedRoots,
                open: automatedOpen,
                hasMore: automated.hasNextPage,
                hidSlack: automated.sessions.some(isSlackSession),
              },
            ],
            isExpanded
          ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- sectionOpen reads `choices`
    [sessionsLoading, pinnedRows, mineRoots, sharedRoots, automatedRoots, sharedOpen, automatedOpen, choices, projectId, hasNextPage, pinned.hasNextPage, shared.hasNextPage, automated.hasNextPage, isExpanded, t]
  );
  // loading / error / empty / more / rows — shared with the Sessions page
  // (lib/session/session-pages) so a failed fetch, or a first load paused
  // offline, never reads as "No sessions yet" (COR-146). Judged on the
  // viewer's own list; Shared and Automated add rows, never a verdict: a
  // Shared cursor must not hide the own list's error.
  const sessionsListState = sessionListState({
    isPending: sessionsLoading,
    isError: projectSessionsErrored,
    hasSessions: pinnedRows.length > 0 || mineRoots.length > 0 || sharedRoots.length > 0 || automatedRoots.length > 0,
    hasMore: hasNextPage,
  });
  // Shared and Automated still loading or reading past empty pages: no flower
  // yet, or it would show and then give way to their header. A read paused
  // offline counts as settled: it may wait for a network for good.
  const sideSettled = (query: typeof shared) =>
    query.fetchStatus === 'paused' || (!query.isPending && !query.isScanning);
  const sidesSettled = sideSettled(shared) && sideSettled(automated);
  // The viewer's own list is reading a next page: the footer loader shows.
  const mineLoadingMore = isFetchingNextPage || mineScanning;
  // Only a pull shows the refresh spinner; a background poll does not.
  const [refreshing, setRefreshing] = useState(false);
  const handleRefresh = useCallback(() => {
    setRefreshing(true);
    void refetchAll().finally(() => setRefreshing(false));
  }, [refetchAll]);
  // The drawer stays mounted while closed, so its query never remounts: each
  // open refetches the loaded pages in the background (no spinner), so a
  // session created or renamed elsewhere shows without a pull. After the
  // slide (open is 420ms): a response landing mid-slide re-rendered the list
  // while it moved (Jay, 2026-09-27: "not smooth").
  useRefetchOnOpen(open, refetchAll, DRAWER_REFETCH_DELAY_MS);
  // Pinned, Shared and Automated do not poll, and the own list polls only
  // for rows still starting: a running mark would stay after its run ends.
  // While the open drawer shows a running row, the lists refresh every 10 s.
  const runningPollMs = useMemo(
    () => drawerRunningPollInterval(open && isFocused, [...pinnedRows, ...mineRoots, ...sharedRoots, ...automatedRoots]),
    [open, isFocused, pinnedRows, mineRoots, sharedRoots, automatedRoots]
  );
  useEffect(() => {
    if (!runningPollMs) return;
    const timer = setInterval(() => void refetchAll(), runningPollMs);
    return () => clearInterval(timer);
  }, [runningPollMs, refetchAll]);
  const handleRetrySessions = useCallback(() => {
    haptics.tap();
    void refetchAll();
  }, [refetchAll]);
  const handleShowMoreSessions = useCallback(() => {
    void fetchNextPage();
  }, [fetchNextPage]);
  const handleEndReached = useCallback(() => {
    if (!sectionOpen('sessions')) return;
    if (shouldLoadMoreSessions({ hasNextPage, isFetchingNextPage, isRefreshing: refreshing })) {
      void fetchNextPage();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- sectionOpen reads `choices`
  }, [choices, projectId, hasNextPage, isFetchingNextPage, refreshing, fetchNextPage]);
  // The Account page's photo and name, so both surfaces show the same person.
  const profile = useProfileEditor();
  // The avatar's ring colour.
  const planName = useActivePlanName();

  // The list scrolls under the bottom bar's fade; its last row rests above
  // the controls.
  // More room at the drawer's foot (Jay, 2026-11-11): the bar sits
  // DRAWER_BAR_BOTTOM_GAP above the home indicator, and the list ends
  // DRAWER_LIST_END_EXTRA further above the bar.
  const listBottomPadding = usePinnedBarInset(BAR_CONTROL_HEIGHT, DRAWER_BAR_BOTTOM_GAP) + DRAWER_LIST_END_EXTRA;

  // Top fade: follows the scroll offset on the UI thread (no re-render per frame).
  const listScrollY = useSharedValue(0);
  const onListScroll = useAnimatedScrollHandler((event) => {
    listScrollY.value = event.contentOffset.y;
  });
  const topFadeStyle = useAnimatedStyle(() => ({
    opacity: interpolate(listScrollY.value, [0, LIST_TOP_FADE_HEIGHT], [0, 1], Extrapolation.CLAMP),
  }));

  // ── Navigation guard ──
  // A second tap on a pill before the drawer has closed would navigate a
  // second time. The first navigating tap sets the guard; it resets when the
  // drawer's visibility flips (fully closed, or visible again). The drawer
  // content stays mounted while closed, so the reset is driven by the
  // drawer's own progress value, not by mount or a timer.
  const navigatingRef = useRef(false);
  const progress = useDrawerProgress();
  const resetNavigating = useCallback(() => {
    navigatingRef.current = false;
  }, []);
  useAnimatedReaction(
    () => progress.value > DRAWER_CLOSED_PROGRESS,
    (visible, wasVisible) => {
      if (visible !== wasVisible) scheduleOnRN(resetNavigating);
    },
    [resetNavigating]
  );

  /**
   * Close the drawer, then run `navigate` on the next frame. The drawer
   * library starts its close in a layout effect of the commit that sets
   * `open` to false. Navigating in the same tick put the new page's mount
   * (its module graph and first render) into that commit, so the drawer
   * stayed open, frozen, until the page had rendered: up to seconds on a
   * cold page. One frame later the close already runs on the UI thread,
   * and the page renders while the drawer slides away. On Android the page
   * shows `next`, the tapped page's header, until then (`NextPageCover`).
   */
  const mountedRef = useRef(true);
  const closeThenRafRef = useRef<number | null>(null);
  const layoutRafRef = useRef<number | null>(null);
  const scrollRetryRafRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      mountedRef.current = false;
      if (typeof cancelAnimationFrame === 'function') {
        if (closeThenRafRef.current !== null) cancelAnimationFrame(closeThenRafRef.current);
        if (layoutRafRef.current !== null) cancelAnimationFrame(layoutRafRef.current);
        if (scrollRetryRafRef.current !== null) cancelAnimationFrame(scrollRetryRafRef.current);
      }
      closeThenRafRef.current = null;
      layoutRafRef.current = null;
      scrollRetryRafRef.current = null;
    },
    []
  );

  const closeThen = useCallback(
    (navigate: () => void, next?: NextPage) => {
      const covers = Platform.OS === 'android' && next != null;
      if (covers) coverWithNextPage(next);
      onClose();
      if (typeof cancelAnimationFrame === 'function' && closeThenRafRef.current !== null) {
        cancelAnimationFrame(closeThenRafRef.current);
      }
      closeThenRafRef.current = requestAnimationFrame(() => {
        closeThenRafRef.current = null;
        if (mountedRef.current) navigate();
        if (covers) uncoverIfAlreadyOpen();
      });
    },
    [onClose]
  );

  /**
   * Close the drawer and navigate once. Later taps (any row, any pill) are
   * ignored until reset: the JS thread stays free while the drawer closes, so
   * a second tap would otherwise queue a second navigation. `haptic: false`
   * for a session row: its open path taps itself (ProjectScreen).
   */
  const navigateOnce = useCallback(
    (navigate: () => void, { haptic = true, next }: { haptic?: boolean; next?: NextPage } = {}) => {
      if (navigatingRef.current) return;
      navigatingRef.current = true;
      if (haptic) haptics.tap();
      closeThen(navigate, next);
    },
    [closeThen]
  );

  // ── Handlers ──

  // Search opens the Sessions page with its search field already focused —
  // the drawer's only way to it now that the plain "Sessions" row is gone.
  // Bumping `searchFocusNonce` also focuses the field when already on Sessions.
  const goToSearch = useCallback(
    () =>
      navigateOnce(
        () => {
          useSessionFilterStore.getState().requestSearchFocus();
          onNavigateRoute(PROJECT_SESSIONS_ROUTE, { autoFocusSearch: '1' });
        },
        { next: activeNavKey === 'sessions' ? undefined : { kind: 'page', title: 'Sessions' } }
      ),
    [navigateOnce, onNavigateRoute, activeNavKey]
  );

  const goToFiles = useCallback(
    () =>
      navigateOnce(() => onNavigateRoute(PROJECT_FILES_ROUTE), {
        next: activeNavKey === 'files' ? undefined : { kind: 'page', title: PAGE_TABS['page:files-nav'].label },
      }),
    [navigateOnce, onNavigateRoute, activeNavKey]
  );

  const goToArtifacts = useCallback(
    () =>
      navigateOnce(() => onNavigateRoute(PROJECT_ARTIFACTS_ROUTE), {
        next: activeNavKey === 'library' ? undefined : { kind: 'page', title: t('library.title') },
      }),
    [navigateOnce, onNavigateRoute, activeNavKey, t]
  );

  // Review is a tab-store page, not a drawer route: `navigateToPage` alone is
  // enough regardless of which project route is focused (ProjectScreen's old
  // gear button used the same call).
  const goToReview = useCallback(
    () =>
      navigateOnce(() => onOpenPage('page:review'), {
        next: activeNavKey === 'review' ? undefined : { kind: 'page', title: PAGE_TABS['page:review'].label },
      }),
    [navigateOnce, onOpenPage, activeNavKey]
  );

  // A ref: with the id as a dependency, every row re-rendered on each session change.
  const openSessionIdRef = useRef(activeProjectSessionId);
  openSessionIdRef.current = activeProjectSessionId;
  const handleOpenProjectSession = useCallback(
    (session: ProjectSession) =>
      navigateOnce(() => onOpenProjectSession(session), {
        haptic: false,
        // The open session's own row only closes the drawer.
        next:
          session.session_id === openSessionIdRef.current
            ? undefined
            : { kind: 'thread', title: sessionDisplayTitle(session) },
      }),
    [navigateOnce, onOpenProjectSession]
  );

  const handleOpenSubsession = useCallback(
    (parent: ProjectSession, childId: string) => navigateOnce(() => onOpenSubsession(parent, childId), { haptic: false }),
    [navigateOnce, onOpenSubsession]
  );

  const activeParentSessionIdRef = useRef(activeParentSessionId);
  activeParentSessionIdRef.current = activeParentSessionId;
  const toggleParent = useCallback(
    (session: ProjectSession) => {
      const currentChoices = useSessionTreeStore.getState().choices;
      const expanded = isParentExpanded({
        explicit: currentChoices[parentKey(projectId, session.session_id)],
        isActiveParent: session.session_id === activeParentSessionIdRef.current,
        searchMatch: undefined,
      });
      setChoice(parentKey(projectId, session.session_id), !expanded);
    },
    [setChoice, projectId]
  );

  const toggleSection = useCallback(
    (section: DrawerSectionId, nextOpen: boolean) => {
      haptics.selection();
      setChoice(sectionKey(projectId, section), nextOpen);
    },
    [projectId, setChoice]
  );

  const moreContextValue = useMemo<DrawerMoreContextValue>(
    () => ({
      loading: {
        pinned: Boolean(readingMore.pinned) || pinnedFetchingNext,
        shared: Boolean(readingMore.shared) || sharedFetchingNext,
        automated: Boolean(readingMore.automated) || automatedFetchingNext,
      },
      onShowMore: showMoreIn,
    }),
    [readingMore, pinnedFetchingNext, sharedFetchingNext, automatedFetchingNext, showMoreIn]
  );

  const renderChild = useCallback(
    (child: ProjectSession, trunkBelow: boolean) => (
      <DrawerSessionNode
        key={child.session_id}
        session={child}
        shown={child.session_id === activeProjectSessionId}
        activeRuntimeId={child.session_id === activeProjectSessionId ? activeRuntimeSessionId : null}
        needsYou={needsYouBySession.get(child.session_id)}
        nested
        trunkBelow={trunkBelow}
        onPress={handleOpenProjectSession}
        onLongPress={onSessionActions}
        onPressSubsession={handleOpenSubsession}
      />
    ),
    [activeProjectSessionId, activeRuntimeSessionId, needsYouBySession, handleOpenProjectSession, handleOpenSubsession, onSessionActions]
  );

  const renderItem = useCallback(
    ({ item }: { item: DrawerItem }) => {
      if (item.kind === 'header') {
        return (
          <DrawerSectionHeaderCell
            section={item.section}
            title={item.title}
            open={item.open}
            onToggle={toggleSection}
          />
        );
      }
      if (item.kind === 'more') {
        const section: SideSection =
          item.section === 'pinned' || item.section === 'shared' ? item.section : 'automated';
        return <DrawerShowMoreCell section={section} />;
      }
      if (item.kind === 'children') {
        return (
          <View className={ROW_COLUMN}>
            <DrawerSessionChildren
              projectId={projectId}
              parent={item.session}
              renderChild={renderChild}
              moreInset={NESTED_SESSION_INDENT}
            />
          </View>
        );
      }
      const shown = item.session.session_id === activeProjectSessionId;
      return (
        <View className={ROW_COLUMN}>
          <DrawerSessionNode
            session={item.session}
            shown={shown}
            activeRuntimeId={shown ? activeRuntimeSessionId : null}
            needsYou={needsYouBySession.get(item.session.session_id)}
            starter={item.section === 'shared' || item.section === 'automated' ? starterOf(item.session) : undefined}
            expanded={isExpanded(item.session)}
            onToggleChildren={toggleParent}
            onPress={handleOpenProjectSession}
            onLongPress={onSessionActions}
            onPressSubsession={handleOpenSubsession}
          />
        </View>
      );
    },
    [
      projectId,
      toggleSection,
      renderChild,
      starterOf,
      isExpanded,
      toggleParent,
      activeProjectSessionId,
      activeRuntimeSessionId,
      needsYouBySession,
      handleOpenProjectSession,
      handleOpenSubsession,
      onSessionActions,
    ]
  );

  const mutedColor = isDark ? THEME.dark.mutedForeground : THEME.light.mutedForeground;
  const stateBlock = useMemo(
    () => (
      <View className={ROW_COLUMN}>
        {sessionsListState === 'loading' ? (
          <DrawerListLoader />
        ) : sessionsListState === 'error' ? (
          // The query failed and nothing survived to show — never read this as
          // "No sessions yet" (COR-146).
          <View className="items-center gap-2 px-3 py-6">
            <Text variant="small" className="leading-5">
              {t('sidebar.loadErrorTitle', "Couldn't load sessions")}
            </Text>
            <Text variant="muted" className="text-center">
              {t('sidebar.loadErrorSubtitle', "Kortix didn't respond. Your sessions are safe.")}
            </Text>
            <View className="mt-1">
              <Button variant="secondary" size="sm" className="rounded-full" onPress={handleRetrySessions}>
                <Text maxFontSizeMultiplier={BUTTON_LABEL_MAX_FONT_SCALE.sm}>
                  {t('sidebar.tryAgain', 'Try again')}
                </Text>
              </Button>
            </View>
          </View>
        ) : sessionsListState === 'empty' && sidesSettled && items.length === 0 ? (
          <View
            className="items-center py-8"
            accessible
            accessibilityRole="image"
            accessibilityLabel={t('sidebar.noSessions', 'No sessions yet')}>
            <DrawerEmptyFlower color={mutedColor} />
          </View>
        ) : sessionsListState === 'more' && !mineLoadingMore ? (
          // No row on the pages read so far, and the viewer's own list has a
          // next page (KRTX-1727): offer it. While it loads, the footer loader
          // shows. A Shared or Automated next page has its section's Show more.
          <ShowMoreRow onPress={handleShowMoreSessions} />
        ) : null}
      </View>
    ),
    [sessionsListState, sidesSettled, items.length, mineLoadingMore, mutedColor, handleRetrySessions, handleShowMoreSessions, t]
  );
  const revealOnLayoutRef = useRef<() => void>(() => {});

  // The nav pills scroll with the list, as its first rows: pinned above it,
  // every new pill took list height away for good.
  const listHeader = useMemo(
    () => (
      <View>
        <View className={ROW_COLUMN}>
          <NavPill
            icon={MagnifyingGlassIcon}
            label={t('sidebar.search', 'Search')}
            onPress={goToSearch}
          />
          <NavPill
            icon={FileTextIcon}
            label={t('sidebar.files', 'Files')}
            onPress={goToFiles}
            active={activeNavKey === 'files'}
          />
          {showLibrary ? (
            <NavPill
              icon={BooksRegularIcon}
              label={t('library.title')}
              onPress={goToArtifacts}
              active={activeNavKey === 'library'}
            />
          ) : null}
          {showReview ? (
            <NavPill
              icon={GitPullRequestIcon}
              label={t('sidebar.review', 'Review')}
              accessibilityLabel={
                reviewNeedsYouCount > 0
                  ? t('sidebar.reviewPending', {
                      defaultValue: 'Review, {{count}} pending',
                      count: reviewNeedsYouCount,
                    })
                  : t('sidebar.review', 'Review')
              }
              onPress={goToReview}
              active={activeNavKey === 'review'}
              trailing={<CountBadge count={reviewNeedsYouCount} tone="waiting" />}
            />
          ) : null}
        </View>
        {sessionsListState === 'rows' ? null : stateBlock}
      </View>
    ),
    [
      goToSearch,
      goToFiles,
      goToArtifacts,
      t,
      goToReview,
      showReview,
      showLibrary,
      reviewNeedsYouCount,
      activeNavKey,
      sessionsListState,
      stateBlock,
    ]
  );

  // ── Open thread into view (on open) ──
  // The drawer keeps its scroll while closed. On open, the open thread's row
  // (or its parent's, for a sub-agent) is scrolled into view when it sits
  // outside the visible rows, before the page card slides off it.
  const listRef = useRef<FlatList<DrawerItem>>(null);
  const visibleKeysRef = useRef<Set<string> | null>(null);
  const revealPendingRef = useRef(false);
  const revealRetriedRef = useRef(false);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const activeIdsRef = useRef({ active: activeProjectSessionId, parent: activeParentSessionId });
  activeIdsRef.current = { active: activeProjectSessionId, parent: activeParentSessionId };
  // Stays pending until the row is found (it may arrive with the open's
  // refetch), the user scrolls, or the drawer closes.
  const listHeightRef = useRef(0);
  const lastVisibleIndexRef = useRef(-1);
  const sectionRowsRef = useRef<Record<DrawerSectionId, readonly ProjectSession[]>>({
    pinned: pinnedRows,
    sessions: mineRoots,
    shared: sharedRoots,
    automated: automatedRoots,
  });
  sectionRowsRef.current = { pinned: pinnedRows, sessions: mineRoots, shared: sharedRoots, automated: automatedRoots };
  const listBottomPaddingRef = useRef(listBottomPadding);
  listBottomPaddingRef.current = listBottomPadding;
  const onListLayout = useCallback((event: LayoutChangeEvent) => {
    listHeightRef.current = event.nativeEvent.layout.height;
    // No viewability report a frame after layout: no list row shows (the
    // header fills the screen), which the reveal reads as "none visible".
    if (typeof cancelAnimationFrame === 'function' && layoutRafRef.current !== null) {
      cancelAnimationFrame(layoutRafRef.current);
    }
    layoutRafRef.current = requestAnimationFrame(() => {
      layoutRafRef.current = null;
      if (!mountedRef.current) return;
      if (visibleKeysRef.current === null) visibleKeysRef.current = new Set();
      revealOnLayoutRef.current();
    });
  }, []);
  const revealActiveRow = useCallback(() => {
    const { active, parent } = activeIdsRef.current;
    if (!active) {
      revealPendingRef.current = false;
      return;
    }
    const visible = visibleKeysRef.current;
    const rows = itemsRef.current;
    // Wait for the list to have rows and to report which of them show.
    if (!visible || rows.length === 0) return;
    const rootIndex = (id: string | null) =>
      id ? rows.findIndex((item) => item.kind === 'root' && item.session.session_id === id) : -1;
    let index = rootIndex(active);
    if (index < 0) index = rootIndex(parent);
    if (index < 0) {
      // In a collapsed section: its header stands for the row.
      const section = (Object.keys(sectionRowsRef.current) as DrawerSectionId[]).find((id) =>
        sectionRowsRef.current[id].some((session) => session.session_id === active || session.session_id === parent)
      );
      if (section) index = rows.findIndex((item) => item.kind === 'header' && item.section === section);
    }
    if (index < 0) return;
    revealPendingRef.current = false;
    // The pinned bottom bar covers about this many of the last visible rows.
    const coveredRows = Math.ceil(listBottomPaddingRef.current / DRAWER_ROW_HEIGHT);
    if (visible.has(drawerItemKey(rows[index])) && index <= lastVisibleIndexRef.current - coveredRows) return;
    revealRetriedRef.current = false;
    listRef.current?.scrollToIndex({ index, viewPosition: ACTIVE_ROW_VIEW_POSITION, animated: false });
  }, []);
  const openRef = useRef(open);
  openRef.current = open;
  revealOnLayoutRef.current = () => {
    if (!openRef.current && revealPendingRef.current) revealActiveRow();
  };
  // Pre-position the active row while the drawer is closed whenever the active
  // session changed — never scroll on frame 0 of the open slide.
  const lastRevealedSessionRef = useRef<string | null>(null);
  useEffect(() => {
    if (activeProjectSessionId === lastRevealedSessionRef.current) return;
    lastRevealedSessionRef.current = activeProjectSessionId;
    revealPendingRef.current = Boolean(activeProjectSessionId);
    if (!openRef.current && revealPendingRef.current) revealActiveRow();
  }, [activeProjectSessionId, revealActiveRow]);
  const stopReveal = useCallback(() => {
    revealPendingRef.current = false;
  }, []);
  useEffect(() => {
    if (!openRef.current && revealPendingRef.current) revealActiveRow();
  }, [items, revealActiveRow]);
  const onViewableItemsChanged = useCallback(
    ({ viewableItems }: { viewableItems: ListViewToken[] }) => {
      visibleKeysRef.current = new Set(viewableItems.map((token) => token.key));
      lastVisibleIndexRef.current = Math.max(-1, ...viewableItems.map((token) => token.index ?? -1));
      if (!openRef.current && revealPendingRef.current) revealActiveRow();
    },
    [revealActiveRow]
  );
  // The row is past the rendered window: jump near it by the average row
  // height, then try once more after that window renders.
  const onScrollToIndexFailed = useCallback(
    (info: { index: number; averageItemLength: number }) => {
      listRef.current?.scrollToOffset({ offset: info.averageItemLength * info.index, animated: false });
      if (revealRetriedRef.current) return;
      revealRetriedRef.current = true;
      if (typeof cancelAnimationFrame === 'function' && scrollRetryRafRef.current !== null) {
        cancelAnimationFrame(scrollRetryRafRef.current);
      }
      scrollRetryRafRef.current = requestAnimationFrame(() => {
        scrollRetryRafRef.current = null;
        if (!mountedRef.current) return;
        listRef.current?.scrollToIndex({ index: info.index, viewPosition: ACTIVE_ROW_VIEW_POSITION, animated: false });
      });
    },
    []
  );

  const handleNewSession = useCallback(() => {
    navigateOnce(onNewSession);
  }, [navigateOnce, onNewSession]);

  // Settings: a page sheet (SettingsSheet). On iOS it presents over the open
  // drawer, which stays open under it: closing the sheet returns to the
  // sidebar. A second tap finds the sheet on top and does nothing
  // (`drawerRouteMove` → `none`). On Android the sheet renders inside the
  // page card, which the open drawer covers, so the drawer closes first.
  const goToAccount = useCallback(() => {
    if (Platform.OS === 'android') {
      navigateOnce(() => onNavigateRoute(PROJECT_ACCOUNT_ROUTE), {
        next: { kind: 'sheet', title: t('account.title', 'Settings') },
      });
      return;
    }
    haptics.tap();
    onNavigateRoute(PROJECT_ACCOUNT_ROUTE);
  }, [navigateOnce, onNavigateRoute, t]);

  const showPageLoader = mineLoadingMore && open;
  const listFooter = useMemo(
    () => (
      <View>
        {showPageLoader ? (
          <View className="items-center py-4">
            <KortixLoader size="small" />
          </View>
        ) : null}
      </View>
    ),
    [showPageLoader]
  );

  // The drawer surface (bg-chrome-background): the bottom bar's fade ends on
  // it, and the top fade (rows scrolling up under the switcher row) starts on it.
  const chrome = isDark ? THEME.dark.chromeBackground : THEME.light.chromeBackground;
  const topFadeColors = useMemo(() => [withAlpha(chrome, 1), withAlpha(chrome, 0)] as const, [chrome]);
  const listContentContainerStyle = useMemo(() => ({ paddingBottom: listBottomPadding }), [listBottomPadding]);
  const refreshControl = useMemo(
    () => <AppRefreshControl refreshing={refreshing} onRefresh={handleRefresh} />,
    [refreshing, handleRefresh]
  );
  const glassy = useGlass();
  const accent = useAccentTint();
  const tone = isDark ? 'dark' : 'light';
  // Opaque hex primary tint so dark/light iOS 26 Liquid Glass primary pill stays crisp.
  const primaryToken = THEME[tone].primary;
  const primaryFill =
    typeof toHexColor === 'function' && typeof primaryToken === 'string' && primaryToken.startsWith('hsl(')
      ? toHexColor(primaryToken)
      : primaryToken;
  const newSessionTint = accent.isCustom ? accent.ctaFill : primaryFill;
  const newSessionFg = accent.isCustom ? accent.ctaOnFill : undefined;
  const newSessionStyle = useMemo(
    () => (!glassy && accent.isCustom ? { backgroundColor: accent.ctaFill } : undefined),
    [glassy, accent.isCustom, accent.ctaFill]
  );
  const newSessionTextStyle = useMemo(
    () => (newSessionFg ? [NEW_SESSION_LABEL_STYLE, { color: newSessionFg }] : NEW_SESSION_LABEL_STYLE),
    [newSessionFg]
  );
  const newSessionLabel = t('sidebar.newSession', 'New session');
  const accountLabel = planName
    ? t('sidebar.accountPlan', { defaultValue: 'Account, {{plan}} plan', plan: planName })
    : t('sidebar.account', 'Account');

  // Stable elements: an open or a close, and each query that settles after it,
  // re-renders this component, and none of them changes the list or the bar.
  const list = useMemo(
    () => (
      <Animated.FlatList
        ref={listRef}
        style={DRAWER_LIST_STYLE}
        data={items}
        keyExtractor={drawerItemKey}
        renderItem={renderItem}
        showsVerticalScrollIndicator={false}
        onScroll={onListScroll}
        scrollEventThrottle={16}
        windowSize={5}
        maxToRenderPerBatch={8}
        initialNumToRender={10}
        updateCellsBatchingPeriod={50}
        overScrollMode="never"
        contentContainerStyle={listContentContainerStyle}
        ListHeaderComponent={listHeader}
        // Load the next page about one screen before the end of the list.
        onEndReached={handleEndReached}
        onEndReachedThreshold={0.6}
        refreshControl={refreshControl}
        ListFooterComponent={listFooter}
        onViewableItemsChanged={onViewableItemsChanged}
        onScrollToIndexFailed={onScrollToIndexFailed}
        onScrollBeginDrag={stopReveal}
        onLayout={onListLayout}
        // Rows that arrive above the visible ones (a new run, a sub-agent
        // list loading) keep the rows under the finger in place. Near the
        // top, the list stays at the top.
        maintainVisibleContentPosition={MAINTAIN_VISIBLE_DRAWER}
      />
    ),
    [
      items,
      renderItem,
      onListScroll,
      listContentContainerStyle,
      listHeader,
      handleEndReached,
      refreshControl,
      listFooter,
      onViewableItemsChanged,
      onScrollToIndexFailed,
      stopReveal,
      onListLayout,
    ]
  );
  const bottomBar = useMemo(
    () => (
      <PinnedBar
        controlHeight={BAR_CONTROL_HEIGHT}
        background={chrome}
        blur
        dark={isDark}
        bottomGap={DRAWER_BAR_BOTTOM_GAP}
        fadeAbove={DRAWER_BAR_FADE_ABOVE}
        strong
        className="px-4">
        <GlassGroup spacing={8} style={BOTTOM_BAR_GROUP_STYLE}>
          <GlassButtons radius={BAR_RADIUS}>
            <Button
              variant="ghost"
              size="icon-lg"
              className="rounded-full"
              onPress={goToAccount}
              accessibilityLabel={accountLabel}
              hitSlop={2}>
              {/* The avatar wears its plan's gradient ring. */}
              <View pointerEvents="none">
                <PlanRingAvatar
                  imageUrl={profile.avatarUrl}
                  fallbackText={profile.displayName}
                  email={profile.email}
                  planName={planName}
                  size={glassy ? AVATAR_ON_GLASS : BAR_CONTROL_HEIGHT}
                  gapColor={chrome}
                />
              </View>
            </Button>
          </GlassButtons>
          <GlassButtons tintColor={newSessionTint} radius={BAR_RADIUS}>
            <Button
              size="default"
              variant="default"
              className="rounded-full"
              style={newSessionStyle}
              onPress={handleNewSession}
              accessibilityLabel={newSessionLabel}>
              <Icon as={PlusIcon} size={20} color={newSessionFg} />
              <Text
                numberOfLines={1}
                className="font-roobert-medium"
                style={newSessionTextStyle}
                maxFontSizeMultiplier={BUTTON_LABEL_MAX_FONT_SCALE.lg}>
                {newSessionLabel}
              </Text>
            </Button>
          </GlassButtons>
        </GlassGroup>
      </PinnedBar>
    ),
    [
      chrome,
      isDark,
      goToAccount,
      accountLabel,
      profile.avatarUrl,
      profile.displayName,
      profile.email,
      planName,
      glassy,
      newSessionTint,
      newSessionStyle,
      handleNewSession,
      newSessionLabel,
      newSessionFg,
      newSessionTextStyle,
    ]
  );

  return (
    // One icon column: nav icons, bot marks and session status marks each sit
    // in a 24pt slot (`w-6`) whose left edge is 20pt from the drawer edge
    // (a 4pt `px-1` column, then the row's `px-4`). `insets.left`: a landscape
    // notch. No fill of its own: the Drawer's root paints the same chrome
    // surface (`useDrawerBackdropColor`), so the page card's soft shadow falls
    // across the sidebar's edge instead of being cut off by it.
    <View className="flex-1" style={{ paddingTop: insets.top, paddingLeft: insets.left }}>
      <SwitcherRow
        projectName={project?.name ?? ''}
        projectIcon={project?.icon}
        projectGlyph={project?.icon_glyph}
        onPress={openSwitcher}
        onClose={Platform.OS === 'android' ? onClose : undefined}
      />

      <View className="flex-1">
        <DrawerOpenContext.Provider value={open}>
          <DrawerMoreContext.Provider value={moreContextValue}>
          {/* Expanded sub-session trees survive virtualisation; the drawer stays
              mounted, so they stay expanded while the project is open. */}
          <SubsessionTreeMemory>
            {list}
          </SubsessionTreeMemory>
          </DrawerMoreContext.Provider>
        </DrawerOpenContext.Provider>
        {/* Top fade: rows fade out under the switcher row instead of a hard edge. */}
        <Animated.View
          pointerEvents="none"
          style={[{ position: 'absolute', top: 0, left: 0, right: 0, height: LIST_TOP_FADE_HEIGHT }, topFadeStyle]}>
          <LinearGradient colors={topFadeColors} style={StyleSheet.absoluteFill} />
        </Animated.View>
      </View>

      {/* 2-part floating bottom bar: Avatar · + New session pill,
          sharing one `GlassGroup` (`GlassContainer`) over the drawer surface's fade. */}
      {bottomBar}
    </View>
  );
});
