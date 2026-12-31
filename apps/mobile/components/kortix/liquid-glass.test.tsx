/**
 * LiquidGlass / GlassButtons / GlassGroup / useLiquidGlassAvailable:
 * - Off glass (Android, iOS before 26): shared GlassButtons stays one row,
 *   unshared adds no wrapper, GlassGroup falls back to a plain View.
 * - On iOS 26: GlassView receives borderCurve: 'continuous', styleType,
 *   explicit radius (skipping onLayout), and translucent tintColor; GlassGroup
 *   wraps GlassContainer; non-icon pills render children INSIDE GlassView and
 *   strip shadow-sm; Reduce Transparency toggles glass off reactively.
 */
import { afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';
// @ts-ignore -- this app has no @types/react-test-renderer
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';

import { GlassButtonContext } from '@/components/kortix/glass-button-context';

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host = (name: string) => ({ children, ...props }: HostProps) => React.createElement(name, props, children);

const platform = { OS: 'android' as string, Version: 35 as string | number };
let hasNativeModule = false;
let reduceTransparencyInitial = false;
let reduceTransparencyListener: ((enabled: boolean) => void) | null = null;
let glassApiAvailable = true;
let liquidGlassAvailable = true;

mock.module('react-native', () => ({
  AccessibilityInfo: {
    isReduceTransparencyEnabled: () => Promise.resolve(reduceTransparencyInitial),
    addEventListener: (_event: string, listener: (enabled: boolean) => void) => {
      reduceTransparencyListener = listener;
      return {
        remove: () => {
          if (reduceTransparencyListener === listener) reduceTransparencyListener = null;
        },
      };
    },
  },
  Platform: {
    get OS() {
      return platform.OS;
    },
    get Version() {
      return platform.Version;
    },
    select: (map: Record<string, unknown>) => map[platform.OS] ?? map.default,
  },
  Pressable: host('pressable'),
  StyleSheet: { absoluteFill: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 } },
  View: host('view'),
}));
mock.module('expo', () => ({
  requireOptionalNativeModule: (name: string) => (name === 'ExpoGlassEffect' && hasNativeModule ? {} : null),
}));
mock.module('expo-glass-effect', () => ({
  GlassView: host('glass-view'),
  GlassContainer: host('glass-container'),
  isGlassEffectAPIAvailable: () => glassApiAvailable,
  isLiquidGlassAvailable: () => liquidGlassAvailable,
}));
mock.module('nativewind', () => ({ useColorScheme: () => ({ colorScheme: 'light' }) }));
mock.module('@/components/ui/text', () => ({
  TextClassContext: React.createContext<string | undefined>(undefined),
}));

type LiquidGlassMod = typeof import('./liquid-glass');

let offGlass: LiquidGlassMod;
let ios26: LiquidGlassMod;
beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  offGlass = await import('./liquid-glass');

  platform.OS = 'ios';
  platform.Version = '26.2';
  hasNativeModule = true;
  const ios26Spec: string = './liquid-glass?ios26';
  ios26 = (await import(ios26Spec)) as LiquidGlassMod;
});

let tree: ReactTestRenderer | undefined;
afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
  reduceTransparencyInitial = false;
  reduceTransparencyListener = null;
});

const render = (el: React.ReactElement) => {
  act(() => {
    tree = create(el);
  });
  return tree!;
};

function FakeButton({
  size,
  variant = 'default',
  className,
  children,
}: {
  size?: string;
  variant?: string;
  className?: string;
  children?: React.ReactNode;
}) {
  const glass = React.useContext(GlassButtonContext);
  return React.createElement('fake-button', { size, variant, className }, glass ? glass(children, size) : children);
}

describe('GlassButtons and GlassGroup without Liquid Glass', () => {
  test('a shared group renders its buttons in one row', () => {
    const { GlassButtons } = offGlass;
    const json = render(
      <GlassButtons shared>
        {React.createElement('button-a')}
        {React.createElement('button-b')}
      </GlassButtons>,
    ).toJSON() as unknown as { type: string; props: { style: { flexDirection: string } }; children: Array<{ type: string }> };
    expect(json.type).toBe('view');
    expect(json.props.style.flexDirection).toBe('row');
    expect(json.children.map((c) => c.type)).toEqual(['button-a', 'button-b']);
  });

  test('an unshared group adds no wrapper', () => {
    const { GlassButtons } = offGlass;
    const json = render(<GlassButtons>{React.createElement('button-a')}</GlassButtons>).toJSON() as { type: string };
    expect(json.type).toBe('button-a');
  });

  test('GlassGroup falls back to a plain View when glass is unavailable', () => {
    const { GlassGroup } = offGlass;
    const json = render(
      <GlassGroup spacing={12} style={{ flexDirection: 'row' }}>
        {React.createElement('child-a')}
      </GlassGroup>,
    ).toJSON() as unknown as { type: string; props: { style: { flexDirection: string } }; children: Array<{ type: string }> };
    expect(json.type).toBe('view');
    expect(json.props.style).toEqual({ flexDirection: 'row' });
    expect(json.children.map((c) => c.type)).toEqual(['child-a']);
  });
});

