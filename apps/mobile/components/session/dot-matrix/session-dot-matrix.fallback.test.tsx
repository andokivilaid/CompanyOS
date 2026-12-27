/**
 * Verifies SessionDotMatrix falls back cleanly when @shopify/react-native-skia
 * is unavailable (e.g., an unmocked test runtime or non-Skia environment),
 * without crashing or registering per-dot useAnimatedStyle worklets.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host =
  (name: string) =>
  ({ children, ...props }: HostProps) =>
    React.createElement(name, props, children);

let animatedStyleCalls = 0;

mock.module('react-native', () => ({
  View: host('view'),
}));

mock.module('react-native-reanimated', () => ({
  default: { View: host('animated-view') },
  useAnimatedStyle: () => {
    animatedStyleCalls += 1;
    return {};
  },
  useDerivedValue: (fn: () => unknown) => ({ value: fn() }),
  useFrameCallback: () => ({ setActive: () => {} }),
  useReducedMotion: () => false,
  useSharedValue: <T,>(initial: T) => ({ value: initial }),
}));

// Simulate a runtime where Skia native bindings are absent / incomplete.
mock.module('@shopify/react-native-skia', () => ({}));

mock.module('@/components/kortix/text-shimmer', () => ({
  LoopMotionContext: React.createContext(true),
}));

mock.module('@/components/session/tool/shared/styles', () => ({
  useTurnPalette: () => ({ mutedForeground: 'hsl(0 0% 40%)' }),
}));

let SessionDotMatrix: typeof import('./session-dot-matrix').SessionDotMatrix;

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ({ SessionDotMatrix } = await import('./session-dot-matrix'));
});

let tree: ReactTestRenderer | undefined;

beforeEach(() => {
  animatedStyleCalls = 0;
});

afterEach(() => {
  if (tree) act(() => tree?.unmount());
  tree = undefined;
});

describe('SessionDotMatrix (non-Skia fallback)', () => {
  test('renders static fallback dots with exact geometry, accessibility props, and zero useAnimatedStyle worklets', () => {
    act(() => {
      tree = create(React.createElement(SessionDotMatrix, { size: 14 }));
    });

    const views = tree!.root.findAllByType('view' as never);
    // 1 outer container + 25 visible dots for dotm-square-14
    expect(views).toHaveLength(26);
    expect(animatedStyleCalls).toBe(0);

    const container = views[0]!;
    expect(container.props.style).toEqual([{ width: 14, height: 14, flexShrink: 0 }, undefined]);
    expect(container.props.accessibilityElementsHidden).toBe(true);
    expect(container.props.importantForAccessibility).toBe('no-hide-descendants');

    // Circular glyph (4 corners masked) renders 1 container + 21 dots
    act(() => {
      tree!.update(React.createElement(SessionDotMatrix, { sessionId: 'ses_0000000000000002', size: 14 }));
    });
    expect(tree!.root.findAllByType('view' as never)).toHaveLength(22);
    expect(animatedStyleCalls).toBe(0);
  });
});
