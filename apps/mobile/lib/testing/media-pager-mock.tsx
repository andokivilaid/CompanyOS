/**
 * Host stand-ins for what `MediaPager` needs from native: a root that reports
 * its size at once, gestures that do nothing, and a list that draws every page.
 * Call before the first import of the file sheet, beside the test's own
 * `react-native` mock (spread `pagerHosts` into it).
 */
import { mock } from 'bun:test';
import React from 'react';

type Props = React.PropsWithChildren<Record<string, unknown>>;

export const PAGE = { width: 400, height: 600 };

function Root({ children, onLayout }: React.PropsWithChildren<{ onLayout?: (event: unknown) => void }>) {
  React.useLayoutEffect(() => onLayout?.({ nativeEvent: { layout: PAGE } }), []);
  return React.createElement('view', null, children);
}

type ListProps = { data: unknown[]; renderItem: (row: { item: unknown; index: number }) => React.ReactNode; testID?: string; onScroll?: (event: unknown) => void };

const FlatList = React.forwardRef<unknown, ListProps>(
  function FlatList({ data, renderItem, ...props }, ref) {
    React.useImperativeHandle(ref, () => ({ scrollToOffset: () => {} }));
    return React.createElement(
      'pager',
      props,
      data.map((item, index) => React.createElement(React.Fragment, { key: index }, renderItem({ item, index }))),
    );
  },
);

/** A gesture whose every setter returns itself. */
const gesture = (): unknown => new Proxy({}, { get: (_target, _name, self) => () => self });

export const pagerHosts = { FlatList };

export function mockMediaPager() {
  mock.module('react-native-gesture-handler', () => ({
    GestureHandlerRootView: Root,
    GestureDetector: ({ children }: Props) => children,
    Gesture: { Pinch: gesture, Pan: gesture, Tap: gesture, Simultaneous: gesture },
  }));
  mock.module('expo-clipboard', () => ({ setImageAsync: async () => {} }));
}
