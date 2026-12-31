import { afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';
// @ts-ignore -- this app has no @types/react-test-renderer
import { act, create } from 'react-test-renderer';

// A drawer tap swaps the view in with no push slide: the route that pushes
// the view (project home) or replaces itself with it (a covering route)
// passes `swap=1` exactly when `takeDrawerSwap` says so. Real: ProjectRoutes
// and lib/session/project-stack. Stubbed: the navigator.

const STACK_KEY = 'stack-1';
const dispatched: Array<{ type: string; name: string; params?: object; target?: string }> = [];
let routes: Array<{ key: string; name: string }> = [{ key: 'index-1', name: 'index' }];
let searchParams: { pageId?: string } = {};
const navigation = {
  dispatch: (action: { type: string; name: string; params?: object; target?: string }) => dispatched.push(action),
  getState: () => ({ key: STACK_KEY, routes }),
  addListener: () => () => {},
  // Pops whatever is on top by the time the queue runs: never the screen's own way out.
  goBack() {
    throw new Error('a route leaves by popping itself, not with goBack');
  },
};
mock.module('expo-router/react-navigation', () => ({
  useNavigation: () => navigation,
  useIsFocused: () => true,
  useRoute: () => ({ key: 'r-1' }),
  StackActions: {
    pop: (count = 1) => ({ type: 'POP', payload: { count } }),
    push: (name: string, params?: object) => ({ type: 'push', name, params }),
    replace: (name: string, params?: object) => ({ type: 'replace', name, params }),
    popTo: (name: string, params?: object) => ({ type: 'POP_TO', payload: { name, params } }),
  },
  CommonActions: { reset: (state: object) => ({ type: 'reset', name: '', params: state }) },
}));
mock.module('expo-router', () => ({ useLocalSearchParams: () => searchParams }));
mock.module('@/lib/haptics', () => ({ haptics: { tap() {} } }));

let Routes: typeof import('./ProjectRoutes');
beforeAll(async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  Routes = await import('./ProjectRoutes');
});

let tree: any;
afterEach(async () => {
  if (tree) await act(async () => tree.unmount());
  tree = undefined;
  dispatched.length = 0;
  routes = [{ key: 'index-1', name: 'index' }];
  searchParams = {};
});

const value = (swap: boolean, over: Partial<import('./ProjectRoutes').ProjectRouteValue> = {}) => {
  let pending = swap;
  return {
    home: null,
    view: null,
    isHome: false,
    viewKey: 'page:page:review',
    homeKey: 0,
    goHome() {},
    newSession() {},
    onViewCovered() {},
    projectId: 'p-1',
    openProjectSession() {},
    openDrawer() {},
    // Read once, like ProjectScreen's.
    takeDrawerSwap: () => {
      const result = pending;
      pending = false;
      return result;
    },
    openSessionActions() {},
    openSubPage() {},
    renderSubPage: () => null,
    ...over,
  } as unknown as import('./ProjectRoutes').ProjectRouteValue;
};

function CoveringRoute() {
  Routes.useCoveringRoute();
  return null;
}

const mount = async (
  element: React.ReactElement,
  swap: boolean,
  over: Partial<import('./ProjectRoutes').ProjectRouteValue> = {},
) => {
  await act(async () => {
    tree = create(React.createElement(Routes.ProjectRouteProvider, { value: value(swap, over) }, element));
  });
};

describe('the view swaps in only after a drawer tap', () => {
  test('project home pushes the view with swap=1 after a drawer tap', async () => {
    await mount(React.createElement(Routes.ProjectHomeRoute), true);
    expect(dispatched).toEqual([{ type: 'push', name: 'view', params: { swap: '1' } }]);
  });

  test('project home pushes the view with the slide otherwise (a composer send)', async () => {
    await mount(React.createElement(Routes.ProjectHomeRoute), false);
    expect(dispatched).toEqual([{ type: 'push', name: 'view', params: undefined }]);
  });

  test('a covering route replaces itself with the view, swap=1 after a drawer tap', async () => {
    await mount(React.createElement(CoveringRoute), true);
    expect(dispatched).toEqual([{ type: 'replace', name: 'view', params: { swap: '1' } }]);
  });

  test('a covering route replaces itself with the slide otherwise (a notification)', async () => {
    await mount(React.createElement(CoveringRoute), false);
    expect(dispatched).toEqual([{ type: 'replace', name: 'view', params: undefined }]);
  });
});

