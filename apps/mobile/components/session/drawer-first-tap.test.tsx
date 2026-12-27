import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { dirname, join } from 'node:path';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { mockGraph } from '@/lib/testing/mock-graph';
import type { DrawerPageId, SubPageId } from '@/lib/session/project-stack';

// One tap in the project drawer, from an open session. Real: the drawer and
// its press handlers, useProjectStack, ProjectRoutes, the tab store, and
// expo-router's navigator (routing queue, state reducer, StackRouter), so the
// store and the stack commit in the order they do on a device. Stubbed: native
// views, data hooks, page bodies.

type Props = Record<string, unknown> & { children?: React.ReactNode };
type NavigatorModule = typeof import('expo-router/react-navigation');
const host =
  (name: string) =>
  ({ children, ...props }: Props) =>
    React.createElement(name, props, children);
const Empty = () => null;

let hardwareBack: (() => boolean) | null = null;
const frames: Array<() => void> = [];
/** The project stack's route names, one entry per committed change. */
let commits: string[][] = [];
let rootRoutes: string[] = [];

const routerBuild = join(dirname(Bun.resolveSync('expo-router/package.json', import.meta.dir)), 'build');
let Navigator: NavigatorModule;
let RoutingQueueProvider: React.ComponentType<Props>;
let RemovalPreventionProvider: React.ComponentType<Props>;
let NavigationContainer: React.ComponentType<Props & { initialState: object }>;
let Routes: typeof import('./ProjectRoutes');
let Drawer: typeof import('./ProjectLeftDrawer');
let stackHook: typeof import('./use-project-stack');
let useTabStore: typeof import('@/stores/tab-store').useTabStore;

const emptyPage = {
  sessions: [],
  isPending: false,
  isError: false,
  hasNextPage: false,
  isFetchingNextPage: false,
  fetchNextPage: async () => ({ data: { pages: [] }, hasNextPage: false, isError: false }),
  refetch: async () => {},
};

const realRequestFrame = globalThis.requestAnimationFrame;
beforeAll(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, __DEV__: true });
  const reactNative = {
    Platform: { OS: 'android', select: (values: Record<string, unknown>) => values.android ?? values.default },
    View: host('View'),
    Text: host('Text'),
    Pressable: host('Pressable'),
    RefreshControl: Empty,
    StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {} },
    BackHandler: {
      addEventListener: (_event: string, handler: () => boolean) => {
        hardwareBack = handler;
        return { remove: () => {} };
      },
    },
  };
  mock.module('react-native', () => reactNative);
  mock.module('expo-constants', () => ({ default: {} }));
  // Metro picks the `.native` file on a device; bun would load the web one.
  const nativeHistory = await import(join(routerBuild, 'global-state/browserHistoryAdapter.native.js'));
  mock.module(join(routerBuild, 'global-state/browserHistoryAdapter.js'), () => nativeHistory);
  // The package entry pulls native views; these files are the same navigator.
  Navigator = await import(join(routerBuild, 'react-navigation/core/index.js'));
  ({ RoutingQueueProvider } = await import(join(routerBuild, 'global-state/routingQueueContext.js')));
  ({ RemovalPreventionProvider } = await import(join(routerBuild, 'global-state/removalPrevention.js')));
  ({ BaseNavigationContainer: NavigationContainer } = await import(
    join(routerBuild, 'react-navigation/core/BaseNavigationContainer.js')
  ));
  const router = {
    useIsFocused: Navigator.useIsFocused,
    useLocalSearchParams: () => Navigator.useRoute().params ?? {},
    useRouter: () => ({ push() {} }),
  };
  await mockGraph(
    ['@/components/session/ProjectLeftDrawer'],
    [
      'components/session/DrawerNavRows',
      'components/session/ProjectRoutes',
      'stores/tab-store',
      'lib/session/session-list',
      'lib/session/session-tree',
      'lib/session/session-pages',
      'lib/session/project-stack',
      'lib/session/nav-access',
      'stores/session-tree-store',
      '@kortix/shared/session/session-starter',
      'lib/session/last-viewed-thread',
      'zustand',
      'zustand/middleware',
      '@react-native-async-storage/async-storage',
    ],
    {
      'react-native': reactNative,
      'expo-router': router,
      'expo-router/react-navigation': { ...Navigator },
      'react-i18next': { useTranslation: () => ({ t: (key: string) => key }) },
      'react-native-reanimated': {
        default: {
          View: host('View'),
          FlatList: ({ ListHeaderComponent }: { ListHeaderComponent: React.ReactNode }) => ListHeaderComponent,
        },
        Extrapolation: { CLAMP: 'clamp' },
        useAnimatedReaction: () => {},
        useAnimatedStyle: () => ({}),
        useSharedValue: (value: unknown) => ({ value }),
      },
      'react-native-drawer-layout': { useDrawerProgress: () => ({ value: 1 }) },
      'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
      nativewind: { useColorScheme: () => ({ colorScheme: 'light' }) },
      'components/ui/text': { Text: host('Text') },
      'components/ui/button': { Button: host('Button') },
      'components/kortix/pinned-bar': { PinnedBar: host('View'), usePinnedBarInset: () => 0 },
      'components/kortix/liquid-glass': { GlassButtons: host('View'), LIQUID_GLASS_AVAILABLE: false },
      'components/session/DrawerSessionRows': { DrawerSessionNode: Empty, useSessionStarterOf: () => () => undefined },
      'components/session/SessionSubsessionTree': { SubsessionTreeMemory: host('View') },
      'lib/projects/hooks': {
        useProject: () => ({ data: { name: 'Project' } }),
        useProjectSessionsPaged: () => emptyPage,
      },
      'lib/ui/font-scale': { BUTTON_LABEL_MAX_FONT_SCALE: {} },
      'lib/haptics': { haptics: { tap() {}, selection() {} } },
      'lib/utils/theme': {
        THEME: { light: {}, dark: {} },
        withAlpha: (color: string) => color,
      },
      'lib/utils/index': { cn: () => '' },
      contexts: { useAuthContext: () => ({ user: { id: 'me' } }), useLanguage: () => ({ t: (key: string) => key }) },
      'hooks/useProfileEditor': { useProfileEditor: () => ({}) },
      '@kortix/sdk/react': {
        useCans: (_scope: unknown, actions: string[]) =>
          Object.fromEntries(actions.map((action) => [action, { allowed: true, isLoading: false }])),
        useProjectApps: () => ({ data: [{}] }),
        useFeatureFlag: () => ({ enabled: true, isLoading: false }),
      },
    }
  );
  Routes = await import('./ProjectRoutes');
  Drawer = await import('./ProjectLeftDrawer');
  stackHook = await import('./use-project-stack');
  ({ useTabStore } = await import('@/stores/tab-store'));
});
afterAll(() => {
  globalThis.requestAnimationFrame = realRequestFrame;
});

