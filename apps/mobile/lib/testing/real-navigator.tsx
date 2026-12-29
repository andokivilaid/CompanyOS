/**
 * expo-router's own navigator for a bun test: routing queue, state reducer,
 * StackRouter. A test drives real stack moves and reads the committed routes.
 * Mock `react-native` before you call `loadRealNavigator`: the router reads it.
 */
import { mock } from 'bun:test';
import { dirname, join } from 'node:path';
import React from 'react';

type NavigatorModule = typeof import('expo-router/react-navigation');
type Props = Record<string, unknown> & { children?: React.ReactNode };
type StackProps = {
  children: React.ReactNode;
  screenListeners?: Parameters<NavigatorModule['useNavigationBuilder']>[1]['screenListeners'];
  onCommit: (names: string[]) => void;
};

export async function loadRealNavigator() {
  const routerBuild = join(dirname(Bun.resolveSync('expo-router/package.json', import.meta.dir)), 'build');
  mock.module('expo-constants', () => ({ default: {} }));
  // Metro picks the `.native` file on a device; bun would load the web one.
  const nativeHistory = await import(join(routerBuild, 'global-state/browserHistoryAdapter.native.js'));
  mock.module(join(routerBuild, 'global-state/browserHistoryAdapter.js'), () => nativeHistory);
  // The package entry pulls native views; these files are the same navigator.
  const Navigator: NavigatorModule = await import(join(routerBuild, 'react-navigation/core/index.js'));
  const { RoutingQueueProvider }: { RoutingQueueProvider: React.ComponentType<Props> } = await import(
    join(routerBuild, 'global-state/routingQueueContext.js')
  );
  const { RemovalPreventionProvider }: { RemovalPreventionProvider: React.ComponentType<Props> } = await import(
    join(routerBuild, 'global-state/removalPrevention.js')
  );
  const { BaseNavigationContainer }: { BaseNavigationContainer: React.ComponentType<Props & { initialState: object }> } =
    await import(join(routerBuild, 'react-navigation/core/BaseNavigationContainer.js'));

  /** The app's root: the container and the queues every navigator needs. */
  function Root({ initialState, children }: { initialState: object; children: React.ReactNode }) {
    return (
      <RoutingQueueProvider>
        <RemovalPreventionProvider>
          <BaseNavigationContainer initialState={initialState}>{children}</BaseNavigationContainer>
        </RemovalPreventionProvider>
      </RoutingQueueProvider>
    );
  }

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

  return { Navigator, Root, Stack };
}
