/**
 * ProjectRoutes — the screens of the stack inside `/projects/[id]`.
 *
 * A project is a stack over one home, so back always has a place to land:
 *   /projects/[id]          index    — project home (greeting, composer)
 *   /projects/[id]/view     view     — every other project state: a tool page
 *                                      (Files, Agents, …), a thread, or a
 *                                      session that is still connecting
 *   /projects/[id]/sessions sessions — every session of the project (drawer)
 *   /projects/[id]/files    files    — the project's files (drawer)
 *   /projects/[id]/account  account  — the Settings sheet (drawer avatar): a
 *                                      page sheet with its own stack inside
 *                                      (app/projects/[id]/account/_layout.tsx)
 *   /projects/[id]/inbox    inbox    — the caller's notifications across
 *                                      every project (drawer, KRTX-1742)
 *   /projects/[id]/needs-you needs-you — what waits on the caller in this
 *                                      project (home header, `kortix_bot`)
 *   /projects/[id]/page     page     — a sub-page (`?pageId=`), pushed over
 *                                      the page it was opened from: project
 *                                      Settings from Settings, Schedules or
 *                                      Secrets from project Settings, Files
 *                                      from the thread's ··· sheet
 *
 * The stack is `[index]`, `[index, X]`, or `[index, X, page, …]`, with the
 * Settings sheet (`account`) pushed on top of any of these. The drawer never
 * deepens it otherwise: it pushes `sessions`, `files`, or `inbox` over
 * home, replaces a covering route with them, and drops any sub-pages
 * (lib/session/project-stack, ProjectScreen). A covering route replaces
 * itself with the view when a session opens (useCoveringRoute). Every
 * project page shows the hamburger and the drawer opens from its left edge,
 * except a sub-page: it shows Go back, and its left edge goes back.
 *
 * Back: a sub-page pops one level (Go back, Android back, iOS swipe-back),
 * to the screen it was opened from, whose state is intact (it stayed
 * mounted under the sub-page). Android back from a covering route returns
 * to project home. Back from project home never leaves the project (see
 * ProjectScreen).
 *
 * ProjectScreen is the `[id]` layout. It owns the connect engine, the drawer,
 * the sheets and the tab-store scope, and gives home and view their content
 * through ProjectRouteProvider. The tab store still decides WHICH page or
 * thread shows. The routes mirror only whether the project is on its home:
 *   - home route: the store leaves the home state → push `view`
 *   - covering route (sessions, files, artifacts, inbox): the store leaves the home
 *     state → replace this route with `view`
 *   - a move the drawer started (its routes, Review, Apps, a session row)
 *     swaps the screen in place: no push slide (`DRAWER_SWAP_PARAM`)
 *   - view route: the store returns to the home state (deleted session, New
 *     session) → pop to home
 *   - view route removed (pop, replace, leaving the project) → reset the
 *     store to the home state, before the route leaves the navigation state,
 *     so the home route never sees "not home" with no view to show it
 *   - sub-page: the store's open target changes after the push → leave for
 *     the view (ProjectSubPageRoute)
 */

import * as React from 'react';
import {
  CommonActions,
  StackActions,
  useIsFocused,
  useNavigation,
  useRoute,
  type ParamListBase,
} from 'expo-router/react-navigation';
import type { NativeStackNavigationProp } from 'expo-router/native-stack';

import { useLocalSearchParams } from 'expo-router';
import type { Bot } from '@kortix/sdk';
import type { ProjectSession } from '@/lib/projects/projects-client';
import {
  DRAWER_SWAP_PARAMS,
  PROJECT_HOME_ROUTE,
  PROJECT_VIEW_ROUTE,
  homeAndRoute,
  isSubPageId,
  openRoutes,
  subPageBackMove,
  subPageLeaveMove,
  subPageShouldLeave,
  type SubPageId,
} from '@/lib/session/project-stack';
import { haptics } from '@/lib/haptics';

export {
  PROJECT_ACCOUNT_ROUTE,
  PROJECT_ARTIFACTS_ROUTE,
  PROJECT_FILES_ROUTE,
  PROJECT_HOME_ROUTE,
  PROJECT_INBOX_ROUTE,
  PROJECT_NEEDS_YOU_ROUTE,
  PROJECT_PAGE_ROUTE,
  PROJECT_SESSIONS_ROUTE,
  PROJECT_VIEW_ROUTE,
} from '@/lib/session/project-stack';