describe('iOS 26 Liquid Glass', () => {
  test('LiquidGlass passes styleType, borderCurve, explicit radius (no onLayout), and opaque tint', () => {
    const { LiquidGlass } = ios26;
    const rendered = render(
      <LiquidGlass radius={24} interactive={false} styleType="clear" tintColor="hsl(0 0% 12.2%)">
        {React.createElement('content')}
      </LiquidGlass>,
    );
    const gv = rendered.root.findByType('glass-view' as never);
    expect(gv.props.glassEffectStyle).toBe('clear');
    expect(gv.props.isInteractive).toBe(false);
    expect(gv.props.tintColor).toBe('#1f1f1f');
    expect(gv.props.onLayout).toBeUndefined();
    expect(gv.props.style[0]).toEqual({ borderRadius: 24, borderCurve: 'continuous' });
  });

  test('LiquidGlass preserves opaque hex tints without double-diluting dark-mode primary buttons', () => {
    const { LiquidGlass } = ios26;
    const rendered = render(
      <LiquidGlass radius={22} tintColor="#fdfeff">
        {React.createElement('content')}
      </LiquidGlass>,
    );
    const gv = rendered.root.findByType('glass-view' as never);
    expect(gv.props.tintColor).toBe('#fdfeff');
  });

  test('GlassGroup renders GlassContainer with spacing on iOS 26', () => {
    const { GlassGroup } = ios26;
    const rendered = render(
      <GlassGroup spacing={12} style={{ flexDirection: 'row' }}>
        {React.createElement('a')}
        {React.createElement('b')}
      </GlassGroup>,
    );
    const container = rendered.root.findByType('glass-container' as never);
    expect(container.props.spacing).toBe(12);
    expect(container.props.style).toEqual({ flexDirection: 'row' });
  });

  test('non-icon GlassButtons anchors GlassView via absoluteFill and layers pointerEvents-none children above it', () => {
    const { GlassButtons } = ios26;
    const rendered = render(
      <GlassButtons tintColor="#1d1f21" radius={22}>
        <FakeButton size="lg" variant="default" className="rounded-full">
          {React.createElement('icon-plus')}
          {React.createElement('label-text')}
        </FakeButton>
      </GlassButtons>,
    );
    const gv = rendered.root.findByType('glass-view' as never);
    expect(gv.props.tintColor).toBe('#1d1f21');
    expect(gv.props.style[0]).toEqual({ borderRadius: 22, borderCurve: 'continuous' });
    // GlassView fills the Pressable bounds directly without hardcoded negative margins or height.
    expect(gv.props.style[1]).toEqual({ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 });
    const overlay = rendered.root.findByType('view' as never);
    expect(overlay.props.pointerEvents).toBe('none');
    expect(overlay.props.style).toMatchObject({ flexDirection: 'row', flexShrink: 1, minWidth: 0 });
    const childTypes = (overlay.children as ReactTestInstance[]).map((c) => String(c.type));
    expect(childTypes).toEqual(['icon-plus', 'label-text']);
  });

  test('Button strips opaque fill and shadow inside GlassButtons even with omitted variant', async () => {
    const { Button } = await import('@/components/ui/button');
    const { GlassButtons } = ios26;
    const rendered = render(
      <GlassButtons tintColor="#fdfeff" radius={22}>
        <Button size="lg" className="rounded-full">
          {React.createElement('label-text')}
        </Button>
      </GlassButtons>,
    );
    const pressable = rendered.root.findByType('pressable' as never);
    const cls = String(pressable.props.className);
    expect(cls).toContain('bg-transparent');
    expect(cls).toContain('shadow-none');
    expect(cls).not.toContain('bg-primary');
    expect(cls).not.toContain('shadow-sm');
  });

  test('Button strips opaque fill and shadow inside shared GlassButtons too', async () => {
    const { Button } = await import('@/components/ui/button');
    const { GlassButtons } = ios26;
    const rendered = render(
      <GlassButtons shared radius={22}>
        <Button variant="secondary" size="icon-lg" className="rounded-full">
          {React.createElement('icon-a')}
        </Button>
      </GlassButtons>,
    );
    const pressable = rendered.root.findByType('pressable' as never);
    const cls = String(pressable.props.className);
    expect(cls).toContain('bg-transparent');
    expect(cls).toContain('shadow-none');
    expect(cls).not.toContain('bg-secondary');
    expect(cls).not.toContain('shadow-sm');
  });

  test('useLiquidGlassAvailable falls back to opaque surfaces when Reduce Transparency is enabled', () => {
    const { GlassGroup, LiquidGlass, useLiquidGlassAvailable } = ios26;
    let latest = false;
    function Probe() {
      latest = useLiquidGlassAvailable();
      return (
        <GlassGroup spacing={8}>
          <LiquidGlass radius={22}>{React.createElement('inner')}</LiquidGlass>
        </GlassGroup>
      );
    }

    const rendered = render(<Probe />);
    expect(latest).toBe(true);
    expect(rendered.root.findAllByType('glass-container' as never)).toHaveLength(1);
    expect(rendered.root.findAllByType('glass-view' as never)).toHaveLength(1);

    act(() => {
      reduceTransparencyListener?.(true);
    });
    expect(latest).toBe(false);
    expect(rendered.root.findAllByType('glass-container' as never)).toHaveLength(0);
    expect(rendered.root.findAllByType('glass-view' as never)).toHaveLength(0);
    expect(rendered.root.findAllByType('view' as never)).toHaveLength(1);

    act(() => {
      reduceTransparencyListener?.(false);
    });
    expect(latest).toBe(true);
    expect(rendered.root.findAllByType('glass-container' as never)).toHaveLength(1);
    expect(rendered.root.findAllByType('glass-view' as never)).toHaveLength(1);
  });
});

