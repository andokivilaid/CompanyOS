import { beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { storage } from '@/stores/in-memory-async-storage';

let mockColorScheme: 'light' | 'dark' = 'dark';

mock.module('expo-router/react-navigation', () => ({
  DefaultTheme: { dark: false, colors: {}, fonts: {} },
  DarkTheme: { dark: true, colors: {}, fonts: {} },
}));
mock.module('react-native', () => ({
  Appearance: {
    getColorScheme: () => mockColorScheme,
    addChangeListener: () => ({ remove: () => {} }),
  },
}));
mock.module('nativewind', () => ({
  useColorScheme: () => ({ colorScheme: mockColorScheme }),
  colorScheme: { set: () => {} },
}));
mock.module('@/lib/logger', () => ({
  log: { log: () => {}, warn: () => {}, error: () => {} },
}));

let ACCENT_TINT_OPTIONS: (typeof import('./accent-tint'))['ACCENT_TINT_OPTIONS'];
let resolveAccentTint: (typeof import('./accent-tint'))['resolveAccentTint'];
let parseAccentTint: (typeof import('./accent-tint'))['parseAccentTint'];
let useAccentTint: (typeof import('./accent-tint'))['useAccentTint'];
let useThemeStore: (typeof import('@/stores/theme-store'))['useThemeStore'];
let shouldHideSplash: (typeof import('@/lib/boot/splash-gate'))['shouldHideSplash'];
let THEME: (typeof import('@/lib/utils/theme'))['THEME'];
let toHexColor: (typeof import('@/lib/utils/theme'))['toHexColor'];

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ({ ACCENT_TINT_OPTIONS, resolveAccentTint, parseAccentTint, useAccentTint } = await import('./accent-tint'));
  ({ useThemeStore } = await import('@/stores/theme-store'));
  ({ shouldHideSplash } = await import('@/lib/boot/splash-gate'));
  ({ THEME, toHexColor } = await import('@/lib/utils/theme'));
});

const HEX_RE = /^#[0-9a-f]{6}$/i;