export interface ProjectRouteValue {
  /** Project home content (legacy fallback; ProjectScreen provides it via ProjectHomeContentProvider). */
  home?: React.ReactNode;
  /** The open page, thread, or connecting session (legacy fallback; ProjectScreen provides it via ProjectViewContentProvider). */
  view?: React.ReactNode;
  /** True when no page, thread, or connecting session is open. */
  isHome: boolean;
  /** The empty-state composer just created the connecting conversation. */
  isFirstMessage: boolean;
  /**
   * What the store has open (`projectViewKey`): null on project home. A
   * sub-page leaves when it differs from its value at the sub-page's mount.
   */
  viewKey: string | null;
  /**
   * Kept for callers/tests referencing `ProjectRouteValue`. ProjectHome no
   * longer remounts on `homeKey`; composer resets flow through a lightweight
   * prop instead.
   */
  homeKey: number;
  /** Return the project to its home state. Stable. */
  goHome: () => void;
  /**
   * New session: reset to the home state and pop a covering route, so project
   * home's composer starts the session. What the drawer's New session does.
   */
  newSession: () => void;
  /** The view finished its push transition over project home. Stable. */
  onViewCovered: () => void;
  /** The project this stack shows (the `[id]` route param). */
  projectId: string;
  /**
   * Put the project in the connecting state for a session. The view route
   * shows it. Stable. A covering route opens a session through
   * useCoveringRoute, not through this directly. `focusRuntimeId` (a
   * sub-session row): the thread opens on that sub-session, not the root.
   */
  openProjectSession: (session: ProjectSession, focusRuntimeId?: string) => void;
  /** Open the project drawer. Stable. Every project page's hamburger calls it. */
  openDrawer: () => void;
  /**
   * True once when the store change being rendered came from a drawer row
   * (Review, Apps, a session): the view then swaps in with no push slide
   * (`DRAWER_SWAP_PARAM`). Reading it clears it; ProjectScreen also clears
   * it after every commit, so a store change that moved no route never
   * leaves it set for a later push. Stable.
   */
  takeDrawerSwap: () => boolean;
  /**
   * Open the session actions sheet (`SessionActionsSheet`, COR-140 Task 5) for
   * one session: Rename, Share, Restart sandbox, Stop, Delete. Stable. The
   * thread's `···`, the Sessions page's long press, and the drawer's session
   * row long press all call it — one sheet instance, mounted once by
   * ProjectScreen.
   */
  openSessionActions: (session: ProjectSession) => void;
  /**
   * Push a sub-page (`page` route) over the focused project route. Stable.
   * From a covering route, another sub-page, or the open thread (Files from
   * the session ··· sheet). A sub-page leaves when the store's open target
   * changes after it was pushed (ProjectSubPageRoute).
   */
  openSubPage: (pageId: SubPageId) => void;
  /**
   * The content of a sub-page. `onBack` pops the sub-page. `onOpenPage`
   * opens a further sub-page from it (project Settings → Schedules); it
   * defaults to `openSubPage`. The Settings sheet passes its own, so the
   * page pushes inside the sheet.
   */
  renderSubPage: (pageId: SubPageId, onBack: () => void, onOpenPage?: (pageId: SubPageId) => void) => React.ReactNode;
  /**
   * Open the caller's chat with an Agent (`kortix_bot`): its chat page
   * (`page:agent:<botId>`, `AgentChatPage`), with the push slide. A covering
   * route then replaces itself with the view (useCoveringRoute). Stable.
   */
  openBotChat: (bot: Bot) => void;
}

const ProjectRouteContext = React.createContext<ProjectRouteValue | null>(null);

export const ProjectRouteProvider = ProjectRouteContext.Provider;

/**
 * Separate content contexts for `home` and `view` so updates to home chrome
 * (e.g. inbox unread count) never re-render `view`, and view updates never
 * re-render `home` or other covering routes.
 */