type StackProps = {
  children: React.ReactNode;
  screenListeners?: Parameters<NavigatorModule['useNavigationBuilder']>[1]['screenListeners'];
  onCommit: (names: string[]) => void;
};
/** A stack navigator over the real builder: every route stays mounted, like the native stack. */
function Stack({ onCommit, ...options }: StackProps) {
  const { state, descriptors, NavigationContent } = Navigator.useNavigationBuilder(Navigator.StackRouter, options);
  const names = state.routes.map((route) => route.name).join();
  React.useLayoutEffect(() => onCommit(names.split(',')), [names, onCommit]);
  return (
    <NavigationContent>
      {state.routes.map((route) => (
        <React.Fragment key={route.key}>{descriptors[route.key].render()}</React.Fragment>
      ))}
    </NavigationContent>
  );
}

/** ProjectScreen's wiring of the drawer, the stack hook and the routes, without its page bodies. */
function Project({ onCommit }: { onCommit: (names: string[]) => void }) {
  const activeSessionId = useTabStore((state) => state.activeSessionId);
  const activePageId = useTabStore((state) => state.activePageId);
  const [drawerOpen, setDrawerOpen] = React.useState(false);
  const goHome = React.useCallback(() => {
    const tabs = useTabStore.getState();
    if (tabs.activeSessionId || tabs.activePageId) tabs.navigateToSession(null);
  }, []);
  const stack = stackHook.useProjectStack('p-1', goHome, () => false, drawerOpen, setDrawerOpen);
  const { topRouteRef, topNavigationRef, returnHome, navigateProjectRoute, openSubPage } = stack;
  controls = { returnHome, openSubPage, navigateProjectRoute };
  const isHome = !activeSessionId && !activePageId;
  const viewKey = activePageId ?? activeSessionId;
  const { Screen } = Navigator.createNavigatorFactory(Empty)();
  const route = {
    home: <Shown name="home" />,
    view: isHome ? null : <Shown name={`view ${viewKey}`} />,
    isHome,
    isFirstMessage: false,
    viewKey,
    homeKey: 0,
    goHome,
    newSession: returnHome,
    onViewCovered() {},
    projectId: 'p-1',
    openProjectSession() {},
    openDrawer() {},
    takeDrawerSwap: () => false,
    openSessionActions() {},
    openSubPage,
    renderSubPage: (pageId: SubPageId) => <Shown name={pageId} />,
    openBotChat() {},
  };
  return (
    <>
      <Drawer.ProjectLeftDrawer
        projectId="p-1"
        open
        onClose={() => setDrawerOpen(false)}
        onNewSession={returnHome}
        onNavigateRoute={navigateProjectRoute}
        onOpenPage={(pageId: DrawerPageId) => useTabStore.getState().navigateToPage(pageId)}
        onOpenProjectSession={() => {}}
        onOpenSubsession={() => {}}
        onSessionActions={() => {}}
        onOpenSwitcher={() => {}}
      />
      <Routes.ProjectRouteProvider value={route}>
        <Stack
          onCommit={onCommit}
          screenListeners={({ route: top, navigation }) => ({
            focus: () => {
              topRouteRef.current = top.name;
              topNavigationRef.current = navigation;
            },
          })}>
          <Screen name="index" component={Routes.ProjectHomeRoute} />
          <Screen name="view" component={Routes.ProjectViewRoute} />
          <Screen name="sessions" component={Covering} />
          <Screen name="files" component={Covering} />
          <Screen name="artifacts" component={Covering} />
          <Screen name="account" component={Empty} />
          <Screen name="page" component={Routes.ProjectSubPageRoute} />
        </Stack>
      </Routes.ProjectRouteProvider>
    </>
  );
}

