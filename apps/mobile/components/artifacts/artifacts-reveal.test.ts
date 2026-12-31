/**
 * Unit tests for Workstream 3 motion math:
 * - `computeFlipFrame` (card-to-fullscreen FLIP transform + fallback geometry)
 * - `computeCollapsibleHeaderProgress` (scroll-collapsing large header & Reduce Motion)
 */
import { describe, expect, mock, test } from 'bun:test';
import { computeFlipFrame } from '@/stores/artifact-viewer-store';

const noop = () => null;

// Provide a pure linear `interpolate` + `Extrapolation.CLAMP` matching Reanimated
// so `computeCollapsibleHeaderProgress` runs its real production logic under Bun.
function interpolate(
  value: number,
  input: readonly [number, number],
  output: readonly [number, number],
  extrapolation?: string
) {
  const [inMin, inMax] = input;
  const [outMin, outMax] = output;
  const span = inMax - inMin;
  let ratio = span === 0 ? 0 : (value - inMin) / span;
  if (extrapolation === 'clamp') {
    ratio = Math.max(0, Math.min(1, ratio));
  }
  return outMin + (outMax - outMin) * ratio;
}

mock.module('react-native', () => ({
  StyleSheet: { absoluteFill: {}, create: <T,>(styles: T) => styles },
  View: noop,
  Platform: { OS: 'ios' },
}));
mock.module('expo-linear-gradient', () => ({ LinearGradient: noop }));
mock.module('react-native-reanimated', () => ({
  default: { View: noop },
  Extrapolation: { CLAMP: 'clamp' },
  interpolate,
  useAnimatedScrollHandler: () => noop,
  useAnimatedStyle: () => ({}),
  useReducedMotion: () => false,
  useSharedValue: <T,>(v: T) => ({ value: v }),
}));
mock.module('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 59, bottom: 34, left: 0, right: 0 }),
}));
mock.module('@/components/kortix/back-button', () => ({ BackButton: noop }));
mock.module('@/components/kortix/header-button', () => ({
  HEADER_BUTTON_PT: 44,
  MENU_ICON_SIZE: 22,
  HEADER_BUTTON_SIZE: 'icon-lg',
  HEADER_ICON_SIZE: 22,
}));
mock.module('@/components/kortix/liquid-glass', () => ({
  GlassButtons: noop,
  GlassGroup: noop,
  useLiquidGlassAvailable: () => false,
}));
mock.module('@/components/kortix/menu-button', () => ({ MenuButton: noop }));
mock.module('@/components/icons/menu-icon', () => ({ MenuIcon: noop }));
mock.module('@/components/ui/button', () => ({ Button: noop }));
mock.module('@/components/ui/icon', () => ({ Icon: noop }));
mock.module('@/components/ui/text', () => ({ Text: noop }));
mock.module('@/lib/icons', () => ({ CaretLeftIcon: noop, PlusIcon: noop }));
mock.module('@/lib/utils/theme', () => ({ withAlpha: (c: string) => c }));
mock.module('@/lib/utils/use-theme-palette', () => ({
  useThemePalette: () => ({ background: 'hsl(0 0% 100%)' }),
}));

const {
  COMPACT_TITLE_APPEAR_END,
  COMPACT_TITLE_APPEAR_START,
  HEADER_SCRIM_FADE_END,
  LARGE_TITLE_COLLAPSE_END,
  LARGE_TITLE_COLLAPSE_START,
  computeCollapsibleHeaderProgress,
} = await import('@/components/kortix/collapsible-large-header');

