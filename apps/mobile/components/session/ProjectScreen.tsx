/**
 * ProjectScreen — single-column project screen.
 *
 * Presents the project screen as one column that switches between three states:
 *   - project home (ProjectHome — Kortix symbol, fixed greeting, composer)
 *   - a thread (the existing SessionPage — reused verbatim)
 *   - a tool page (Files / Terminal / Browser / … — the existing page components)
 *
 * It REUSES the legacy screen's connect/streaming/tab-store/sandbox engine 1:1:
 * every hook, ref, effect and handler that drives session creation, the /start
 * connect loop, and runtime session pinning is copied verbatim from
 * ProjectScreenLegacy (roughly lines 904–1780). Only the presentation (the old
 * three-pane drawer JSX) is replaced.
 *
 * It is the layout of app/projects/[id]/: a nested stack of project home
 * (index), at most one covering route: the open page, thread, or connecting
 * session (view), Sessions, Files, Account, or Notifications, and the sub-pages pushed over
 * it (page: project Settings, Schedules, Secrets; Files over the thread,
 * from the session ··· sheet). Every project page shows
 * the hamburger and the drawer opens on it, except a sub-page, which shows
 * Go back. Android back from a sub-page pops it; from a covering route it
 * returns to project home; from project home it does nothing. Only the
 * switcher sheet (COR-124/COR-157 Task 4) leaves this project, for a
 * different one (see ProjectRoutes).
 */

import { useStackMotion } from '@/lib/ui/reduce-motion';
import { useMotionStore } from '@/stores/motion-store';
import { useState, useCallback, useMemo, useRef, useEffect, useLayoutEffect } from 'react';
import { useProjectSessionConnect } from '@/lib/session/project-connect';
import { cancelComposerFocus, markComposerFocus } from '@/lib/onboarding/composer-handoff';
import { useToast } from '@/components/kortix/toast-provider';
import { useLeaveMissingProject } from '@/lib/projects/confirm-project';
import { useProjectHomeSend } from '@/components/session/use-project-home-send';
import { useProjectStack } from '@/components/session/use-project-stack';
import { useLastViewedThread } from '@/components/session/use-last-viewed-thread';
import { Keyboard, Platform, View, useWindowDimensions } from 'react-native';
import { Stack, useIsFocused, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';

import { useSandboxContext } from '@/contexts/SandboxContext';
import { SessionConnecting } from '@/components/session/SessionConnecting';
import { SessionThreadTitle } from '@/components/session/SessionThreadTitle';
import { useAuthContext } from '@/contexts';
import { usePushStore } from '@/stores/push-store';
import { useTabStore, PAGE_TABS } from '@/stores/tab-store';
import { useLastProjectStore } from '@/stores/last-project-store';
import {
  PROJECT_ACCOUNT_ROUTE,
  PROJECT_ARTIFACTS_ROUTE,
  PROJECT_FILES_ROUTE,
  PROJECT_HOME_ROUTE,
  PROJECT_INBOX_ROUTE,
  PROJECT_NEEDS_YOU_ROUTE,
  PROJECT_PAGE_ROUTE,
  PROJECT_SESSIONS_ROUTE,
  PROJECT_VIEW_ROUTE,
  ProjectDrawerOpenProvider,
  ProjectHomeContentProvider,
  ProjectRouteProvider,
  ProjectViewContentProvider,
  useProjectDrawerOpen,
  type ProjectRouteValue,
} from '@/components/session/ProjectRoutes';
import { FloatingMenuButton } from '@/components/session/FloatingMenuButton';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import {
  DRAWER_SWAP_PARAMS,
  drawerPageViewKey,
  drawerRowSwapKey,
  drawerSwapApplies,
  pageBackMove,
  projectRouteAnimation,
  drawerSessionRowMove,
  drawerThreadMove,
  shownProjectSessionId,
  projectEdgeGesture,
  projectViewKey,
  type DrawerPageId,
  type ProjectDrawerRoute,
  type SubPageId,
} from '@/lib/session/project-stack';
import { ProjectSwitcherSheet } from '@/components/projects/ProjectSwitcherSheet';
import {
  pendingOpenedThread,
  threadSandboxReady,
} from '@/lib/session/session-sandbox';
import { nextPageFocused, nextPageShown } from '@/lib/session/next-page';
import { NextPageCover } from '@/components/session/NextPageCover';
import { PageBody } from '@/components/kortix/page-body';
import { PageFrame } from '@/components/kortix/page-frame';
import { ProjectHome } from '@/components/session/ProjectHome';
import {
  sessionDisplayTitle,
  subsessionTitle,
} from '@/lib/session/session-list';
import { subAgentRelation, subAgentsOf, type SubAgentRelation } from '@/lib/session/sub-agents';
import { ProjectLeftDrawer } from '@/components/session/ProjectLeftDrawer';
import {
  SessionActionsLiveBridge,
  SessionActionsProvider,
  useSessionActions,
  useSessionActionsProviderValue,
  type SessionActionsPage,
} from '@/components/session/use-session-actions';
import { NATIVE_MENU_AVAILABLE } from '@/components/kortix/native-menu-button';
import {
  SessionActionsSheet,
  type SessionActionsInitialView,
  type SessionActionsSheetRef,
} from '@/components/session/SessionActionsSheet';
import { SubAgentListSheet } from '@/components/session/SubAgentListSheet';
import type { SheetRef } from '@/components/kortix/sheet';
import { Drawer } from 'react-native-drawer-layout';
import { DrawerPeekCard, DrawerSidebarDim, useDrawerColors } from '@/components/session/DrawerPeekCard';
import { haptics, useOpenHaptic } from '@/lib/haptics';
import {
  useProject,
  useProjectSession,
  useProjectSessions,
  useSessionChildren,
} from '@/lib/projects/hooks';
import { DRAWER_CLOSE, DRAWER_OPEN } from '@/lib/ui/drawer-springs';
import type { LegacyPanGesture } from 'react-native-gesture-handler';
import {
  DRAWER_OPEN_ACTIVATION,
  DRAWER_OPEN_FAIL_LEFT,
  drawerSwipeEdgeWidth,
  androidDrawerWidth,
  projectDrawerWidth,
} from '@/lib/ui/drawer-layout';
import { useReviewNeedsYou } from '@/lib/review/use-review';
import { needsYouBySession } from '@/lib/session/needs-you';
import { runtimeSessionsOf, sessionParentId } from '@kortix/sdk';
import { ArtifactViewerSheet } from '@/components/artifacts/ArtifactViewerSheet';
import { KortixProjectProvider, useBots, useFeatureFlag, useNotificationInbox, useSessionsNeedingInput } from '@kortix/sdk/react';
import type { Bot } from '@kortix/sdk';
import { BotThreadMark, useMarkBotReadWhileVisible } from '@/components/bots/bot-chat';
import { agentChatBotId, agentChatPageId } from '@/lib/bots/agent-chat';
import { botChatOpenMove, botIdForSession } from '@/lib/bots/bot-rows';
import { NOTIFICATION_INBOX_LIMIT } from '@/lib/notifications/inbox';
import { carryOverLegacyKinds } from '@/lib/notifications/registration';
import { useSavedCopy } from '@/hooks/useSavedCopy';
import { preloadWhenIdle } from '@/lib/ui/idle-preload';
import type { ProjectSession } from '@/lib/projects/projects-client';

/**
 * The drawer's pan gesture, as `configureGestureHandler` receives it. The
 * library types it as gesture-handler 3's `PanGesture`, but it builds it with
 * the builder API (`Gesture.Pan()`): at runtime it is a `LegacyPanGesture`.
 */
type DrawerPan = Parameters<NonNullable<React.ComponentProps<typeof Drawer>['configureGestureHandler']>>[0];

// ── Tool pages (reused verbatim from the legacy page ternary) ──

// A page or transcript view renders only while open, so its module is required
// lazily on first render rather than when `ProjectHome` opens (avoiding eager
// evaluation of the 127 KB `SessionPage` + tool renderers at startup). Metro's
// `require` is synchronous (with `inlineRequires: true`): no Suspense boundary
// and no fallback flash. Modules are cached after the first call.
const Pages = {
  get SessionPage(): typeof import('@/components/session/SessionPage').SessionPage {
    return require('@/components/session/SessionPage').SessionPage;
  },
  get AgentChatPage(): typeof import('@/components/bots/AgentChatPage').AgentChatPage {
    return require('@/components/bots/AgentChatPage').AgentChatPage;
  },
  get ToolNavigationProvider(): typeof import('@/components/session/tool/shared/navigation').ToolNavigationProvider {
    return require('@/components/session/tool/shared/navigation').ToolNavigationProvider;
  },
  get BrowserPage(): typeof import('@/components/pages/BrowserPage').BrowserPage {
    return require('@/components/pages/BrowserPage').BrowserPage;
  },
  get SecretsNavPage(): typeof import('@/components/pages/SecretsNavPage').SecretsNavPage {
    return require('@/components/pages/SecretsNavPage').SecretsNavPage;
  },
  get MembersNavPage(): typeof import('@/components/pages/MembersNavPage').MembersNavPage {
    return require('@/components/pages/MembersNavPage').MembersNavPage;
  },
  get SchedulesPage(): typeof import('@/components/pages/SchedulesPage').SchedulesPage {
    return require('@/components/pages/SchedulesPage').SchedulesPage;
  },
  get FilesNavPage(): typeof import('@/components/pages/FilesNavPage').FilesNavPage {
    return require('@/components/pages/FilesNavPage').FilesNavPage;
  },
  get VersionsPage(): typeof import('@/components/pages/VersionsPage').VersionsPage {
    return require('@/components/pages/VersionsPage').VersionsPage;
  },
  get ReviewPage(): typeof import('@/components/pages/ReviewPage').ReviewPage {
    return require('@/components/pages/ReviewPage').ReviewPage;
  },
  get SettingsNavPage(): typeof import('@/components/pages/SettingsNavPage').SettingsNavPage {
    return require('@/components/pages/SettingsNavPage').SettingsNavPage;
  },
  get AppsPage(): typeof import('@/components/pages/AppsPage').AppsPage {
    return require('@/components/pages/AppsPage').AppsPage;
  },
  get GoalsPage(): typeof import('@/components/goals/GoalsPage').GoalsPage {
    return require('@/components/goals/GoalsPage').GoalsPage;
  },
};

/**
 * The pages a tap opens, most used first. Each is required on its first render,
 * so without this the first tap on each one also evaluated its module.
 * ProjectScreen evaluates them in idle time once the project has settled
 * (`preloadWhenIdle`); the tap then only renders. Static `require` strings:
 * Metro resolves them at build time.
 */
const PAGE_MODULES: ReadonlyArray<() => unknown> = [
  () => Pages.SessionPage,
  () => require('@/components/pages/FilesNavPage').FilesNavPage,
  () => require('@/components/artifacts/ArtifactsPage').ArtifactsPage,
  () => Pages.ReviewPage,
  () => require('@/components/settings/SettingsSheet').SettingsSheetLayout,
  () => require('@/components/settings/AccountPage').AccountPage,
  () => require('@/components/session/ProjectSessionsPage').ProjectSessionsPage,
  () => require('@/components/notifications/InboxPage').InboxPage,
  () => Pages.SettingsNavPage,
];
/** Wait this long after the project mounts: its own first render and reads come first. */
const PAGE_PRELOAD_DELAY_MS = 1_500;

/**
 * Android builds the Settings screen this long after the page on screen has
 * settled (`preloadRoute`). Files and Library gained nothing from it.
 */
const SETTINGS_PRELOAD_DELAY_MS = 2_500;

// ─── Module-local helpers (copied verbatim from ProjectScreenLegacy) ─────────


// ─── Main screen ────────────────────────────────────────────────────────────

/** A covering route's options: a drawer swap shows it with no push slide. */
const coveringRouteOptions = ({ route }: { route: { params?: object } }) => ({
  animation: useMotionStore.getState().reduceAnimation ? ('none' as const) : projectRouteAnimation(route.params),
});

/** Shared empty list: a fresh `[]` per render would re-render the thread. */
const EMPTY_SUB_AGENTS: ProjectSession[] = [];
const EMPTY_PROJECT_SESSIONS: ProjectSession[] = [];

function sameSubAgentRelation(a: SubAgentRelation | null, b: SubAgentRelation | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.type !== b.type) return false;
  if (a.type === 'parent' && b.type === 'parent') return a.count === b.count;
  if (a.type === 'child' && b.type === 'child') {
    return (
      a.parent.session_id === b.parent.session_id &&
      a.parentTitle === b.parentTitle &&
      a.parent.runtime_session_id === b.parent.runtime_session_id &&
      a.parent.updated_at === b.parent.updated_at
    );
  }
  return false;
}