const UNSET_CONTENT = Symbol('unset');
const ProjectHomeContentContext = React.createContext<React.ReactNode | typeof UNSET_CONTENT>(UNSET_CONTENT);
const ProjectViewContentContext = React.createContext<React.ReactNode | typeof UNSET_CONTENT>(UNSET_CONTENT);

export const ProjectHomeContentProvider = ProjectHomeContentContext.Provider;
export const ProjectViewContentProvider = ProjectViewContentContext.Provider;

/** The project stack's shared content and callbacks. Throws outside ProjectScreen. */
export function useProjectRoute(): ProjectRouteValue {
  const value = React.useContext(ProjectRouteContext);
  if (!value) throw new Error('Project routes render only inside ProjectScreen.');
  return value;
}

/**
 * The project drawer is open. Its own context, not a `ProjectRouteValue`
 * field: a drawer open or close then re-renders only the few pages that pause
 * their loaders behind the drawer (`useProjectDrawerOpen`), not every route
 * that reads the project route value.
 */
const ProjectDrawerOpenContext = React.createContext(false);

export const ProjectDrawerOpenProvider = ProjectDrawerOpenContext.Provider;

/** The project drawer is open: a page pauses its loaders behind it. False outside ProjectScreen. */
export function useProjectDrawerOpen(): boolean {
  return React.useContext(ProjectDrawerOpenContext);
}

// The native stack emits `transitionEnd` from onAppear/onDisappear on both platforms.
type ProjectStackNavigation = NativeStackNavigationProp<ParamListBase>;

/** `/projects/[id]` — project home. */
export function ProjectHomeRoute() {
  const { home: legacyHome, isHome, isFirstMessage, takeDrawerSwap } = useProjectRoute();
  const splitHome = React.useContext(ProjectHomeContentContext);
  const home = splitHome === UNSET_CONTENT ? legacyHome : splitHome;
  const navigation = useNavigation<ProjectStackNavigation>();
  const isFocused = useIsFocused();

  React.useEffect(() => {
    // Only a focused home pushes. While another screen covers home (a
    // covering route, or a root screen such as Billing), nothing moves here.
    if (isHome || !isFocused) return;
    if (openRoutes(navigation.getState()).some((route) => route.name === PROJECT_VIEW_ROUTE)) return;
    const fromDrawer = takeDrawerSwap();
    // A first send changes the empty state into its conversation, not a new
    // page. Reuse the in-place transition and keep the project stack mounted.
    const inPlace = fromDrawer || isFirstMessage;
    navigation.dispatch(StackActions.push(PROJECT_VIEW_ROUTE, inPlace ? DRAWER_SWAP_PARAMS : undefined));
  }, [isHome, isFocused, navigation, takeDrawerSwap, isFirstMessage]);

  return <>{home}</>;
}

/**
 * Pop the screen `navigation` belongs to, and only that screen. The navigator
 * queues actions, and `getState()` does not show the ones still in the queue: a
 * drawer row replaces this screen, and its leave effect runs before the
 * replacement is visible. A plain `goBack` then pops the replacement. With a
 * target, the router reads the source `dispatch` stamps and drops the pop when
 * this screen is already gone.
 */
function popOwnScreen(navigation: {
  getState: () => { key: string };
  dispatch: (action: ReturnType<typeof StackActions.pop> & { target: string }) => void;
}) {
  navigation.dispatch({ ...StackActions.pop(), target: navigation.getState().key });
}