function Shown({ name }: { name: string }) {
  return React.createElement('shown', { name });
}

/** Sessions, Files and Library cover home the same way: `useCoveringRoute`, once. */
function Covering() {
  Routes.useCoveringRoute();
  return <Shown name={String(Navigator.useRoute().name)} />;
}

let controls: Pick<ReturnType<typeof import('./use-project-stack').useProjectStack>, 'returnHome' | 'openSubPage' | 'navigateProjectRoute'>;
let tree: ReactTestRenderer;
const onRoot = (names: string[]) => { rootRoutes = names; };
const onProject = (names: string[]) => { commits.push(names); };

const initialState = (route: string) => ({
  stale: false,
  key: 'navigator:root',
  routeKeySeq: 2,
  index: 1,
  routeNames: ['projects', 'project'],
  routes: [
    { key: 'projects:0', name: 'projects' },
    {
      key: 'project:1',
      name: 'project',
      state: {
        stale: false,
        key: 'navigator:1',
        routeKeySeq: 1,
        index: 0,
        routeNames: ['index', 'view', 'sessions', 'files', 'artifacts', 'account', 'page'],
        routes: [{ key: `${route}:1-0`, name: route }],
      },
    },
  ],
});

const flush = () => act(async () => frames.splice(0).forEach((frame) => frame()));
/** Press the drawer row a person taps; its navigation runs on the next frame. */
const tap = async (label: string) => {
  const [row] = tree.root.findAll(
    (node) =>
      typeof node.type === 'string' &&
      node.props.onPress &&
      (node.props.accessibilityLabel === label || node.findAllByProps({ children: label }).length > 0)
  );
  if (!row) throw new Error(`No drawer row "${label}"`);
  await act(async () => row.props.onPress());
};
const back = () => act(async () => { hardwareBack?.(); });
/** One turn of the scheduler. */
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
/** The screen on top. */
const shown = () => tree.root.findAll((node) => String(node.type) === 'shown').at(-1)?.props.name;
const openSession = async () => {
  await act(async () => useTabStore.getState().navigateToSession('session-a'));
  expect(commits.at(-1)).toEqual(['index', 'view']);
  commits = [];
};

/** Open the project on `route`: its home, or the target of a direct link. */
const mount = async (route = 'index') => {
  const { Screen } = Navigator.createNavigatorFactory(Empty)();
  await act(async () => {
    tree = create(
      <RoutingQueueProvider>
        <RemovalPreventionProvider>
          <NavigationContainer initialState={initialState(route)}>
            <Stack onCommit={onRoot}>
              <Screen name="projects" component={Empty} />
              <Screen name="project">{() => <Project onCommit={onProject} />}</Screen>
            </Stack>
          </NavigationContainer>
        </RemovalPreventionProvider>
      </RoutingQueueProvider>
    );
  });
  commits = [];
};