describe('computeFlipFrame', () => {
  const windowSize = { width: 400, height: 800 };

  test('maps progress 0 to exact source card bounds and progress 1 to full screen', () => {
    const sourceRect = { x: 20, y: 200, width: 360, height: 240 };

    const start = computeFlipFrame(sourceRect, windowSize, 0, 24);
    expect(start.translateX).toBeCloseTo(0, 6);
    expect(start.translateY).toBeCloseTo(-80, 6);
    expect(start.scaleX).toBeCloseTo(0.9, 6);
    expect(start.scaleY).toBeCloseTo(0.3, 6);
    expect(start.x).toBe(20);
    expect(start.y).toBe(200);
    expect(start.width).toBe(360);
    expect(start.height).toBe(240);
    expect(start.borderRadius).toBe(24);
    expect(start.backdropOpacity).toBe(0);

    const end = computeFlipFrame(sourceRect, windowSize, 1, 24);
    expect(end.translateX).toBeCloseTo(0, 6);
    expect(end.translateY).toBeCloseTo(0, 6);
    expect(end.scaleX).toBeCloseTo(1, 6);
    expect(end.scaleY).toBeCloseTo(1, 6);
    expect(end.x).toBe(0);
    expect(end.y).toBe(0);
    expect(end.width).toBe(400);
    expect(end.height).toBe(800);
    expect(end.borderRadius).toBe(0);
    expect(end.backdropOpacity).toBe(1);
  });

  test('interpolates off-center cards accurately at midpoint', () => {
    const sourceRect = { x: 40, y: 500, width: 160, height: 100 };
    // Start center = (120, 550), end center = (200, 400) -> delta = (-80, +150)
    const start = computeFlipFrame(sourceRect, windowSize, 0, 14);
    expect(start.translateX).toBeCloseTo(-80, 6);
    expect(start.translateY).toBeCloseTo(150, 6);
    expect(start.scaleX).toBeCloseTo(0.4, 6);
    expect(start.scaleY).toBeCloseTo(0.125, 6);

    const mid = computeFlipFrame(sourceRect, windowSize, 0.5, 14);
    expect(mid.translateX).toBeCloseTo(-40, 6);
    expect(mid.translateY).toBeCloseTo(75, 6);
    expect(mid.scaleX).toBeCloseTo(0.7, 6);
    expect(mid.scaleY).toBeCloseTo(0.5625, 6);
    expect(mid.borderRadius).toBeCloseTo(7, 6);
    expect(mid.backdropOpacity).toBeCloseTo(0.5, 6);
  });

  test('handles spring overshoot and negative values without invalid radius or scale', () => {
    const sourceRect = { x: 16, y: 120, width: 368, height: 220 };

    const under = computeFlipFrame(sourceRect, windowSize, -0.25, 24);
    expect(under.backdropOpacity).toBe(0);
    expect(under.borderRadius).toBe(24);
    expect(under.scaleX).toBeGreaterThanOrEqual(0.05);
    expect(under.scaleY).toBeGreaterThanOrEqual(0.05);

    const over = computeFlipFrame(sourceRect, windowSize, 1.08, 24);
    expect(over.backdropOpacity).toBe(1);
    expect(over.borderRadius).toBe(0);
    expect(over.scaleX).toBeLessThanOrEqual(1.05);
    expect(over.scaleY).toBeLessThanOrEqual(1.05);
  });

  test('uses gentle scale + translateY reveal when sourceRect is absent', () => {
    const start = computeFlipFrame(null, windowSize, 0, 20);
    expect(start.translateX).toBe(0);
    expect(start.translateY).toBe(20);
    expect(start.scaleX).toBeCloseTo(0.95, 6);
    expect(start.scaleY).toBeCloseTo(0.95, 6);
    expect(start.backdropOpacity).toBe(0);

    const end = computeFlipFrame(null, windowSize, 1, 20);
    expect(end.translateX).toBe(0);
    expect(end.translateY).toBe(0);
    expect(end.scaleX).toBe(1);
    expect(end.scaleY).toBe(1);
    expect(end.borderRadius).toBe(0);
    expect(end.backdropOpacity).toBe(1);
  });
});

describe('computeCollapsibleHeaderProgress', () => {
  test('keeps large title visible and compact title hidden at rest and on overscroll bounce', () => {
    for (const y of [-48, 0, LARGE_TITLE_COLLAPSE_START]) {
      const state = computeCollapsibleHeaderProgress(y, false);
      expect(state.largeOpacity).toBe(1);
      expect(state.compactOpacity).toBe(0);
      expect(state.compactTranslateY).toBe(6);
    }
    const atZero = computeCollapsibleHeaderProgress(0, false);
    expect(atZero.largeTranslateY).toBe(0);
    expect(atZero.scrimOpacity).toBe(0);
  });

  test('smoothly crossfades large title into compact bar title across scroll range', () => {
    const midY = (COMPACT_TITLE_APPEAR_START + LARGE_TITLE_COLLAPSE_END) / 2;
    const mid = computeCollapsibleHeaderProgress(midY, false);
    expect(mid.largeOpacity).toBeGreaterThan(0);
    expect(mid.largeOpacity).toBeLessThan(1);
    expect(mid.compactOpacity).toBeGreaterThan(0);
    expect(mid.compactOpacity).toBeLessThan(1);
    expect(mid.largeTranslateY).toBeLessThan(0);
    expect(mid.compactTranslateY).toBeGreaterThan(0);

    const atScrimEnd = computeCollapsibleHeaderProgress(HEADER_SCRIM_FADE_END, false);
    expect(atScrimEnd.scrimOpacity).toBe(1);

    const collapsed = computeCollapsibleHeaderProgress(COMPACT_TITLE_APPEAR_END + 40, false);
    expect(collapsed.largeOpacity).toBe(0);
    expect(collapsed.largeTranslateY).toBe(-6);
    expect(collapsed.compactOpacity).toBe(1);
    expect(collapsed.compactTranslateY).toBe(0);
    expect(collapsed.scrimOpacity).toBe(1);
  });

  test('suppresses vertical title translation under Reduce Motion while keeping opacity fade', () => {
    for (const y of [-20, 0, 30, 45, 100]) {
      const reduced = computeCollapsibleHeaderProgress(y, true);
      expect(reduced.largeTranslateY).toBe(0);
      expect(reduced.compactTranslateY).toBe(0);
    }
    expect(computeCollapsibleHeaderProgress(0, true).largeOpacity).toBe(1);
    expect(computeCollapsibleHeaderProgress(0, true).compactOpacity).toBe(0);
    expect(computeCollapsibleHeaderProgress(80, true).largeOpacity).toBe(0);
    expect(computeCollapsibleHeaderProgress(80, true).compactOpacity).toBe(1);
  });
});