/** `/projects/[id]/view` — the open page, thread, or connecting session. */
export function ProjectViewRoute() {
  const { view: legacyView, isHome, goHome, onViewCovered } = useProjectRoute();
  const splitView = React.useContext(ProjectViewContentContext);
  const view = splitView === UNSET_CONTENT ? legacyView : splitView;
  const navigation = useNavigation<ProjectStackNavigation>();
  const routeKey = useRoute().key;
  const isFocused = useIsFocused();
  // Set once the route is leaving, so the pop below never runs a second time.
  const removingRef = React.useRef(false);

  // The store is back on project home while this route animates out. Keep the
  // last content on screen until the route unmounts.
  const lastViewRef = React.useRef<React.ReactNode>(view);
  if (view) lastViewRef.current = view;

  const callbacksRef = React.useRef({ goHome, onViewCovered });
  callbacksRef.current = { goHome, onViewCovered };

  React.useEffect(() => {
    // Any removal (Android back, New session, a drawer route replacing this
    // one) resets the store as soon as the navigator's state drops this
    // route. React Navigation 8 (Expo SDK 58) no longer emits `beforeRemove`.
    const offState = navigation.addListener('state', (event) => {
      if (removingRef.current) return;
      if (openRoutes(event.data.state).some((route) => route.key === routeKey)) return;
      removingRef.current = true;
      callbacksRef.current.goHome();
    });
    const offTransitionEnd = navigation.addListener('transitionEnd', (event) => {
      if (!event.data.closing) callbacksRef.current.onViewCovered();
    });
    return () => {
      offState();
      offTransitionEnd();
      callbacksRef.current.goHome();
    };
  }, [navigation, routeKey]);

  React.useEffect(() => {
    if (!isHome || !isFocused || removingRef.current) return;
    removingRef.current = true;
    // Remove this route only (`target`: the router then looks it up by its key).
    // `goBack()` pops whatever is on top when the queued action runs, which can
    // be a route the drawer opened in the meantime. With no home under the view
    // (a deep link to a covering route), home replaces it.
    const { key, routes } = navigation.getState();
    const leave = routes[0].key === routeKey ? StackActions.replace(PROJECT_HOME_ROUTE) : StackActions.pop();
    navigation.dispatch({ ...leave, target: key });
  }, [isHome, isFocused, navigation, routeKey]);

  // Tool pages get the hamburger from their PageHeader (pageChrome).
  return <>{lastViewRef.current}</>;
}

/**
 * A route that covers project home: `sessions`, `files`, `artifacts`, or `inbox`. Call it
 * once in the component the route renders: `useNavigation()` there is the
 * project stack.
 *
 * When the store leaves the home state while this route is focused (a session
 * row in the drawer, a notification), the route replaces itself with `view`.
 * No push: the stack stays `[index, view]`.
 *
 * Returns `openSession`, for a session list on the route (Sessions page). It
 * opens once per route instance, and the stack ends as [index, view] with one
 * push transition:
 *   1. openProjectSession(session) — the store leaves the home state first.
 *      Home is not focused (this route covers it), so ProjectHomeRoute does
 *      not push a second view.
 *   2. replace this route with `view` — the view mounts with the store already
 *      off home, so ProjectViewRoute does not pop itself. Replace animates as a
 *      push. No view route is removed, so its `beforeRemove` and unmount
 *      cleanup (both call goHome) never run.
 * The reverse order can mount the view while the store is still home. The view
 * then pops at once and home pushes it again: two transitions.
 *
 * On project home or on the view itself, only the store changes: home pushes
 * the view, and an open view swaps its content. Never replace the view with a
 * new view: the old view's cleanup would reset the store and close the
 * session that just opened.
 *
 * A covering route must not reset the store on `beforeRemove`: replace removes
 * it after step 1.
 */
export function useCoveringRoute(): (session: ProjectSession, focusRuntimeId?: string) => void {
  const { openProjectSession, isHome, takeDrawerSwap } = useProjectRoute();
  const navigation = useNavigation<ProjectStackNavigation>();
  const isFocused = useIsFocused();
  // Set once this route starts to leave for the view, so it never dispatches twice.
  const leavingRef = React.useRef(false);

  const replaceWithView = React.useCallback(() => {
    if (leavingRef.current) return;
    leavingRef.current = true;
    navigation.dispatch(StackActions.replace(PROJECT_VIEW_ROUTE, takeDrawerSwap() ? DRAWER_SWAP_PARAMS : undefined));
  }, [navigation, takeDrawerSwap]);

  React.useEffect(() => {
    if (isHome || !isFocused) return;
    replaceWithView();
  }, [isHome, isFocused, replaceWithView]);

  return React.useCallback(
    (session: ProjectSession, focusRuntimeId?: string) => {
      if (leavingRef.current) return;
      openProjectSession(session, focusRuntimeId);
      replaceWithView();
    },
    [openProjectSession, replaceWithView]
  );
}

/**
 * Back from the sub-page whose screen `navigation` belongs to: pop to the
 * screen under it, or, with nothing under it (a deep link), replace it with
 * project home (`subPageBackMove`). The Go back button and Android back both
 * call it.
 */
