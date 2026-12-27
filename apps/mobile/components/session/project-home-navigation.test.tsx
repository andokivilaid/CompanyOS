import { afterEach, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import type { ProjectRouteValue } from './ProjectRoutes';

const actions: Array<{ type: string; name: string; params?: object }> = [];
let homeMounts = 0;
let homeUnmounts = 0;
let resets = 0;
const navigation = {
  dispatch: (action: { type: string; name: string; params?: object }) => actions.push(action),
  getState: () => ({ routes: [{ key: 'home', name: 'index' }] }),
};
mock.module('expo-router/react-navigation', () => ({
  useNavigation: () => navigation,
  useIsFocused: () => true,
  useRoute: () => ({ key: 'home' }),
  StackActions: { push: (name: string, params?: object) => ({ type: 'push', name, params }) },
  CommonActions: {},
}));
mock.module('expo-router', () => ({ useLocalSearchParams: () => ({}) }));
mock.module('@/lib/haptics', () => ({ haptics: { tap() {} } }));
const { ProjectHomeRoute, ProjectRouteProvider } = await import('./ProjectRoutes');

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let tree: ReactTestRenderer | undefined;
function Draft() {
  React.useEffect(() => {
    homeMounts++;
    return () => { homeUnmounts++; };
  }, []);
  return null;
}
const base: ProjectRouteValue = {
  home: <Draft />,
  view: null,
  isHome: true,
  isFirstMessage: false,
  viewKey: null,
  homeKey: 0,
  goHome: () => { resets++; },
  newSession() {},
  onViewCovered() {},
  projectId: 'project-synthetic',
  openProjectSession() {},
  openDrawer() {},
  takeDrawerSwap: () => false,
  openSessionActions() {},
  openSubPage() {},
  renderSubPage: () => null,
  openBotChat() {},
};
async function render(value: ProjectRouteValue) {
  await act(async () => {
    const element = <ProjectRouteProvider value={value}><ProjectHomeRoute /></ProjectRouteProvider>;
    if (tree) tree.update(element);
    else tree = create(element);
  });
}
afterEach(async () => {
  if (tree) await act(async () => tree?.unmount());
  tree = undefined;
  actions.length = 0;
  homeMounts = 0;
  homeUnmounts = 0;
  resets = 0;
});

test('first-message creation opens its connecting conversation in place, keeping the draft mounted', async () => {
  await render(base);
  expect(actions).toEqual([]);
  await render({ ...base, isHome: false, isFirstMessage: true, viewKey: 'connecting:session-synthetic' });
  expect(actions).toEqual([{ type: 'push', name: 'view', params: { swap: '1' } }]);
  expect(homeMounts).toBe(1);
  expect(homeUnmounts).toBe(0);
  expect(resets).toBe(0);
});

test('a rejected create stays on home without a navigation or draft remount', async () => {
  await render(base);
  await render({ ...base });
  expect(actions).toEqual([]);
  expect(homeMounts).toBe(1);
  expect(homeUnmounts).toBe(0);
  expect(resets).toBe(0);
});

test('reopening an existing session keeps its normal navigation', async () => {
  await render({ ...base, isHome: false, viewKey: 'connecting:existing-session' });
  expect(actions).toEqual([{ type: 'push', name: 'view', params: undefined }]);
});

test('opening an Agent chat from home keeps its normal navigation', async () => {
  await render({ ...base, isHome: false, viewKey: 'page:page:agent:synthetic' });
  expect(actions).toEqual([{ type: 'push', name: 'view', params: undefined }]);
});