function sameSubAgentList(a: ProjectSession[], b: ProjectSession[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      a[i].session_id !== b[i].session_id ||
      a[i].updated_at !== b[i].updated_at ||
      a[i].name !== b[i].name ||
      a[i].status !== b[i].status
    ) {
      return false;
    }
  }
  return true;
}

/** The stack's `screenListeners`, as a function of the focused route. */
type StackScreenListeners = Extract<
  NonNullable<React.ComponentProps<typeof Stack>['screenListeners']>,
  (...args: never[]) => unknown
>;

/** Android's drawer slides over the page; on iOS the page slides off the sidebar. */
const ANDROID_DRAWER = Platform.OS === 'android';
/** The Settings sheet's options (`account`): a native page sheet, swipe down to close. */
const SETTINGS_SHEET_OPTIONS = { presentation: 'modal', gestureEnabled: true } as const;
/** Android: the closing drawer uncovers the sheet, as it does every drawer page. No slide of its own. */
const settingsSheetOptions = ANDROID_DRAWER
  ? (screen: Parameters<typeof coveringRouteOptions>[0]) => ({ ...SETTINGS_SHEET_OPTIONS, ...coveringRouteOptions(screen) })
  : SETTINGS_SHEET_OPTIONS;
/** Sub-page route options: iOS full-screen swipe-back enabled. */
const SUB_PAGE_ROUTE_OPTIONS = { gestureEnabled: true, fullScreenGestureEnabled: true } as const;

/** The project stack's screen options. Module-level: the memoized stack element keeps one object. */
const PROJECT_STACK_SCREEN_OPTIONS = {
  headerShown: false,
  gestureEnabled: false,
  fullScreenGestureEnabled: false,
  freezeOnBlur: true,
} as const;

/**
 * The connecting view. Its status line hides under the open drawer; the open
 * state comes from its own context, so a drawer toggle re-renders this view
 * only, not the view route's element or the project route value.
 */
function DrawerAwareSessionConnecting(props: Omit<React.ComponentProps<typeof SessionConnecting>, 'showStatus'>) {
  const drawerOpen = useProjectDrawerOpen();
  return <SessionConnecting {...props} showStatus={!drawerOpen} />;
}