export function backFromSubPage(navigation: {
  getState: () => { key: string; index?: number; routes: { name: string }[] };
  dispatch: (
    action: ReturnType<typeof StackActions.replace> | (ReturnType<typeof StackActions.pop> & { target: string })
  ) => void;
}) {
  const stack = openRoutes(navigation.getState()).map((route) => route.name);
  if (subPageBackMove(stack) === 'pop') popOwnScreen(navigation);
  else navigation.dispatch(StackActions.replace(PROJECT_HOME_ROUTE));
}

/**
 * Back inside the Settings sheet (Android back). `navigation` is the
 * project-stack screen of the sheet (`account`). Its own stack pops one level;
 * from the sheet's first page the sheet closes.
 */
export function backInSettingsSheet(navigation: {
  getState: () => { index?: number; routes: { name: string; state?: { key?: string; index?: number } }[] };
  goBack: () => void;
  dispatch: (action: ReturnType<typeof StackActions.pop> & { target?: string; source?: string }) => void;
}) {
  const inner = openRoutes(navigation.getState()).at(-1)?.state;
  if (inner?.key && (inner.index ?? 0) > 0) {
    // `dispatch` stamps this screen as the source; the inner stack has no such
    // route and would ignore the pop.
    navigation.dispatch({ ...StackActions.pop(), target: inner.key, source: undefined });
    return;
  }
  navigation.goBack();
}

/**
 * `/projects/[id]/page?pageId=…` — a sub-page, pushed over the page it was
 * opened from (`openSubPage`). Its `pageId` never changes, so the screen
 * under it keeps its content and its state, and back returns to exactly that
 * screen: the page's Go back, Android back (ProjectScreen, `androidBackMove`
 * → `pop`), and the iOS swipe-back (this screen enables the gesture, and the
 * drawer's edge swipe is off while it is on top).
 *
 * When the store's open target changes while this route is focused
 * (`subPageShouldLeave`: a session opened from a notification, or the thread
 * under Files deleted), the stack ends as [index, view] (`subPageLeaveMove`):
 * a view under the sub-pages is popped to and swaps its content (or, back on
 * home, removes itself); otherwise the stack resets to [index, view], so a
 * new view mounts with the store already off home. The target at mount is
 * not a reason to leave: Files pushed over the open thread stays. Removing
 * this route never resets the store.
 */
export function ProjectSubPageRoute() {
  const { renderSubPage, viewKey } = useProjectRoute();
  const { pageId } = useLocalSearchParams<{ pageId?: string }>();
  const navigation = useNavigation<ProjectStackNavigation>();
  const isFocused = useIsFocused();
  // Set once the route starts to leave for the view, so it never dispatches twice.
  const leavingRef = React.useRef(false);
  // The store's open target when this sub-page was pushed.
  const viewKeyAtMount = React.useRef(viewKey).current;
  const validPageId = isSubPageId(pageId);

  React.useEffect(() => {
    if (validPageId || !isFocused || leavingRef.current) return;
    leavingRef.current = true;
    backFromSubPage(navigation);
  }, [validPageId, isFocused, navigation]);

  React.useEffect(() => {
    if (!subPageShouldLeave({ viewKey, viewKeyAtMount }) || !isFocused || leavingRef.current) return;
    leavingRef.current = true;
    const state = navigation.getState();
    if (subPageLeaveMove(openRoutes(state).map((route) => route.name)) === 'pop-to-view') {
      // Named, like `popOwnScreen`: dropped when a drawer row replaced this route.
      navigation.dispatch({ ...StackActions.popTo(PROJECT_VIEW_ROUTE), target: state.key });
      return;
    }
    navigation.dispatch(
      CommonActions.reset({ ...state, ...homeAndRoute(state.routes[0], { name: PROJECT_VIEW_ROUTE }) })
    );
  }, [viewKey, viewKeyAtMount, isFocused, navigation]);

  const goBack = React.useCallback(() => {
    haptics.tap();
    backFromSubPage(navigation);
  }, [navigation]);

  if (!isSubPageId(pageId)) return null;
  return <>{renderSubPage(pageId, goBack)}</>;
}