beforeEach(async () => {
  globalThis.requestAnimationFrame = (callback) => frames.push(() => callback(0));
  frames.length = 0;
  useTabStore.getState().reset();
  await mount();
});
afterEach(async () => {
  await act(async () => tree.unmount());
});

describe('one drawer tap from an open session', () => {
  test.each([
    ['Search', 'sessions'],
    ['Files', 'files'],
    ['library.title', 'artifacts'],
  ])('%s opens its page directly, and back lands on home once', async (label, route) => {
    await openSession();
    await tap(label);
    await flush();
    expect(commits).toEqual([['index', route]]);
    expect(shown()).toBe(route);
    expect(useTabStore.getState().activeSessionId).toBeNull();

    await back();
    expect(commits).toEqual([['index', route], ['index']]);
    expect(shown()).toBe('home');
    expect(rootRoutes).toEqual(['projects', 'project']);

    // Opening the session again adds one view, not a second one.
    await openSession();
    expect(shown()).toBe('view session-a');
  });

  test('Review shows in the view that is already open', async () => {
    await openSession();
    await tap('Review');
    await flush();
    expect(commits).toEqual([]);
    expect(shown()).toBe('view page:review');
  });

  test('Account opens over the session, and back returns to it', async () => {
    await openSession();
    await tap('Account');
    await flush();
    expect(commits).toEqual([['index', 'view', 'account']]);
    await back();
    expect(commits.at(-1)).toEqual(['index', 'view']);
    expect(shown()).toBe('view session-a');
  });

  test('New session goes home once and stays in the project', async () => {
    await openSession();
    await tap('New session');
    await flush();
    expect(commits).toEqual([['index']]);
    expect(shown()).toBe('home');
    expect(rootRoutes).toEqual(['projects', 'project']);
  });

  test('a second tap before the drawer closes does nothing', async () => {
    await openSession();
    await tap('Files');
    await tap('library.title');
    await flush();
    expect(commits).toEqual([['index', 'files']]);
  });
});

describe('moves that overlap, or start from a sub-page', () => {
  test('two selections in one frame: the last one shows, over home', async () => {
    await openSession();
    await act(async () => {
      controls.navigateProjectRoute('files');
      controls.navigateProjectRoute('artifacts');
    });
    expect(commits).toEqual([['index', 'artifacts']]);
    expect(shown()).toBe('artifacts');
  });

  test('the session closed just before the tap: its late pop leaves the opened page alone', async () => {
    await openSession();
    // React's own scheduling, not `act`: the store commits, the tap comes next.
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
    useTabStore.getState().navigateToSession(null);
    await turn(); // The view renders with the store on home and queues its own pop.
    controls.navigateProjectRoute('files');
    for (let count = 0; count < 20; count++) await turn();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    expect(commits).toEqual([['index', 'files']]);
    expect(shown()).toBe('files');
  });

  test('from Files over the thread, a drawer route drops both screens', async () => {
    await openSession();
    await act(async () => controls.openSubPage('page:files-nav'));
    commits = [];
    await act(async () => controls.navigateProjectRoute('artifacts'));
    expect(commits).toEqual([['index', 'artifacts']]);
    expect(shown()).toBe('artifacts');
  });

  test('from Files over the thread, home drops both screens and stays in the project', async () => {
    await openSession();
    await act(async () => controls.openSubPage('page:files-nav'));
    commits = [];
    await act(async () => controls.returnHome());
    expect(commits).toEqual([['index']]);
    expect(shown()).toBe('home');
    expect(rootRoutes).toEqual(['projects', 'project']);
  });
});

test('a session opened over a sub-page of home replaces both with one view', async () => {
  await act(async () => controls.openSubPage('page:settings'));
  commits = [];
  await act(async () => useTabStore.getState().navigateToSession('session-a'));
  expect(commits).toEqual([['index', 'view']]);
  expect(shown()).toBe('view session-a');
});

test('a session closed from the store alone still pops its view', async () => {
  await openSession();
  await act(async () => useTabStore.getState().navigateToSession(null));
  expect(commits).toEqual([['index']]);
  expect(shown()).toBe('home');
});

test('a session closed with no home under it (a direct link to Files) ends on home', async () => {
  await act(async () => tree.unmount());
  await mount('files');
  await act(async () => useTabStore.getState().navigateToSession('session-a'));
  expect(commits.at(-1)).toEqual(['view']);
  await act(async () => useTabStore.getState().navigateToSession(null));
  expect(commits.at(-1)).toEqual(['index']);
  expect(shown()).toBe('home');
  expect(rootRoutes).toEqual(['projects', 'project']);
});
