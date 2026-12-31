/**
 * TextShimmer sweeps a band of light over the label on both platforms with
 * native-driver transforms only, and is still text whenever motion is off.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host = (name: string) => ({ children, ...props }: HostProps) => React.createElement(name, props, children);

let reduceMotion = false;
const timings: Array<Record<string, unknown>> = [];
let loops = 0;
class Value {
  setValue() {}
  interpolate(config: { outputRange: number[] }) {
    return config.outputRange;
  }
}

mock.module('react-native', () => ({
  Animated: {
    Value,
    View: host('animated-view'),
    timing: (_value: unknown, config: Record<string, unknown>) => {
      timings.push(config);
      return config;
    },
    loop: () => ({ start: () => (loops += 1), stop: () => (loops -= 1) }),
  },
  Easing: { linear: 'linear' },
  StyleSheet: { create: (styles: unknown) => styles },
  View: host('view'),
}));
mock.module('@/components/kortix/kortix-loader', () => ({ KortixLoader: host('lottie') }));
mock.module('@/lib/ui/reduce-motion', () => ({ useReduceMotion: () => reduceMotion }));
mock.module('nativewind', () => ({ useColorScheme: () => ({ colorScheme: 'light' }) }));
mock.module('@/components/ui/text', () => ({ Text: host('text') }));
mock.module('@/lib/utils/theme', () => ({
  THEME: {
    light: { foreground: 'black', mutedForeground: 'gray' },
    dark: { foreground: 'white', mutedForeground: 'silver' },
  },
  withAlpha: (color: string, alpha: number) => `${color}@${alpha}`,
}));

let TextShimmer: typeof import('./text-shimmer').TextShimmer;
let ToolMotionContext: typeof import('./text-shimmer').ToolMotionContext;
let LoopMotionContext: typeof import('./text-shimmer').LoopMotionContext;
let BAND_ALPHAS: typeof import('./text-shimmer').BAND_ALPHAS;
let RunningLoader: typeof import('./text-shimmer').RunningLoader;
beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ({ TextShimmer, ToolMotionContext, LoopMotionContext, RunningLoader, BAND_ALPHAS } = await import('./text-shimmer'));
});

let tree: ReactTestRenderer | undefined;
beforeEach(() => {
  reduceMotion = false;
  timings.length = 0;
  loops = 0;
});
afterEach(() => {
  if (tree) act(() => tree?.unmount());
  tree = undefined;
});

const render = (label: string, props: Record<string, unknown> = {}) =>
  React.createElement(TextShimmer as unknown as React.ComponentType<Record<string, unknown>>, props, label);
const types = () => tree!.root.findAll(() => true).map((node: { type: unknown }) => String(node.type));

const layout = (width: number) =>
  act(() => tree!.root.find((node) => !!node.props.onLayout).props.onLayout({ nativeEvent: { layout: { width } } }));
const texts = () => tree!.root.findAllByType('text' as never);

describe('TextShimmer', () => {
  test('a bright copy per band step sweeps over the dim label, on the native driver', () => {
    act(() => {
      tree = create(render('Working'));
    });
    layout(55.4);
    expect(texts()).toHaveLength(1 + BAND_ALPHAS.length);
    expect(texts()[0].props.style.at(-1)).toEqual({ color: 'gray@0.6' });
    expect(texts().at(-1)!.props.style.at(-1)).toEqual({ color: 'black@1' });
    expect(loops).toBe(1);
    expect(timings[0]).toMatchObject({ useNativeDriver: true, isInteraction: false, duration: 1900 });
  });

  test('each copy cancels its window, so the bright words stay on the dim ones', () => {
    act(() => {
      tree = create(render('Working'));
    });
    layout(56);
    const [window, ...copies] = tree!.root
      .findAllByType('animated-view' as never)
      .map((node) => node.props.style.at(-1).transform[0].translateX as number[]);
    expect(copies).toHaveLength(BAND_ALPHAS.length);
    for (const copy of copies) expect(copy.map((x, i) => x + window[i])).toEqual([0, 0, 0]);
  });

  test('the band steps add up to a fully bright centre', () => {
    expect(BAND_ALPHAS.reduce((sum, alpha) => sum + (1 - sum) * alpha, 0)).toBeCloseTo(1);
  });

  const off: Array<[string, () => React.ReactElement]> = [
    ['Reduce animation', () => ((reduceMotion = true), render('Working'))],
    ['ToolMotionContext', () => React.createElement(ToolMotionContext.Provider, { value: false }, render('Working'))],
    ['LoopMotionContext', () => React.createElement(LoopMotionContext.Provider, { value: false }, render('Working'))],
  ];
  for (const [name, element] of off) {
    test(`${name} off: one still label and no animation`, () => {
      act(() => {
        tree = create(element());
      });
      layout(56);
      expect(texts()).toHaveLength(1);
      expect(texts()[0].props.style.at(-1)).toEqual({ color: 'gray' });
      expect(types()).not.toContain('animated-view');
      expect(loops).toBe(0);
    });
  }

  test('unmount stops the loop', () => {
    act(() => {
      tree = create(render('Working'));
    });
    layout(56);
    act(() => tree!.unmount());
    tree = undefined;
    expect(loops).toBe(0);
  });
});

describe('RunningLoader', () => {
  const still = (child: React.ReactElement) =>
    React.createElement(ToolMotionContext.Provider, { value: false }, child);

  test('keeps its box but draws no spinner when tool motion is off', () => {
    act(() => {
      tree = create(still(React.createElement(RunningLoader, { size: 12 })));
    });
    expect(types()).not.toContain('lottie');
    expect(tree!.root.findByType('view' as never).props.style).toEqual({ width: 12, height: 12 });
  });

  test('draws the spinner while tool motion is on', () => {
    act(() => {
      tree = create(React.createElement(RunningLoader, { size: 12 }));
    });
    expect(types()).toContain('lottie');
  });
});