export function ProjectScreen() {
  const { id: projectId } = useLocalSearchParams<{ id: string }>();

  // Tabs are remembered PER PROJECT: switch the tab store onto this project's
  // scope before the first paint (see ProjectScreenLegacy).
  // `scopeReady` stays false for the first render, while the store can still
  // hold another screen's state: the project routes treat that render as
  // project home, so opening a project never flashes a page push.
  const [scopeReady, setScopeReady] = useState(false);
  useLayoutEffect(() => {
    if (!projectId) return;
    useTabStore.getState().setScope(projectId);
    setScopeReady(true);
  }, [projectId]);

  // The app reopens this project next launch (app/index.tsx → lib/projects/landing).
  const { user } = useAuthContext();
  const userId = user?.id;
  useEffect(() => {
    if (userId && projectId) useLastProjectStore.getState().remember(userId, projectId);
  }, [userId, projectId]);

  const { sandboxUrl, clearSandbox } = useSandboxContext();
  // Polls pause while a root screen (Account, settings) covers the project.
  const isFocused = useIsFocused();

  // The session actions sheet (COR-140 Task 5): one instance for the thread's
  // "···", the Sessions page's long press, and the drawer's session row long
  // press. `openSessionActions` goes on ProjectRouteValue, so every consumer
  // reaches it without its own state.
  const actionsSheetRef = useRef<SessionActionsSheetRef>(null);
  // `initialView` (COR-140): the thread header's title tap opens this same
  // sheet straight to Rename, and its Share button straight to Share
  // (KRTX-248), instead of a second implementation of either.
  const openSessionActions = useCallback((session: ProjectSession, initialView?: SessionActionsInitialView) => {
    actionsSheetRef.current?.present(session, initialView);
  }, []);
  // The project/account switcher (COR-124): mounted here once, beside the
  // other project sheets, not inside the drawer's content. The drawer's
  // switcher row opens it (`onOpenSwitcher`); the drawer stays open behind
  // the sheet, and a picked project closes both.
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const openSwitcher = useCallback(() => setSwitcherOpen(true), []);
  const closeSwitcher = useCallback(() => setSwitcherOpen(false), []);
  const { data: project, error: projectError } = useProject(projectId);
  const projectName = project?.name;

  // The pages load in idle time, not inside the first tap on each.
  useEffect(() => preloadWhenIdle(PAGE_MODULES, PAGE_PRELOAD_DELAY_MS), []);
  // A link to a deleted workspace, or the user was removed from this one.
  const toast = useToast();
  const { t: tWorkspace } = useTranslation();
  useLeaveMissingProject({
    userId,
    projectId,
    error: projectError,
    onLeave: () => toast.error(tWorkspace('workspace.notFound', 'Workspace not found.')),
  });

  // This phone's opt-outs reach the user's record once (KRTX-1742). A no-op
  // after the first success (`legacyKindsMigrated`).
  useEffect(() => {
    void carryOverLegacyKinds();
  }, []);

  // Persisted tab state (survives app restarts)
  const activeSessionId = useTabStore((s) => s.activeSessionId);
  const activePageId = useTabStore((s) => s.activePageId);

  // Data
  // Repo-first project sessions (web model): GET /projects/:id/sessions.
  const { data: projectSessions = EMPTY_PROJECT_SESSIONS } = useProjectSessions(projectId, { poll: isFocused });

  // Lightweight composer reset trigger passed into `ProjectHome` so covering
  // home resets ONLY `HomeComposer` + attachments without destroying &
  // remounting `ProjectHome`, its Skia hero, sheets, or queries.
  const [composerResetKey, setComposerResetKey] = useState(0);
  // The view route finished its push: home is covered, so reset the composer.
  // A push that ends AFTER the store already went home — Cancel tapped during
  // the push transition — is not a cover: resetting then would drop the draft
  // Cancel just restored.
  const handleViewCovered = useCallback(() => {
    if (isHomeRef.current) return;
    setComposerResetKey((key) => key + 1);
  }, []);
  const {
    connectingProjectSessionId, connectError, connectImage, restartingSession,
    connectingRow, connectingFirstPrompt, connectingTitle, activeProjectSession,
    openedThreadRef, openedProjectSessionIdsRef, pendingThreadFocusRef, returnThreadRef,
    isHomeRef, ensuringRef, navigateToSession, goHome, refreshSessionLists,
    firstPromptRef, freshSessionIdRef, erroredSessionRef, setConnectError, setConnectingProjectSessionId, showUpgradeForError,
    handleOpenProjectSession, handleOpenSessionById, handleRestartSession, handleRetryConnect,
    handleCancelConnect, initialDraft, consumeInitialDraft,
  } = useProjectSessionConnect(projectId, projectSessions, activeSessionId, activePageId, setComposerResetKey);

  // Review items that wait for the user. The project sheet that used to show
  // this as its Review row's badge is deleted (COR-123/COR-160 Task 3); the
  // drawer's Review row carries the same count now (Task 4). Open change
  // requests are among them (the API adapts them into the list). The root
  // polls the counts only (`GET /review/summary`); the items behind them load
  // only when the counts change (KRTX-2316).
  const reviewNeedsYou = useReviewNeedsYou(projectId ?? null, { poll: isFocused });
  const reviewNeedsYouCount = reviewNeedsYou.total;
  // The same items per originating session, plus the sessions whose agent
  // waits on a question (GET needs-input, polled every 30 s while this screen
  // is focused; KRTX-1739): the drawer's Needs you group.
  const needsInput = useSessionsNeedingInput(projectId ?? '', { enabled: isFocused });
  const needsYouSessions = useMemo(
    () => needsYouBySession(reviewNeedsYou.items, needsInput.data),
    [reviewNeedsYou.items, needsInput.data]
  );

  // Kortix Agents (`kortix_v2_ux`, falling back to legacy `kortix_bot`): off,
  // nothing below loads (a null project id) and the screen is unchanged. An
  // Agent chat is the tab-store page `page:agent:<botId>` (`AgentChatPage`):
  // its stored messages, no session. An older server's chat is a session: the
  // page hands its id back and it opens as any session. Which Agent such a
  // thread belongs to comes from the Agent list (`chat_session_id`), so a
  // relaunch or a notification shows the same header as a drawer tap.
  const v2UxFlag = useFeatureFlag(projectId, 'kortix_v2_ux');
  const legacyBotsFlag = useFeatureFlag(projectId, 'kortix_bot');
  const botsOn = v2UxFlag.enabled || legacyBotsFlag.enabled;
  const botsFlagLoading = !botsOn && (v2UxFlag.isLoading || legacyBotsFlag.isLoading);
  const botsQuery = useBots(botsOn ? projectId : null, { poll: isFocused });
  const botsLoaded = botsQuery.isSuccess;
  const botList = botsQuery.data;
  // Project session id → Bot id, for the chats this screen opened: the header
  // until the Bot list names the chat (a first chat, an older server).
  const [botChatSessions, setBotChatSessions] = useState<Readonly<Record<string, string>>>({});

  // The caller's notifications across every project (KRTX-1742): the home bell's
  // Notifications count. The Notifications page reads the same query (same
  // limit). It polls every 60 s while the app is in the foreground, and not
  // while a root screen covers the project.
  const inbox = useNotificationInbox({
    userId,
    limit: NOTIFICATION_INBOX_LIMIT,
    enabled: isFocused,
  });
  const notificationsUnreadCount = inbox.unreadCount;
  const inboxRef = useRef(inbox);
  inboxRef.current = inbox;


  // ── Handlers (copied verbatim from ProjectScreenLegacy) ──




  // The thread shows a sub-session of that row, not its root: the header
  // reads the sub-session's title and the title tap (rename of the project
  // session) is off. A pinned row decides by its pin: the by-id row is read
  // at connect, so its `runtime_sessions` snapshot misses a sub-agent started
  // later (KRTX-2316), and that thread then reads its runtime title. A row
  // with no pin yet decides by the snapshot.
  const activeRootRuntimeId = activeProjectSession
    ? activeProjectSession.runtime_session_id
    : null;
  const activeSubsession = useMemo(
    () =>
      activeProjectSession && activeSessionId && activeSessionId !== activeRootRuntimeId
        ? (runtimeSessionsOf(activeProjectSession).find((item) => item.id === activeSessionId) ?? null)
        : null,
    [activeProjectSession, activeSessionId, activeRootRuntimeId]
  );
  const showsSubsession =
    !!activeSubsession || (!!activeRootRuntimeId && !!activeSessionId && activeSessionId !== activeRootRuntimeId);

  // The open session's parent: that parent's children start open in the drawer.
  const activeParentSessionId = activeProjectSession ? sessionParentId(activeProjectSession) : null;
  // Its row, read by id (KRTX-2316): the first page does not hold an older parent.
  const activeParentSession = useProjectSession(projectId, activeParentSessionId).data ?? null;
  // Query the active session's direct children by parent id so sub-agents
  // beyond page 1 (50 rows) always appear in `SubAgentHeaderChip` and
  // `SubAgentListSheet`. Merged with cached `projectSessions` rows so newly
  // created children show immediately while the query settles.
  const activeSessionChildrenQuery = useSessionChildren(
    projectId,
    activeProjectSession?.session_id ?? null,
    { enabled: isFocused && !showsSubsession && !!activeProjectSession?.session_id }
  );
  const subAgentCandidates = useMemo(() => {
    const children = activeSessionChildrenQuery.sessions;
    if (children.length === 0) return projectSessions;
    const byId = new Map<string, ProjectSession>();
    for (const row of projectSessions) byId.set(row.session_id, row);
    for (const row of children) byId.set(row.session_id, row);
    return [...byId.values()];
  }, [projectSessions, activeSessionChildrenQuery.sessions]);
  // The runtime session to switch back to when leaving an in-process runtime
  // sub-session (no reconnect — same sandbox).
  const activeSubsessionParentRuntimeId = showsSubsession
    ? (activeSubsession?.parent_id ?? activeRootRuntimeId ?? null)
    : null;
  const activeSubsessionParentRuntimeIdRef = useRef<string | null>(null);
  activeSubsessionParentRuntimeIdRef.current = activeSubsessionParentRuntimeId;
  // The open thread's sub-agent relation (COR-162): in-process runtime
  // sub-sessions show a "Back to parent" chip pointing at the parent runtime
  // session; otherwise use the project-session relation over merged children.
  // Structurally stabilized so unchanged refetches keep the same references
  // and do not cascade re-renders into `SessionPage`.
  const prevSubAgentRelationRef = useRef<SubAgentRelation | null>(null);
  const activeSubAgentRelation = useMemo(() => {
    let next: SubAgentRelation | null;
    if (showsSubsession && activeProjectSession) {
      const parentSub =
        activeSubsession?.parent_id && activeSubsession.parent_id !== activeRootRuntimeId
          ? (runtimeSessionsOf(activeProjectSession).find((item) => item.id === activeSubsession.parent_id) ?? null)
          : null;
      next = {
        type: 'child',
        parent: activeProjectSession,
        parentTitle: parentSub ? subsessionTitle(parentSub) : sessionDisplayTitle(activeProjectSession),
      };
    } else {
      next = subAgentRelation(activeProjectSession, activeParentSession, subAgentCandidates);
    }
    if (sameSubAgentRelation(prevSubAgentRelationRef.current, next)) {
      return prevSubAgentRelationRef.current;
    }
    prevSubAgentRelationRef.current = next;
    return next;
  }, [
    showsSubsession,
    activeProjectSession,
    activeSubsession,
    activeRootRuntimeId,
    activeParentSession,
    subAgentCandidates,
  ]);
  const prevSubAgentsRef = useRef<ProjectSession[]>(EMPTY_SUB_AGENTS);
  const activeSubAgents = useMemo(() => {
    const next = activeProjectSession
      ? subAgentsOf(activeProjectSession.session_id, subAgentCandidates)
      : EMPTY_SUB_AGENTS;
    if (sameSubAgentList(prevSubAgentsRef.current, next)) {
      return prevSubAgentsRef.current;
    }
    prevSubAgentsRef.current = next;
    return next;
  }, [activeProjectSession, subAgentCandidates]);
  // Their list (`SubAgentListSheet`): the session menus' Subagents
  // (KRTX-5564), and the count chip of a thread with no `···` (a Bot chat).
  const subAgentListSheetRef = useRef<SheetRef>(null);
  const openSubAgents = useCallback(() => subAgentListSheetRef.current?.open(), []);



  const handleBack = goHome;

  // Back from a tool page. A page and a thread share the view route, and
  // opening a page clears the store's active thread, so the thread is
  // remembered (`returnThreadRef`) and reopened here. The sandbox did not
  // change, so the thread renders at once, with no reconnect. A page opened
  // from project home goes home.
  const returnToThread = useCallback((): boolean => {
    const tabs = useTabStore.getState();
    const returnThreadId = returnThreadRef.current;
    if (pageBackMove({ activePageId: tabs.activePageId, returnThreadId }) !== 'return-to-thread') {
      return false;
    }
    returnThreadRef.current = null;
    tabs.navigateToSession(returnThreadId);
    return true;
  }, []);
  const handlePageBack = useCallback(() => {
    if (!returnToThread()) goHome();
  }, [returnToThread, goHome]);


  const { isDashboardSending, handleDashboardSend, handleCreateAgent } = useProjectHomeSend(projectId, {
    refreshSessionLists, firstPromptRef, navigateToSession, setConnectError,
    erroredSessionRef, freshSessionIdRef, setConnectingProjectSessionId, showUpgradeForError,
  });
  // `handleCreateAgent` changes with the create mutation and toast objects. The
  // thread gets a stable wrapper that calls the latest one, so a memoized
  // SessionPage skips parent re-renders.
  const createAgentRef = useRef(handleCreateAgent);
  createAgentRef.current = handleCreateAgent;
  const createAgent = useCallback(() => createAgentRef.current(), []);
  // The thread's "···" and title tap act on the open thread's project session.
  // Stable: they read the latest row through a ref.
  const activeProjectSessionRef = useRef(activeProjectSession);
  activeProjectSessionRef.current = activeProjectSession;
  const openActiveSessionActions = useCallback(() => {
    const session = activeProjectSessionRef.current;
    if (session) openSessionActions(session);
  }, [openSessionActions]);
  // With native menus (iOS), the title tap renames through the same native
  // prompt as the header menu's Rename; elsewhere it opens the sheet's form.
  // `sessionActionsRef` is set below, once `useSessionActions` has run.
  const sessionActionsRef = useRef<ReturnType<typeof useSessionActions> | null>(null);
  const renameActiveSession = useCallback(() => {
    const session = activeProjectSessionRef.current;
    if (!session) return;
    if (NATIVE_MENU_AVAILABLE && sessionActionsRef.current) sessionActionsRef.current.run(session, 'rename');
    else openSessionActions(session, 'rename');
  }, [openSessionActions]);
  // People → Add people. With native menus (iOS) there is no options list
  // to go back to: Share opens as the sheet's root (`{ page }`). Elsewhere
  // Back returns to the session options.
  const shareActiveSession = useCallback(() => {
    const session = activeProjectSessionRef.current;
    if (!session) return;
    if (NATIVE_MENU_AVAILABLE) actionsSheetRef.current?.present(session, { page: 'share' });
    else openSessionActions(session, 'share');
  }, [openSessionActions]);
  // Left drawer open state (ProjectLeftDrawer).
  const [drawerOpen, setDrawerOpen] = useState(false);
  // One subtle haptic per closed → open change, from a menu button or a
  // committed swipe. Not in `openDrawer`: the Drawer calls `onOpen` again
  // after the `open` prop changes and on a rerender, with no state change.
  useOpenHaptic(drawerOpen);
  useEffect(() => {
    if (drawerOpen) cancelComposerFocus();
  }, [drawerOpen]);
  // Stable handlers, so a memoized SessionPage skips parent re-renders.
  // The drawer swap a tap recorded (below) and the view the store shows.
  const drawerSwapRef = useRef<string | null>(null);
  const viewKeyRef = useRef<string | null>(null);
  // A drawer swap recorded by an earlier tap never outlives the next open.
  // Dismiss the keyboard so hamburger opens match swipe-open behavior cleanly.
  // The slide starts here, on the UI thread, not from the layout effect of the
  // render that `setDrawerOpen` causes: on a slow phone that render held the
  // drawer still for hundreds of milliseconds after the tap.
  const drawerToggleRef = useRef<((open: boolean) => void) | null>(null);
  const drawerTargetRef = useRef(false);
  const openDrawer = useCallback(() => {
    if (!drawerTargetRef.current) drawerToggleRef.current?.(true);
    drawerTargetRef.current = true;
    Keyboard.dismiss();
    drawerSwapRef.current = null;
    setDrawerOpen(true);
  }, []);
  const closeDrawer = useCallback(() => {
    if (drawerTargetRef.current) drawerToggleRef.current?.(false);
    drawerTargetRef.current = false;
    setDrawerOpen(false);
  }, []);
  // What the drawer reports (a swipe, the overlay, a toggle above): it already
  // moves, so these never start a slide.
  const handleDrawerOpened = useCallback(() => {
    drawerTargetRef.current = true;
    Keyboard.dismiss();
    drawerSwapRef.current = null;
    setDrawerOpen(true);
  }, []);
  const handleDrawerClosed = useCallback(() => {
    drawerTargetRef.current = false;
    setDrawerOpen(false);
  }, []);
  // The peek-card drawer's geometry (lib/ui/drawer-layout): the sidebar width
  // and the swipe area follow the window (rotation, iPad split view) and the
  // route on top.
  const { width: windowWidth } = useWindowDimensions();
  const drawerWidth = ANDROID_DRAWER ? androidDrawerWidth(windowWidth) : projectDrawerWidth(windowWidth);
  const { backdrop: drawerBackdrop, surface: drawerSurface } = useDrawerColors();
  const [topRouteName, setTopRouteName] = useState<string>(PROJECT_HOME_ROUTE);
  const drawerStyle = useMemo(
    () => ({
      width: drawerWidth,
      backgroundColor: drawerSurface,
      shadowColor: 'transparent',
      shadowOpacity: 0,
      shadowRadius: 0,
      shadowOffset: { width: 0, height: 0 },
      elevation: 0,
    }),
    [drawerWidth, drawerSurface]
  );
  // Closed, the pan starts only on a rightward move: a leftward swipe on the
  // page (a code block scrolled forward, a row's swipe action) never opens
  // the drawer. Open, the library's default (5pt either way) closes it.
  // Stable: it reads the open state through a ref. The library rebuilds its
  // pan when its `open` prop changes (`open` and `hitSlop` are dependencies
  // of its gesture memo), and that rebuild runs in the same render as this
  // assignment, so it always reads the current state.
  const drawerOpenRef = useRef(drawerOpen);
  drawerOpenRef.current = drawerOpen;
  const configureDrawerPan = useCallback(
    (pan: DrawerPan) =>
      drawerOpenRef.current
        ? pan
        : ((pan as unknown as LegacyPanGesture)
            .activeOffsetX([-Number.MAX_SAFE_INTEGER, DRAWER_OPEN_ACTIVATION])
            .failOffsetX(DRAWER_OPEN_FAIL_LEFT) as unknown as DrawerPan),
    []
  );

  const { topRouteRef, topNavigationRef, edgeGesture, setEdgeGesture, replaceProject, returnHome, navigateProjectRoute, preloadRoute, openSubPage } = useProjectStack(
    projectId, goHome, returnToThread, drawerOpen, closeDrawer,
  );
  // Android: Settings is built ahead of its tap, and again after each visit.
  // Never while the drawer is open: a tap comes next.
  useEffect(() => {
    if (!ANDROID_DRAWER || drawerOpen) return undefined;
    return preloadWhenIdle([() => preloadRoute(PROJECT_ACCOUNT_ROUTE)], SETTINGS_PRELOAD_DELAY_MS);
  }, [drawerOpen, topRouteName, preloadRoute]);
  // A drawer move swaps its screen in place: no push slide under the closing
  // drawer (`DRAWER_SWAP_PARAM`). A drawer route carries the param itself. A
  // store change (Review, Apps, a session row) records the view it opens
  // (`projectViewKey`) right before it; the home or covering route that then
  // pushes the view swaps only when the store shows exactly that view
  // (`takeDrawerSwap`, `drawerSwapApplies`). Read once, and dropped when the
  // drawer opens again: a store change that moved no route (a thread already
  // open swaps its content) never reaches a later composer or Sessions push.
  const takeDrawerSwap = useCallback(() => {
    const swap = drawerSwapApplies(drawerSwapRef.current, viewKeyRef.current);
    drawerSwapRef.current = null;
    return swap;
  }, []);
  const navigateDrawerRoute = useCallback(
    (route: ProjectDrawerRoute, routeParams?: Record<string, string>) =>
      navigateProjectRoute(route, { ...routeParams, ...DRAWER_SWAP_PARAMS }),
    [navigateProjectRoute]
  );
  const openDrawerPage = useCallback(
    (pageId: DrawerPageId) => {
      if (pageId === 'page:apps') {
        navigateDrawerRoute(PROJECT_ARTIFACTS_ROUTE);
        return;
      }
      drawerSwapRef.current = drawerPageViewKey(pageId);
      useTabStore.getState().navigateToPage(pageId);
    },
    [navigateDrawerRoute]
  );

  // Apps moved into Library (`artifacts`): redirect any `page:apps` state there.
  useLayoutEffect(() => {
    if (!scopeReady || activePageId !== 'page:apps') return;
    goHome();
    navigateDrawerRoute(PROJECT_ARTIFACTS_ROUTE);
  }, [scopeReady, activePageId, goHome, navigateDrawerRoute]);

  // The switcher's "Workspace settings": the settings page, pushed as a
  // sub-page (back returns to where the user was).
  const openWorkspaceSettings = useCallback(() => openSubPage('page:settings'), [openSubPage]);

  // ── Presentation glue ──

  // The project session on screen (a thread, or a connecting session), by its
  // project session id. The drawer highlights its row.
  const shownSessionId = shownProjectSessionId({
    activePageId,
    threadSessionId: activeSessionId ? (activeProjectSession?.session_id ?? null) : null,
    connectingSessionId: connectingProjectSessionId,
  });
  const shownSessionIdRef = useRef(shownSessionId);
  shownSessionIdRef.current = shownSessionId;
  // The runtime session id the thread on screen shows (null under a tool page or
  // while connecting): which drawer sub-session row is highlighted.
  const shownRuntimeId = shownSessionId && !activePageId ? activeSessionId : null;
  const shownRuntimeIdRef = useRef(shownRuntimeId);
  shownRuntimeIdRef.current = shownRuntimeId;
  // The Bot whose chat is on screen (its root thread, not a sub-agent of it).
  // A thread whose row is not loaded (a Bot chat is never in the session
  // lists) falls back to the project session id it was opened with.
  const botLookupId =
    shownSessionId ?? (activeSessionId && !activePageId ? (openedProjectSessionIdsRef.current[activeSessionId] ?? null) : null);
  // The Agent whose chat page is open (`page:agent:<botId>`).
  const requestedAgentBotId = agentChatBotId(activePageId);
  const agentPageBotId = botsOn ? requestedAgentBotId : null;
  const agentFlagPending = Boolean(requestedAgentBotId) && botsFlagLoading;
  const unresolvedActivePage =
    scopeReady &&
    Boolean(activePageId) &&
    activePageId !== 'page:apps' &&
    !(activePageId === 'page:review' && PAGE_TABS[activePageId]) &&
    !(activePageId === 'page:browser' && PAGE_TABS[activePageId]) &&
    !(activePageId === 'page:goals' && PAGE_TABS[activePageId]) &&
    !(requestedAgentBotId && (botsOn || agentFlagPending));
  useEffect(() => {
    if (unresolvedActivePage) goHome();
  }, [unresolvedActivePage, goHome]);
  const agentPageBot = useMemo(
    () => (agentPageBotId ? (botList?.find((bot) => bot.bot_id === agentPageBotId) ?? null) : null),
    [agentPageBotId, botList]
  );
  const shownBotId = botsOn ? (agentPageBotId ?? botIdForSession(botList, botLookupId, botChatSessions)) : null;
  const shownBot = useMemo(
    () => (shownBotId ? (botList?.find((bot) => bot.bot_id === shownBotId) ?? null) : null),
    [shownBotId, botList]
  );

  // Push (components/notifications/PushNotificationsBridge): the session on
  // screen suppresses its own notification banner while this project is on top.
  useEffect(() => {
    usePushStore.getState().setViewingSessionId(isFocused ? shownSessionId : null);
  }, [isFocused, shownSessionId]);
  useEffect(() => () => usePushStore.getState().setViewingSessionId(null), []);

  // The session on screen has its notifications read (KRTX-1742). A web tab
  // does it through its presence lease; the app holds none. Once when a
  // session comes on screen (a drawer row, the Sessions page, a push tap, a
  // Notifications row), and again when the inbox shows a new unread row of it
  // (a push that arrived while the app was open or in the background, then a
  // refetch). Known to have nothing unread: no request. Keyed by the newest
  // unread row (the inbox lists newest first): a failed read restores the same
  // row, and that row is not sent again, so a failing server sees no loop.
  const shownUnreadRowId = shownSessionId
    ? (inbox.data?.notifications.find((row) => !row.read && row.session_id === shownSessionId)?.id ?? null)
    : null;
  const readSessionRef = useRef<string | null>(null);
  const readSentRef = useRef<string | null>(null);
  useEffect(() => {
    const opened = readSessionRef.current !== shownSessionId;
    readSessionRef.current = shownSessionId;
    if (!shownSessionId || (!opened && !shownUnreadRowId)) return;
    const sent = `${shownSessionId}:${shownUnreadRowId ?? ''}`;
    if (!opened && readSentRef.current === sent) return;
    const { isSuccess, unreadCount, markSessionRead } = inboxRef.current;
    if (isSuccess && unreadCount === 0) return;
    readSentRef.current = sent;
    markSessionRead(shownSessionId).catch(() => {});
  }, [shownSessionId, shownUnreadRowId]);

  // A tapped notification for this project (a push, or a Notifications row):
  // open its session, the same path as the Sessions page. The session already
  // on screen stays as it is. An alert without a session (an automation)
  // opens the project: back to project home.
  const pushOpen = usePushStore((s) => s.pendingOpen);
  useEffect(() => {
    if (!pushOpen || !projectId || !scopeReady || !isFocused) return;
    const open = usePushStore.getState().takeOpen(projectId);
    if (!open) return;
    if (!open.sessionId) {
      returnHome();
      return;
    }
    if (drawerSessionRowMove(open.sessionId, shownSessionIdRef.current) === 'open') {
      handleOpenSessionById(open.sessionId);
    }
  }, [pushOpen, projectId, scopeReady, isFocused, handleOpenSessionById, returnHome]);

  // After iOS ended the app: reopen the thread this project showed within the
  // last 30 minutes, through the same open as a notification. A pending
  // notification open wins.
  useLastViewedThread({
    projectId,
    ready: scopeReady && isFocused,
    isHome: () =>
      isHomeRef.current && (topRouteRef.current === null || topRouteRef.current === PROJECT_HOME_ROUTE),
    shownSessionId,
    openSessionById: handleOpenSessionById,
    openPending: pushOpen !== null,
  });

  // A drawer row (the drawer has already closed itself) that targets one
  // runtime session of `ps`: its root (a session row) or a sub-session (a
  // row under it). Another session opens through the connect path. On the
  // session on screen, another runtime session of it only swaps the thread's
  // active id — the same sandbox, no reconnect (the task tool's View does the
  // same) — and the one already showing does nothing more: reopening it would
  // unmount the thread, show Connecting, and rerun the connect loop. While
  // the session on screen still connects, the target waits for the thread
  // (`queue`). A sub-session row of another session opens that session and
  // then shows the sub-session (`handleOpenProjectSession` focus).
  const openThreadFromDrawer = useCallback(
    (ps: ProjectSession, targetRuntimeId: string | null) => {
      const move = drawerThreadMove({
        rowSessionId: ps.session_id,
        targetRuntimeId,
        shownSessionId: shownSessionIdRef.current,
        activeRuntimeId: shownRuntimeIdRef.current,
      });
      // Only an open moves a route: a focus, queue or close swaps nothing, so
      // it records no drawer swap for a later, non-drawer push to match.
      drawerSwapRef.current = drawerRowSwapKey(move, ps.session_id);
      if (move === 'open') {
        // A sub-session row: open its parent, then show the sub-session.
        const rootId = ps.runtime_session_id;
        const focus = targetRuntimeId && targetRuntimeId !== rootId ? targetRuntimeId : undefined;
        handleOpenProjectSession(ps, focus);
        return;
      }
      haptics.tap();
      if (move === 'focus' && targetRuntimeId) navigateToSession(targetRuntimeId);
      // Still connecting: the thread opens on the target when it connects.
      if (move === 'queue' && targetRuntimeId) {
        pendingThreadFocusRef.current = { sessionId: ps.session_id, runtimeId: targetRuntimeId };
      }
    },
    [handleOpenProjectSession, navigateToSession]
  );
  const openSessionFromDrawer = useCallback(
    (ps: ProjectSession) => {
      openThreadFromDrawer(ps, ps.runtime_session_id ?? null);
    },
    [openThreadFromDrawer]
  );
  const openSubsessionFromDrawer = useCallback(
    (ps: ProjectSession, childId: string) => {
      openThreadFromDrawer(ps, childId);
    },
    [openThreadFromDrawer]
  );

  // New session (the drawer's button, the Sessions page's pinned one): project
  // home with the keyboard up, so the next thing is typing the prompt.
  const startNewSession = useCallback(() => {
    if (projectId) markComposerFocus(projectId);
    returnHome();
  }, [projectId, returnHome]);

  // An Agent row: the drawer has closed; its chat page swaps in with no slide.
  const openBotFromDrawer = useCallback((bot: Bot) => {
    const pageId = agentChatPageId(bot.bot_id);
    drawerSwapRef.current = drawerPageViewKey(pageId);
    useTabStore.getState().navigateToPage(pageId);
  }, []);
  // A Needs you row that its Agent's chat answers (`ProjectRouteValue.openBotChat`): the same page, with the push slide.
  const openBotChat = useCallback((bot: Bot) => {
    useTabStore.getState().navigateToPage(agentChatPageId(bot.bot_id));
  }, []);
  // A session of an Agent chat (`AgentChatPage`'s `onOpenSession`: an older
  // server's chat, an earlier conversation, a thread's View work): it replaces
  // the chat page in place, as any session the drawer opens, under the Agent's header.
  const handleBotChatOpen = useCallback(
    (bot: Bot, sessionId: string) => {
      setBotChatSessions((prev) => (prev[sessionId] === bot.bot_id ? prev : { ...prev, [sessionId]: bot.bot_id }));
      if (botChatOpenMove(sessionId, shownSessionIdRef.current) === 'none') return;
      drawerSwapRef.current = drawerRowSwapKey('open', sessionId);
      handleOpenSessionById(sessionId);
    },
    [handleOpenSessionById]
  );
  // A Bot's ask in another session: open that session.
  const openSessionIdFromDrawer = useCallback(
    (sessionId: string) => {
      if (sessionId === shownSessionIdRef.current) return;
      haptics.tap();
      drawerSwapRef.current = drawerRowSwapKey('open', sessionId);
      handleOpenSessionById(sessionId);
    },
    [handleOpenSessionById]
  );

  // The left drawer. It mounts through renderDrawerContent, so it stays mounted while visually closed.
  // The drawer's gear button is gone (COR-123/COR-160 Task 4): the project
  // Settings page is reached from Settings (drawer avatar) → project row.
  const activeNavKey = useMemo<'files' | 'library' | 'review' | 'sessions' | null>(() => {
    if (topRouteName === PROJECT_FILES_ROUTE) return 'files';
    if (topRouteName === PROJECT_ARTIFACTS_ROUTE) return 'library';
    if (topRouteName === PROJECT_SESSIONS_ROUTE) return 'sessions';
    if (topRouteName === PROJECT_VIEW_ROUTE) {
      if (activePageId === 'page:review') return 'review';
    }
    return null;
  }, [topRouteName, activePageId]);

  const renderDrawer = useCallback(
    () => (
      <DrawerSidebarDim>
        <ProjectLeftDrawer
          projectId={projectId}
          activeProjectSessionId={shownSessionId}
          activeRuntimeSessionId={shownRuntimeId}
          activeParentSessionId={activeParentSessionId}
          reviewNeedsYouCount={reviewNeedsYouCount}
          needsYouBySession={needsYouSessions}
          activeBotId={shownBotId}
          activeNavKey={activeNavKey}
          onOpenBot={openBotFromDrawer}
          onOpenSessionById={openSessionIdFromDrawer}
          // New session opens project home: its composer starts the session.
          onNewSession={startNewSession}
          onOpenProjectSession={openSessionFromDrawer}
          onOpenSubsession={openSubsessionFromDrawer}
          onNavigateRoute={navigateDrawerRoute}
          onOpenPage={openDrawerPage}
          onSessionActions={openSessionActions}
          onOpenSwitcher={openSwitcher}
          onClose={closeDrawer}
        />
      </DrawerSidebarDim>
    ),
    [
      projectId,
      shownSessionId,
      shownRuntimeId,
      activeParentSessionId,
      reviewNeedsYouCount,
      needsYouSessions,
      shownBotId,
      activeNavKey,
      openBotFromDrawer,
      openSessionIdFromDrawer,
      startNewSession,
      openSessionFromDrawer,
      openSubsessionFromDrawer,
      navigateDrawerRoute,
      openDrawerPage,
      openSessionActions,
      openSwitcher,
      closeDrawer,
    ]
  );

  // ── Route content ──

  const isHome =
    !scopeReady ||
    (!activePageId && !activeSessionId && !connectingProjectSessionId);
  isHomeRef.current = isHome;
  const viewKey = projectViewKey({
    isHome,
    activePageId,
    activeSessionId,
    connectingSessionId: connectingProjectSessionId,
  });
  viewKeyRef.current = viewKey;

  // The thread renders only once the context holds its sandbox. Until then it
  // shows the connecting view, so SessionPage never starts its sync and
  // queries against the previous or the default sandbox. The gate holds only
  // until the switch first commits: after that the record drops, so a later
  // override (Settings → Instances from the thread) keeps the thread mounted.
  const renderedOpenedThread = openedThreadRef.current;
  const threadReady = threadSandboxReady({
    activeSessionId,
    sandboxUrl,
    openedThread: renderedOpenedThread,
  });
  const keptOpenedThread = pendingOpenedThread({
    activeSessionId,
    sandboxUrl,
    openedThread: renderedOpenedThread,
  });
  useEffect(() => {
    // A connect that recorded a newer thread after this render keeps its record.
    if (openedThreadRef.current === renderedOpenedThread) {
      openedThreadRef.current = keptOpenedThread;
    }
  }, [renderedOpenedThread, keptOpenedThread]);

  // The drawer state reaches the view only where it shows: the connecting
  // view's loader (`DrawerAwareSessionConnecting`, through its context). The
  // view's element does not depend on it, so a drawer toggle keeps the
  // element and the project route value, and SessionPage does not re-render.

  // Tool pages keep PageHeader: its hamburger opens the drawer. The "···"
  // that opened the project sheet is gone (COR-123/COR-160 Task 3): the
  // project sheet (`CustomizeSheet`) is deleted and PageHeader has no "···".
  const pageChrome = useMemo(() => ({ onOpenDrawer: openDrawer }), [openDrawer]);

  // While the computer wakes, the connecting view shows the session's saved
  // copy (hooks/useSavedCopy.ts): the one this device kept, then the server's,
  // painted into the SDK's session store under the session's runtime root.
  // `SessionPage` then opens on the same messages and its first runtime read
  // settles them. Only while the connecting view is on screen. A sub-agent's
  // thread reads its own saved window (`child`).
  const showingConnecting = !activePageId && ((!!activeSessionId && !threadReady) || !!connectingProjectSessionId);
  const savedCopyTarget = !showingConnecting
    ? null
    : connectingProjectSessionId
      ? {
          sessionId: connectingProjectSessionId,
          rootId: connectingRow?.runtime_session_id ?? null,
          child: false,
        }
      : activeProjectSession && activeSessionId
        ? { sessionId: activeProjectSession.session_id, rootId: activeSessionId, child: showsSubsession }
        : null;
  const savedCopySessionId = savedCopyTarget?.sessionId ?? null;
  const savedCopyRootId = savedCopyTarget?.rootId ?? null;
  const savedCopyChild = savedCopyTarget?.child ?? false;
  // `empty`: the saved copy proved the root empty (`SavedSessionCopy.empty`), so
  // the view opens on its composer instead of a loader.
  const savedCopyHookTarget = useMemo(
    () =>
      projectId && savedCopySessionId && savedCopyRootId
        ? { projectId, sessionId: savedCopySessionId, rootId: savedCopyRootId, child: savedCopyChild }
        : null,
    [projectId, savedCopySessionId, savedCopyRootId, savedCopyChild]
  );
  const savedCopy = useSavedCopy(savedCopyHookTarget);
  const savedCopyThread = savedCopy.thread;
  const connectingEmpty = !!savedCopyRootId && savedCopy.empty && !connectingFirstPrompt;
  // The thread's and the connecting view's props, read before the memo below:
  // `openedProjectSessionIdsRef` is a ref, so the memo must depend on its value.
  const openedProjectSessionId = activeSessionId ? openedProjectSessionIdsRef.current[activeSessionId] : undefined;
  const threadProjectSessionId = activeProjectSession?.session_id ?? openedProjectSessionId;
  const connectingViewProjectSessionId =
    activeProjectSession?.session_id ?? connectingProjectSessionId ?? openedProjectSessionId ?? undefined;
  const canOpenSessionActions = !!activeProjectSession;
  const canRenameSession = !!activeProjectSession && !showsSubsession;
  // Add people: web's rule, only a viewer the server lets change access.
  const canShareSession = canRenameSession && activeProjectSession.can_manage_sharing !== false;
  // A Bot chat's header names the Bot and wears its mark, not the session title.
  const threadBot = showsSubsession ? null : shownBot;
  const threadTitle = showsSubsession
    ? (activeSubsession ? subsessionTitle(activeSubsession) : undefined)
    : threadBot
      ? threadBot.name
      : activeProjectSession
        ? sessionDisplayTitle(activeProjectSession)
        : undefined;
  const threadBotId = threadBot?.bot_id ?? null;
  const threadBotBuiltin = threadBot?.builtin;
  const threadTitleLeading = useMemo(
    () => (threadBotId ? <BotThreadMark bot={{ bot_id: threadBotId, builtin: threadBotBuiltin }} /> : undefined),
    [threadBotId, threadBotBuiltin]
  );
  const shownConnectingTitle = shownBot ? shownBot.name : connectingTitle;
  // The open Bot chat marks itself read while it shows.
  useMarkBotReadWhileVisible(
    projectId,
    threadBot,
    !!threadBot && !!activeSessionId && threadReady && !activePageId && isFocused
  );
  // The row's agent binds the root thread only; a sub-session runs its own.
  // `'default'` is the server's spelling of "no agent bound" (web's session page).
  const boundAgentName =
    !showsSubsession && activeProjectSession?.agent_name !== 'default'
      ? activeProjectSession?.agent_name
      : null;

  // Opening a parent from inside a thread: for an in-process runtime
  // sub-session of the active project session, switch runtime session in place
  // without tearing down or reconnecting the sandbox.
  const handleOpenSessionFromThread = useCallback(
    (ps: ProjectSession) => {
      if (ps.session_id === shownSessionIdRef.current) {
        const parentRuntimeId = activeSubsessionParentRuntimeIdRef.current ?? ps.runtime_session_id;
        if (parentRuntimeId && parentRuntimeId !== shownRuntimeIdRef.current) {
          haptics.tap();
          navigateToSession(parentRuntimeId);
          return;
        }
      }
      handleOpenProjectSession(ps);
    },
    [handleOpenProjectSession, navigateToSession]
  );

  // The open page, thread, or connecting session: the view route's content.
  // Memoized on its real inputs: a stable element lets React skip the view
  // route when only the drawer, a poll, or a sheet changed.
  const viewContent = useMemo(() => isHome ? null : (
        <Pages.ToolNavigationProvider onOpenProjectSessionById={handleOpenSessionById}>
        <View className="flex-1 bg-background">
          {activePageId ? (
          /* Tool page — the SAME page component the legacy screen renders. Its
             PageHeader hamburger opens the drawer. A page that takes `onBack`
             gets handlePageBack: back to the thread it was opened over, else
             project home. Entry points: Review (drawer), Browser (a preview
             card or tool link). */
          activePageId === 'page:review' && PAGE_TABS[activePageId] ? (
            <PageBody key={activePageId} frame={<PageFrame large title={PAGE_TABS[activePageId].label} onOpenDrawer={openDrawer} />}>
              {() => (
                <Pages.ReviewPage
                  page={PAGE_TABS['page:review']}
                  projectId={projectId}
                  {...pageChrome}
                  onOpenSession={handleOpenSessionById}
                />
              )}
            </PageBody>
          ) : activePageId === 'page:browser' && PAGE_TABS[activePageId] ? (
            <Pages.BrowserPage page={PAGE_TABS[activePageId]} onBack={handlePageBack} {...pageChrome} />
          ) : activePageId === 'page:goals' && PAGE_TABS[activePageId] ? (
            <PageBody key={activePageId} frame={<PageFrame large title="Goals" onOpenDrawer={openDrawer} />}>
              {() => <Pages.GoalsPage projectId={projectId} onOpenMenu={openDrawer} />}
            </PageBody>
          ) : agentPageBotId ? (
            <Pages.AgentChatPage
              key={agentPageBotId}
              projectId={projectId}
              bot={agentPageBot}
              botMissing={botsLoaded && !agentPageBot}
              onOpenDrawer={openDrawer}
              onOpenSession={handleBotChatOpen}
            />
          ) : agentFlagPending ? (
            <View className="flex-1 bg-background">
              <FloatingMenuButton onPress={openDrawer} fade />
              <View className="flex-1 items-center justify-center">
                <KortixLoader />
              </View>
            </View>
          ) : null
        ) : activeSessionId && threadReady ? (
          /* Thread — the existing SessionPage, reused verbatim. Its own header
             back returns to project home. The "···" opens the session actions
             sheet for the open thread's project session (COR-140 Task 5);
             hidden until that row has loaded, same as elsewhere a row keyed
             off `activeProjectSession` waits for it. */
          <Pages.SessionPage
            sessionId={activeSessionId}
            projectId={projectId}
            projectSessionId={threadProjectSessionId}
            onBack={handleBack}
            onOpenDrawer={openDrawer}
            // A Bot chat has no session actions (pin, archive, delete): web's Bot header has none.
            onOpenRightDrawer={canOpenSessionActions && !threadBot ? openActiveSessionActions : undefined}
            onRenamePress={canRenameSession && !threadBot ? renameActiveSession : undefined}
            // A Bot chat is one person and the Bot: no Share (web's Bot header).
            onAddPeople={canShareSession && !threadBot ? shareActiveSession : undefined}
            sessionTitle={threadTitle}
            sessionTitleLeading={threadTitleLeading}
            subAgentRelation={activeSubAgentRelation}
            onOpenSubAgents={openSubAgents}
            onOpenProjectSession={handleOpenSessionFromThread}
            onCreateAgent={createAgent}
            boundAgentName={boundAgentName}
            projectSession={showsSubsession ? null : activeProjectSession}
          />
        ) : activeSessionId || connectingProjectSessionId ? (
          /* Connecting — a project session is provisioning (or errored), or
             an opened thread waits for its sandbox to switch in. Same chrome
             as the thread: no top bar, just the floating menu button that
             opens the project drawer. */
          <View style={{ flex: 1 }} className="bg-background">
            <FloatingMenuButton
              onPress={openDrawer}
              // The thread's header gradient (`SessionPage` passes `fade` too).
              fade
              title={<SessionThreadTitle title={shownConnectingTitle} leading={shownBot ? threadTitleLeading : undefined} />}
            />
            <DrawerAwareSessionConnecting
              firstMessage={connectingFirstPrompt?.text}
              firstFiles={connectingFirstPrompt?.files}
              error={connectError}
              imageStep={connectImage}
              onCancel={handleCancelConnect}
              onRetry={handleRetryConnect}
              onRestart={handleRestartSession}
              restarting={restartingSession}
              thread={savedCopyThread}
              sessionId={savedCopyRootId ?? undefined}
              empty={connectingEmpty}
              projectId={projectId}
              projectSessionId={connectingViewProjectSessionId}
            />
          </View>
        ) : null}
        </View>
        </Pages.ToolNavigationProvider>
  ), [
    isHome,
    activePageId,
    projectId,
    pageChrome,
    handleOpenSessionById,
    handlePageBack,
    activeSessionId,
    threadReady,
    threadProjectSessionId,
    handleBack,
    openDrawer,
    canOpenSessionActions,
    openActiveSessionActions,
    canRenameSession,
    renameActiveSession,
    canShareSession,
    shareActiveSession,
    threadTitle,
    threadTitleLeading,
    threadBot,
    activeSubAgentRelation,
    openSubAgents,
    handleOpenSessionFromThread,
    createAgent,
    boundAgentName,
    showsSubsession,
    activeProjectSession,
    connectingProjectSessionId,
    shownConnectingTitle,
    shownBot,
    connectingFirstPrompt,
    connectError,
    connectImage,
    handleCancelConnect,
    handleRetryConnect,
    handleRestartSession,
    restartingSession,
    savedCopyThread,
    savedCopyRootId,
    connectingEmpty,
    connectingViewProjectSessionId,
    agentPageBotId,
    agentPageBot,
    agentFlagPending,
    botsLoaded,
    handleBotChatOpen,
  ]);

  // A sub-page's content (the `page` route): Go back in place of the
  // hamburger, and no drawer. Project Settings opens its Customize rows as
  // further sub-pages.
  const renderSubPage = useCallback(
    (pageId: SubPageId, onBack: () => void, onOpenPage: (pageId: SubPageId) => void = openSubPage) => {
      const page = PAGE_TABS[pageId];
      if (!page) return null;
      const content = () => {
        switch (pageId) {
          case 'page:settings':
            return (
              <Pages.SettingsNavPage page={page} projectId={projectId} onBack={onBack} onOpenPage={onOpenPage} />
            );
          case 'page:goals':
            return <Pages.GoalsPage projectId={projectId} onOpenMenu={openDrawer} onBack={onBack} />;
          case 'page:schedules':
            return <Pages.SchedulesPage page={page} projectId={projectId} onBack={onBack} />;
          case 'page:secrets-nav':
            return <Pages.SecretsNavPage page={page} projectId={projectId} onBack={onBack} />;
          case 'page:members':
            return <Pages.MembersNavPage page={page} projectId={projectId} onBack={onBack} />;
          case 'page:files-nav':
            return <Pages.FilesNavPage page={page} projectId={projectId} onBack={onBack} />;
          case 'page:versions':
            return <Pages.VersionsPage page={page} projectId={projectId} onBack={onBack} />;
        }
      };
      // Goals and Files have the large title; the others the centred one.
      const large = pageId === 'page:goals' || pageId === 'page:files-nav';
      const title = pageId === 'page:settings' ? (projectName ?? page.label) : page.label;
      return (
        <PageBody key={pageId} frame={<PageFrame large={large} title={title} onBack={onBack} />}>
          {content}
        </PageBody>
      );
    },
    [projectId, projectName, openSubPage, openDrawer]
  );

  // The session ··· sheet's Files row (KRTX-1636): the project's Files as a
  // sub-page over the thread, so back returns to that thread.
  const openFilesOverThread = useCallback(() => openSubPage('page:files-nav'), [openSubPage]);

  // The iOS session menus (the thread's `···` pull-down, a row's long-press
  // context menu) run the sheet's actions from this one instance, and open
  // the sheet only on a page (Share, View changes). The header reads the open
  // thread's row from the provider, so SessionPage passes nothing new.
  const openSessionSheetPage = useCallback(
    (session: ProjectSession, page: SessionActionsPage) => actionsSheetRef.current?.present(session, { page }),
    []
  );
  // A drawer row's context menu: the drawer closes first, and Files pushes on
  // the next frame, over the thread (ProjectLeftDrawer's `closeThen`).
  const closeDrawerThen = useCallback(
    (next: () => void) => {
      if (!drawerOpenRef.current) {
        next();
        return;
      }
      closeDrawer();
      requestAnimationFrame(next);
    },
    [closeDrawer]
  );
  const openFilesFromMenu = useCallback(() => closeDrawerThen(openFilesOverThread), [closeDrawerThen, openFilesOverThread]);
  const openSubAgentsFromMenu = useCallback(() => closeDrawerThen(openSubAgents), [closeDrawerThen, openSubAgents]);
  // Mutations and handlers only: the open thread's runtime state is read by
  // `SessionActionsLiveBridge` (rendered below), so this screen does not
  // re-render on a busy flip, a compaction or a diff refetch.
  const sessionActions = useSessionActions(projectId, {
    openSheet: openSessionSheetPage,
    onOpenFiles: openFilesFromMenu,
    onOpenSubAgents: openSubAgentsFromMenu,
  });
  sessionActionsRef.current = sessionActions;
  // Stable: the live state goes through its store, so a busy flip re-renders
  // the header and the open thread's row, not every row.
  const sessionActionsValue = useSessionActionsProviderValue(sessionActions);

  // Project home — Kortix symbol, composer.
  // Memoized: a stable element lets React skip home when only the drawer or
  // a poll changed.
  // `handleDashboardSend` changes with the create mutation and toast objects,
  // so home gets a stable wrapper that calls the latest one.
  const dashboardSendRef = useRef(handleDashboardSend);
  dashboardSendRef.current = handleDashboardSend;
  const submitNewSession = useCallback<typeof handleDashboardSend>(
    (submit) => dashboardSendRef.current(submit),
    []
  );
  // The home bell (KRTX-1742): a push of the Notifications page over home.
  // A second tap finds `inbox` on top and does nothing (`drawerRouteMove`).
  const openNotifications = useCallback(() => navigateProjectRoute(PROJECT_INBOX_ROUTE), [navigateProjectRoute]);
  const homeNotifications = useMemo(
    () => ({ unreadCount: notificationsUnreadCount, onOpen: openNotifications }),
    [notificationsUnreadCount, openNotifications]
  );
  // Needs you (`kortix_bot` only): a push of the Needs you page over home, the bell's move.
  const openNeedsYou = useCallback(() => navigateProjectRoute(PROJECT_NEEDS_YOU_ROUTE), [navigateProjectRoute]);
  const homeOpenNeedsYou = botsOn ? openNeedsYou : undefined;
  const homeContent = useMemo(
    () => (
      <View className="flex-1 bg-background">
        <ProjectHome
          projectId={projectId}
          sending={isDashboardSending}
          onSubmitNewSession={submitNewSession}
          onOpenDrawer={openDrawer}
          notifications={homeNotifications}
          onOpenNeedsYou={homeOpenNeedsYou}
          initialDraft={initialDraft}
          consumeInitialDraft={consumeInitialDraft}
          composerResetKey={composerResetKey}
        />
      </View>
    ),
    [
      projectId,
      isDashboardSending,
      submitNewSession,
      openDrawer,
      homeNotifications,
      homeOpenNeedsYou,
      initialDraft,
      consumeInitialDraft,
      composerResetKey,
    ]
  );

  const isFirstMessage = !!connectingFirstPrompt;
  // Memoized: navigation state & callbacks only — `homeContent` and
  // `viewContent` flow through separate split contexts so inbox unread count
  // updates on `home` do not re-render `view` (and view updates do not
  // re-render `home` or covering routes).
  const projectRoute = useMemo<ProjectRouteValue>(
    () => ({
      isHome,
      isFirstMessage,
      viewKey,
      homeKey: 0,
      goHome,
      newSession: startNewSession,
      onViewCovered: handleViewCovered,
      projectId,
      // Stable: a useCallback whose only dependency is a zustand store action.
      openProjectSession: handleOpenProjectSession,
      openDrawer,
      takeDrawerSwap,
      openSessionActions,
      openSubPage,
      renderSubPage,
      openBotChat,
    }),
    [
      isHome,
      isFirstMessage,
      viewKey,
      goHome,
      startNewSession,
      handleViewCovered,
      projectId,
      handleOpenProjectSession,
      openDrawer,
      takeDrawerSwap,
      openSessionActions,
      openSubPage,
      renderSubPage,
      openBotChat,
    ]
  );

  // The page side of the drawer (the peek card and the project stack).
  // Memoized: a drawer open or close re-renders ProjectScreen for the
  // Drawer's `open` prop, and a stable element lets React skip this whole
  // subtree (the card, the stack navigator, the artifact viewer). A route
  // that needs the open state reads `useProjectDrawerOpen`.
  // The focused route is the top of the stack. Stable: refs and setters.
  const stackScreenListeners = useCallback<StackScreenListeners>(
    ({ route, navigation: routeNavigation }) => ({
      focus: () => {
        topRouteRef.current = route.name;
        topNavigationRef.current = routeNavigation;
        setEdgeGesture(projectEdgeGesture(route.name));
        setTopRouteName(route.name);
        if (ANDROID_DRAWER) nextPageFocused();
      },
      transitionEnd: (event) => {
        if (ANDROID_DRAWER && !(event.data as { closing?: boolean } | undefined)?.closing) nextPageShown();
      },
    }),
    [setEdgeGesture]
  );
  // Memoized separately from content providers so `homeContent` / `viewContent`
  // provider updates never re-reconcile the `<Stack>` element tree.
  const stackMotion = useStackMotion();
  const projectStack = useMemo(
    () => (
      <Stack
        screenOptions={{ ...PROJECT_STACK_SCREEN_OPTIONS, ...stackMotion }}
        // The focused route is the top of the stack.
        screenListeners={stackScreenListeners}>
        <Stack.Screen name={PROJECT_HOME_ROUTE} />
        {/* A route the drawer opened swaps in with no push slide, and
            leaves the same way (`projectRouteAnimation`). */}
        <Stack.Screen name={PROJECT_VIEW_ROUTE} options={coveringRouteOptions} />
        <Stack.Screen name={PROJECT_SESSIONS_ROUTE} options={coveringRouteOptions} />
        <Stack.Screen name={PROJECT_FILES_ROUTE} options={coveringRouteOptions} />
        <Stack.Screen name={PROJECT_ARTIFACTS_ROUTE} options={coveringRouteOptions} />
        {/* Settings: a page sheet over whatever is on top (iOS pageSheet:
         * curved top, the page behind scales down; Android slides it up).
         * It has its own stack inside, so its pages push in the sheet. */}
        <Stack.Screen name={PROJECT_ACCOUNT_ROUTE} options={settingsSheetOptions} />
        <Stack.Screen name={PROJECT_INBOX_ROUTE} options={coveringRouteOptions} />
        <Stack.Screen name={PROJECT_NEEDS_YOU_ROUTE} options={coveringRouteOptions} />
        <Stack.Screen name={PROJECT_PAGE_ROUTE} options={SUB_PAGE_ROUTE_OPTIONS} />
      </Stack>
    ),
    [stackScreenListeners, stackMotion]
  );
  const drawerPage = useMemo(
    () => (
      <DrawerPeekCard>
      {/* The SDK's project scope: its runtime hooks read this project from it. */}
      <KortixProjectProvider projectId={projectId}>
      <ProjectRouteProvider value={projectRoute}>
        <ProjectHomeContentProvider value={homeContent}>
          <ProjectViewContentProvider value={viewContent}>
            {projectStack}
            {ANDROID_DRAWER ? <NextPageCover /> : null}
          </ProjectViewContentProvider>
        </ProjectHomeContentProvider>
      </ProjectRouteProvider>
      {/* One artifact viewer for the project: the Artifacts page's rows and a
          thread's artifact links open it over the screen they are on. */}
      <ArtifactViewerSheet projectId={projectId} onNewChat={startNewSession} />
      </KortixProjectProvider>
      </DrawerPeekCard>
    ),
    [projectId, projectRoute, homeContent, viewContent, projectStack, startNewSession]
  );

  // ── Render ──

  return (
    <SessionActionsProvider value={sessionActionsValue}>
      <SessionActionsLiveBridge
        store={sessionActionsValue.store}
        projectId={projectId}
        // The header menu needs View changes' count before it opens.
        readChanges={NATIVE_MENU_AVAILABLE}
        activeSession={activeProjectSession ?? null}
        subAgents={activeSubAgents.length}
      />
      <Stack.Screen options={{ headerShown: false }} />
      <ProjectDrawerOpenProvider value={drawerOpen}>
      <Drawer
        open={drawerOpen}
        toggleRef={drawerToggleRef}
        onOpen={handleDrawerOpened}
        onClose={handleDrawerClosed}
        // Peek-card sidebar (Jay, 2026-11-11, 2026-11-15): the sidebar, 82% of
        // the window (max 360pt), lies still on the chrome surface BEHIND the
        // page ("back"); the page slides over it by that width as a curved card
        // (DrawerPeekCard), and the sidebar darkens while the card covers it
        // (DrawerSidebarDim). "slide" moved both together, one flat sheet. The
        // overlay is transparent: a tap on the peek strip closes.
        // Android (Jay, 2026-12-29): a translucent overlay as wide as the phone
        // slides over the page, which stays still ("front").
        drawerType={ANDROID_DRAWER ? 'front' : 'back'}
        drawerStyle={drawerStyle}
        style={{ backgroundColor: drawerBackdrop }}
        overlayStyle={{ backgroundColor: 'transparent' }}
        overlayAccessibilityLabel="Close menu"
        // A rightward swipe opens the drawer on every project route except a
        // sub-page, where the left edge is the iOS swipe-back: one edge
        // gesture, one meaning per screen. Off while a root screen (Billing, a
        // settings page) covers the project. It starts anywhere on the page,
        // except on a thread (`view`): its left third only, so content that
        // scrolls sideways keeps the rest (`drawerSwipeEdgeWidth`).
        swipeEnabled={isFocused && edgeGesture === 'drawer'}
        swipeEdgeWidth={drawerSwipeEdgeWidth(topRouteName, windowWidth)}
        swipeMinDistance={30}
        configureGestureHandler={configureDrawerPan}
        // On iOS, taps and swipe releases share critically-damped springs
        // (420/41 open ~260ms settle, 480/44 close ~220ms settle, zero bounce).
        // On Android, taps run 250ms open / 200ms close timing and swipe
        // releases keep the critically-damped spring with finger velocity
        // (`lib/ui/drawer-springs.ts`). The props come from
        // `patches/react-native-drawer-layout+4.2.10.patch`; without the patch
        // applied (`npx patch-package`), `tsc` fails on them. Module-level
        // constants: the library lists them as `useCallback` dependencies, and
        // a new object would re-toggle the drawer.
        openSpringConfig={DRAWER_OPEN}
        closeSpringConfig={DRAWER_CLOSE}
        renderDrawerContent={renderDrawer}>
        {drawerPage}
      </Drawer>
      </ProjectDrawerOpenProvider>

      {/* One session actions sheet (COR-140 Task 5): the thread's "···", the
          Sessions page's long press, and the drawer's session row long press
          all open it through `openSessionActions` (ProjectRouteValue). */}
      <SessionActionsSheet
        ref={actionsSheetRef}
        projectId={projectId}
        actions={sessionActions}
        onOpenFiles={openFilesOverThread}
        onOpenSubAgents={openSubAgentsFromMenu}
        warmSession={canOpenSessionActions && !threadBot && isFocused ? activeProjectSession : null}
      />
      <SubAgentListSheet ref={subAgentListSheetRef} subAgents={activeSubAgents} onSelect={handleOpenProjectSession} />

      {/* The workspace switcher (COR-124, Workspaces ux.md §3), opened by
          the drawer's switcher row. A picked workspace closes the drawer too. */}
      <ProjectSwitcherSheet
        open={switcherOpen}
        currentProjectId={projectId}
        onClose={closeSwitcher}
        onProjectOpen={closeDrawer}
        openProjectRoute={replaceProject}
        onOpenWorkspaceSettings={openWorkspaceSettings}
      />

    </SessionActionsProvider>
  );
}
