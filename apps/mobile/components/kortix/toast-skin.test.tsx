import { afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host =
  (name: string) =>
  ({ children, ...props }: HostProps) =>
    React.createElement(name, props, children);

mock.module('react-native', () => ({
  Platform: {
    OS: 'ios',
    Version: '26.0',
    select: (spec: Record<string, unknown>) => spec.ios ?? spec.default,
  },
  StyleSheet: { absoluteFill: {}, hairlineWidth: 1 },
  View: host('view'),
}));
mock.module('expo-router/react-navigation', () => ({
  DefaultTheme: { colors: {} },
  DarkTheme: { colors: {} },
}));
mock.module('nativewind', () => ({
  useColorScheme: () => ({ colorScheme: 'light' }),
}));
mock.module('react-native-svg', () => ({
  default: host('svg'),
  Defs: host('defs'),
  RadialGradient: host('radial-gradient'),
  Rect: host('rect'),
  Stop: host('stop'),
}));
mock.module('@/components/kortix/kortix-loader', () => ({ KortixLoader: host('loader') }));
mock.module('@/components/kortix/liquid-glass', () => ({
  LiquidGlass: host('liquid-glass'),
  useLiquidGlassAvailable: () => true,
}));
mock.module('@/components/ui/icon', () => ({ Icon: host('icon') }));
mock.module('@/lib/icons', () => ({
  CheckCircleIcon: host('check'),
  InfoIcon: host('info'),
  WarningCircleIcon: host('warning'),
  XCircleIcon: host('error'),
}));
mock.module('@/lib/ui/masked-view', () => ({
  loadMaskedView: () => null,
}));

let useToastSkin: typeof import('./toast').useToastSkin;
let tree: ReactTestRenderer | undefined;

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ({ useToastSkin } = await import('./toast'));
});

afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
});

describe('useToastSkin (iOS 26 FullWindowOverlay regression)', () => {
  test('renders an opaque card surface with no backgroundComponent even when Liquid Glass is available', () => {
    let skin: ReturnType<typeof useToastSkin> | undefined;
    function Probe() {
      skin = useToastSkin();
      return null;
    }
    act(() => {
      tree = create(<Probe />);
    });
    expect(skin?.toast.backgroundColor).not.toBe('transparent');
    expect(skin?.backgroundComponent).toBeUndefined();
  });
});