function hexToRgb(hex: string): [number, number, number] {
  expect(hex).toMatch(HEX_RE);
  const value = parseInt(hex.slice(1), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

/** WCAG 2.1 relative luminance for an sRGB `#rrggbb` color. */
function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((channel) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2.1 contrast ratio between two sRGB `#rrggbb` colors (1..21). */
function contrastRatio(a: string, b: string): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

describe('ACCENT_TINT_OPTIONS & parseAccentTint', () => {
  test('exposes the 8 canonical tint options in order', () => {
    expect(ACCENT_TINT_OPTIONS.map((o) => o.id)).toEqual([
      'default',
      'blue',
      'cyan',
      'green',
      'yellow',
      'orange',
      'pink',
      'purple',
    ]);
    expect(ACCENT_TINT_OPTIONS.map((o) => o.fallback)).toEqual([
      'Default',
      'Blue',
      'Cyan',
      'Green',
      'Yellow',
      'Orange',
      'Pink',
      'Purple',
    ]);
  });

  test('parseAccentTint falls back to default for missing or unknown values', () => {
    expect(parseAccentTint(null)).toBe('default');
    expect(parseAccentTint(undefined)).toBe('default');
    expect(parseAccentTint('neon-rainbow')).toBe('default');
    for (const option of ACCENT_TINT_OPTIONS) {
      expect(parseAccentTint(option.id)).toBe(option.id);
    }
  });
});

describe('resolveAccentTint — WCAG AA >= 4.5:1 contrast across every tint and theme', () => {
  for (const mode of ['light', 'dark'] as const) {
    const isDark = mode === 'dark';

    test(`${mode} mode: every (ctaFill, ctaOnFill) and (bubbleFill, bubbleText) pair clears 4.5:1`, () => {
      const report: string[] = [];
      for (const option of ACCENT_TINT_OPTIONS) {
        const resolved = resolveAccentTint(option.id, isDark);
        expect(resolved.id).toBe(option.id);
        expect(resolved.isCustom).toBe(option.id !== 'default');
        expect(resolved.selection).toMatch(HEX_RE);
        expect(resolved.swatch).toMatch(HEX_RE);

        const ctaRatio = contrastRatio(resolved.ctaFill, resolved.ctaOnFill);
        const bubbleRatio = contrastRatio(resolved.bubbleFill, resolved.bubbleText);
        report.push(
          `${mode}.${option.id}: cta=${resolved.ctaFill}/${resolved.ctaOnFill}(${ctaRatio.toFixed(2)}:1) bubble=${resolved.bubbleFill}/${resolved.bubbleText}(${bubbleRatio.toFixed(2)}:1)`
        );
        expect(ctaRatio).toBeGreaterThanOrEqual(4.5);
        expect(bubbleRatio).toBeGreaterThanOrEqual(4.5);
      }
      console.log(`[accent-tint.test] ${mode} WCAG ratios:\n  ${report.join('\n  ')}`);
    });
  }

  test('default tint maps directly to THEME tokens (OLED pure black/white in dark)', () => {
    const dark = resolveAccentTint('default', true);
    expect(dark.isCustom).toBe(false);
    expect(dark.ctaFill).toBe('#ffffff');
    expect(dark.ctaOnFill).toBe('#000000');
    expect(dark.bubbleFill).toBe(toHexColor(THEME.dark.secondary));
    expect(dark.bubbleText).toBe('#ffffff');
    expect(dark.selection).toBe('#0099ff');

    const light = resolveAccentTint('default', false);
    expect(light.isCustom).toBe(false);
    expect(light.ctaFill).toBe(toHexColor(THEME.light.primary));
    expect(light.ctaOnFill).toBe(toHexColor(THEME.light.primaryForeground));
    expect(light.bubbleFill).toBe(toHexColor(THEME.light.secondary));
    expect(light.bubbleText).toBe(toHexColor(THEME.light.foreground));
    expect(light.selection).toBe('#0099ff');
  });

  test('bright hues (yellow, cyan, dark green, orange) use dark ink on fill', () => {
    for (const id of ['yellow', 'cyan', 'orange'] as const) {
      expect(relativeLuminance(resolveAccentTint(id, false).ctaOnFill)).toBeLessThan(0.05);
      expect(relativeLuminance(resolveAccentTint(id, true).ctaOnFill)).toBeLessThan(0.05);
    }
    expect(relativeLuminance(resolveAccentTint('green', true).ctaOnFill)).toBeLessThan(0.05);
  });
});

describe('theme-store tint persistence & splash-gate sync', () => {
  test('initialize loads @theme_preference and @accent_tint in parallel before setting isLoaded', async () => {
    storage.clear();
    storage.set('@theme_preference', 'dark');
    storage.set('@accent_tint', 'purple');
    useThemeStore.setState({ preference: 'light', tint: 'default', isLoaded: false });

    await useThemeStore.getState().initialize();
    const state = useThemeStore.getState();
    expect(state.isLoaded).toBe(true);
    expect(state.preference).toBe('dark');
    expect(state.tint).toBe('purple');

    mockColorScheme = 'dark';
    let observed: ReturnType<typeof useAccentTint> | null = null;
    function Probe() {
      observed = useAccentTint();
      return null;
    }
    let tree: ReactTestRenderer | undefined;
    act(() => {
      tree = create(React.createElement(Probe));
    });
    expect(observed!.id).toBe('purple');
    expect(observed!.isCustom).toBe(true);
    expect(observed!.ctaFill).toBe(resolveAccentTint('purple', true).ctaFill);
    act(() => tree?.unmount());
  });

  test('setTint updates store state and persists @accent_tint', async () => {
    storage.clear();
    await useThemeStore.getState().setTint('cyan');
    expect(useThemeStore.getState().tint).toBe('cyan');
    expect(storage.get('@accent_tint')).toBe('cyan');
  });

  test('shouldHideSplash holds splash while themeLoaded is false and releases once true or timedOut', () => {
    const base = {
      splashHidden: false,
      timedOut: false,
      fontsReady: true,
      authLoading: false,
      authenticated: true,
      segment: 'projects',
      landingSettled: true,
    };
    expect(shouldHideSplash({ ...base, themeLoaded: false })).toBe(false);
    expect(shouldHideSplash({ ...base, themeLoaded: true })).toBe(true);
    expect(shouldHideSplash({ ...base, themeLoaded: false, timedOut: true })).toBe(true);
  });
});