describe('deep-link recovery on view and sub-page routes', () => {
  test('ProjectViewRoute replaces with home when deep-linked directly onto a 1-route stack', async () => {
    routes = [{ key: 'r-1', name: 'view' }];
    await mount(React.createElement(Routes.ProjectViewRoute), false, { isHome: true, viewKey: null });
    expect(dispatched).toEqual([{ type: 'replace', name: 'index', params: undefined, target: STACK_KEY }]);
  });

  /** What the queued actions of the route `r-1` leave on `stack`, on the real router. */
  async function settle(stack: string[]) {
    const { StackRouter } = await import('../../node_modules/expo-router/build/react-navigation/routers/StackRouter.js');
    const routeNames = ['index', 'view', 'files', 'page'];
    const router = StackRouter({ initialRouteName: 'index' });
    let state = {
      type: 'stack' as const, key: STACK_KEY, index: stack.length - 1, stale: false as const, preloadedRoutes: [], routeNames,
      routes: stack.map((name) => ({ key: name === 'view' || name === 'page' ? 'r-1' : `${name}-1`, name })),
    };
    for (const action of dispatched) {
      const result = router.getStateForAction(state as never, { source: 'r-1', ...action } as never, { routeNames, routeGetIdList: {} });
      state = (result as unknown as { state?: typeof state } | null)?.state ?? state;
    }
    return state.routes.map((route) => route.name);
  }

  test('a view on a store that went home pops itself, and never the page a drawer row put there', async () => {
    routes = [{ key: 'index-1', name: 'index' }, { key: 'r-1', name: 'view' }];
    await mount(React.createElement(Routes.ProjectViewRoute), false, { isHome: true, viewKey: null });
    expect(await settle(['index', 'view'])).toEqual(['index']);
    // The drawer's replace is queued first: getState() above still showed the view.
    expect(await settle(['index', 'files'])).toEqual(['index', 'files']);
  });

  test('a sub-page over a thread pops to it, and never the page a drawer row put there', async () => {
    routes = [{ key: 'index-1', name: 'index' }, { key: 'view-1', name: 'view' }, { key: 'r-1', name: 'page' }];
    searchParams = { pageId: 'page:settings' };
    const element = React.createElement(Routes.ProjectSubPageRoute);
    await mount(element, false, { isHome: false, viewKey: 'session:a' });
    await act(async () => {
      tree.update(React.createElement(Routes.ProjectRouteProvider, { value: value(false, { isHome: true, viewKey: null }) }, element));
    });
    expect(dispatched).toHaveLength(1);
    expect(await settle(['index', 'files'])).toEqual(['index', 'files']);
  });

  test('a double tap on Back leaves one sub-page, not two screens', async () => {
    const sub = { getState: () => ({ key: STACK_KEY, routes: [{ name: 'index' }, { name: 'files' }, { name: 'page' }] }), dispatch: navigation.dispatch };
    Routes.backFromSubPage(sub as never);
    Routes.backFromSubPage(sub as never);
    expect(await settle(['index', 'files', 'page'])).toEqual(['index', 'files']);
  });

  test('ProjectSubPageRoute leaves cleanly when pageId is missing or invalid', async () => {
    routes = [{ key: 'r-1', name: 'page' }];
    searchParams = { pageId: 'page:invalid' };
    await mount(React.createElement(Routes.ProjectSubPageRoute), false, { isHome: true, viewKey: null });
    expect(dispatched).toEqual([{ type: 'replace', name: 'index', params: undefined }]);
  });
});

test('Android back pops the Settings sheet\'s own stack, on the real router', async () => {
  const { StackRouter } = await import('../../node_modules/expo-router/build/react-navigation/routers/StackRouter.js');
  const options = { routeNames: ['index', 'sounds'], routeParamList: {}, routeGetIdList: {} };
  const router = StackRouter({ initialRouteName: 'index' });
  const inner = {
    type: 'stack' as const, key: 'stack-1', index: 1, stale: false as const, preloadedRoutes: [], routeNames: ['index', 'sounds'],
    routes: [{ key: 'index-1', name: 'index' }, { key: 'sounds-1', name: 'sounds' }],
  };
  let next: { routes: Array<{ name: string }> } | null = null;
  Routes.backInSettingsSheet({
    getState: () => ({ routes: [{ name: 'index' }, { name: 'account', state: inner }] }),
    goBack: () => {
      throw new Error('the sheet must stay open');
    },
    // The library stamps the outer screen as the source of what it dispatches.
    dispatch: (action: object) => {
      const result = router.getStateForAction(inner as never, { source: 'account-1', ...action } as never, options);
      next = (result as unknown as { state?: typeof inner } | null)?.state ?? null;
    },
  } as never);
  expect(next!?.routes.map((route) => route.name)).toEqual(['index']);
});
