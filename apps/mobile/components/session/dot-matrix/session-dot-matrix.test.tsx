/**
 * Verifies SessionDotMatrix's single-Canvas / single-Picture Skia render path:
 * - Zero per-dot <Animated.View> components and zero useAnimatedStyle worklets.
 * - Single <Canvas> + single <Picture> driven by one useFrameCallback and one
 *   useDerivedValue worklet.
 * - Exact dot coordinates, radii, masks, opacities, THEME hsl() normalization,
 *   translucent color alpha multiplication, Reduce Motion, LoopMotionContext,
 *   and Skia resource disposal.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import {
  DOT_MATRIX_CATALOG,
  dotMatrixLayout,
  dotMatrixTrack,
  sessionDotMatrixVariant,
  trackSampleIndex,
} from '@/lib/session/dot-matrix';

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host =
  (name: string) =>
  ({ children, ...props }: HostProps) =>
    React.createElement(name, props, children);

interface DrawnCircle {
  cx: number;
  cy: number;
  r: number;
  color: string;
  alpha: number;
  antiAlias: boolean;
}

interface RecordedPicture {
  bounds: { x: number; y: number; width: number; height: number };
  circles: DrawnCircle[];
  rectDisposed: boolean;
  paintDisposed: boolean;
  recorderDisposed: boolean;
}

function parseMockAlpha(color: string): number {
  const match = /(?:rgba|hsla)\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\s*\)/i.exec(color);
  if (match) return Number.parseFloat(match[1]!);
  return 1;
}

let recordedPictures: RecordedPicture[] = [];
let reducedMotion = false;
let animatedStyleCalls = 0;
let frameCallbackCalls = 0;
let derivedValueCalls = 0;
let lastFrameCallback: ((info: { timeSincePreviousFrame: number | null }) => void) | null = null;
let lastFrameActiveHistory: boolean[] = [];

const LoopMotionContext = React.createContext(true);

// Lightweight reactive SharedValue stub matching Reanimated's tracking so
// mutations to `track.value` / `sample.value` trigger `useDerivedValue`.
type Listener = () => void;
let activeTracker: Set<Set<Listener>> | null = null;

function createReactiveSharedValue<T>(initial: T): { value: T } {
  let current = initial;
  const listeners = new Set<Listener>();
  return {
    get value() {
      if (activeTracker) activeTracker.add(listeners);
      return current;
    },
    set value(next: T) {
      current = next;
      for (const listener of [...listeners]) listener();
    },
  };
}

mock.module('react-native', () => ({
  View: host('view'),
}));

mock.module('react-native-reanimated', () => ({
  default: { View: host('animated-view') },
  useAnimatedStyle: () => {
    animatedStyleCalls += 1;
    return {};
  },
  useReducedMotion: () => reducedMotion,
  useSharedValue: <T,>(initial: T) => {
    const ref = React.useRef<{ value: T } | null>(null);
    if (!ref.current) ref.current = createReactiveSharedValue(initial);
    return ref.current;
  },
  useFrameCallback: (
    cb: (info: { timeSincePreviousFrame: number | null }) => void,
    autostart = true,
  ) => {
    frameCallbackCalls += 1;
    lastFrameCallback = cb;
    const handle = React.useRef<{ setActive: (active: boolean) => void } | null>(null);
    if (!handle.current) {
      lastFrameActiveHistory.push(autostart);
      handle.current = {
        setActive: (active: boolean) => {
          lastFrameActiveHistory.push(active);
        },
      };
    }
    return handle.current;
  },
  useDerivedValue: <T,>(updater: () => T) => {
    derivedValueCalls += 1;
    const ref = React.useRef<{
      sv: { value: T };
      cleanup: (() => void) | null;
    } | null>(null);

    const evaluate = () => {
      const deps = new Set<Set<Listener>>();
      const prevTracker = activeTracker;
      activeTracker = deps;
      let next: T;
      try {
        next = updater();
      } finally {
        activeTracker = prevTracker;
      }
      if (!ref.current) {
        ref.current = { sv: createReactiveSharedValue(next), cleanup: null };
      } else {
        ref.current.sv.value = next;
      }
      ref.current.cleanup?.();
      const onChange = () => evaluate();
      for (const set of deps) set.add(onChange);
      ref.current.cleanup = () => {
        for (const set of deps) set.delete(onChange);
      };
    };

    evaluate();
    React.useEffect(() => () => ref.current?.cleanup?.(), []);
    return ref.current!.sv;
  },
}));

mock.module('@shopify/react-native-skia', () => ({
  Canvas: host('skia-canvas'),
  Picture: host('skia-picture'),
  Skia: {
    XYWHRect: (x: number, y: number, width: number, height: number) => {
      const rect = {
        x,
        y,
        width,
        height,
        _disposed: false,
        dispose: () => {
          rect._disposed = true;
        },
      };
      return rect;
    },
    Color: (color: string) => ({ raw: color, alpha: parseMockAlpha(color) }),
    Paint: () => {
      let antiAlias = false;
      let color = '';
      let alpha = 1;
      let disposed = false;
      return {
        setAntiAlias: (aa: boolean) => {
          antiAlias = aa;
        },
        setColor: (parsed: { raw: string; alpha: number }) => {
          color = parsed.raw;
          alpha = parsed.alpha;
        },
        getAlphaf: () => alpha,
        setAlphaf: (next: number) => {
          alpha = next;
        },
        dispose: () => {
          disposed = true;
        },
        _snapshot: () => ({ antiAlias, color, alpha, get disposed() { return disposed; } }),
      };
    },
    PictureRecorder: () => {
      let bounds = { x: 0, y: 0, width: 0, height: 0 };
      const circles: DrawnCircle[] = [];
      let lastRect: { _disposed?: boolean } | null = null;
      let lastPaintSnap: { disposed: boolean } | null = null;
      const record: RecordedPicture = {
        bounds,
        circles,
        rectDisposed: false,
        paintDisposed: false,
        recorderDisposed: false,
      };
      return {
        beginRecording: (rect: { x: number; y: number; width: number; height: number; _disposed?: boolean }) => {
          bounds = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
          record.bounds = bounds;
          lastRect = rect;
          return {
            drawCircle: (
              cx: number,
              cy: number,
              r: number,
              paint: { _snapshot: () => { antiAlias: boolean; color: string; alpha: number; disposed: boolean } },
            ) => {
              const snap = paint._snapshot();
              lastPaintSnap = snap;
              circles.push({ cx, cy, r, color: snap.color, alpha: snap.alpha, antiAlias: snap.antiAlias });
            },
          };
        },
        finishRecordingAsPicture: () => {
          record.paintDisposed = lastPaintSnap?.disposed ?? false;
          recordedPictures.push(record);
          return record;
        },
        dispose: () => {
          record.rectDisposed = lastRect?._disposed ?? false;
          record.recorderDisposed = true;
        },
      };
    },
  },
}));

mock.module('@/components/kortix/text-shimmer', () => ({
  LoopMotionContext,
}));

mock.module('@/components/session/tool/shared/styles', () => ({
  useTurnPalette: () => ({ mutedForeground: 'hsl(0 0% 40%)' }),
}));

let SessionDotMatrix: typeof import('./session-dot-matrix').SessionDotMatrix;
let normalizeSkiaColor: typeof import('./session-dot-matrix').normalizeSkiaColor;
let buildDotMatrixGeometry: typeof import('./session-dot-matrix').buildDotMatrixGeometry;
let recordDotMatrixPicture: typeof import('./session-dot-matrix').recordDotMatrixPicture;

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ({ SessionDotMatrix, normalizeSkiaColor, buildDotMatrixGeometry, recordDotMatrixPicture } = await import(
    './session-dot-matrix'
  ));
});

let tree: ReactTestRenderer | undefined;

beforeEach(() => {
  recordedPictures = [];
  reducedMotion = false;
  animatedStyleCalls = 0;
  frameCallbackCalls = 0;
  derivedValueCalls = 0;
  lastFrameCallback = null;
  lastFrameActiveHistory = [];
});

afterEach(() => {
  if (tree) act(() => tree?.unmount());
  tree = undefined;
});

describe('normalizeSkiaColor', () => {
  test('converts CSS Color 4 space-separated hsl/rgb tokens into comma form for Skia', () => {
    expect(normalizeSkiaColor('hsl(0 0% 40%)')).toBe('hsla(0, 0%, 40%, 1)');
    expect(normalizeSkiaColor('hsl(357.2 100% 45.3%)')).toBe('hsla(357.2, 100%, 45.3%, 1)');
    expect(normalizeSkiaColor('hsl(204 100% 50% / 0.5)')).toBe('hsla(204, 100%, 50%, 0.5)');
    expect(normalizeSkiaColor('hsl(204 100% 50% / 50%)')).toBe('hsla(204, 100%, 50%, 0.5)');
    expect(normalizeSkiaColor('rgb(255 128 0)')).toBe('rgba(255, 128, 0, 1)');
    expect(normalizeSkiaColor('rgb(255 128 0 / 0.4)')).toBe('rgba(255, 128, 0, 0.4)');
    expect(normalizeSkiaColor('rgb(255 128 0 / 40%)')).toBe('rgba(255, 128, 0, 0.4)');
  });

  test('passes Skia-native color strings through unchanged', () => {
    expect(normalizeSkiaColor('hsla(0, 0%, 40%, 0.7)')).toBe('hsla(0, 0%, 40%, 0.7)');
    expect(normalizeSkiaColor('rgba(10, 20, 30, 0.5)')).toBe('rgba(10, 20, 30, 0.5)');
    expect(normalizeSkiaColor('#ffffff')).toBe('#ffffff');
    expect(normalizeSkiaColor('gray')).toBe('gray');
  });
});

describe('SessionDotMatrix (Skia single-Canvas draw pass)', () => {
  test('renders a single Canvas + Picture with zero per-dot Animated.Views or useAnimatedStyle worklets', () => {
    act(() => {
      tree = create(React.createElement(SessionDotMatrix, { size: 14, style: { marginRight: 4 } }));
    });

    const canvases = tree!.root.findAllByType('skia-canvas' as never);
    const pictures = tree!.root.findAllByType('skia-picture' as never);
    const animatedViews = tree!.root.findAllByType('animated-view' as never);
    const views = tree!.root.findAllByType('view' as never);

    expect(canvases).toHaveLength(1);
    expect(pictures).toHaveLength(1);
    expect(animatedViews).toHaveLength(0);
    expect(views).toHaveLength(1);
    expect(animatedStyleCalls).toBe(0);
    expect(frameCallbackCalls).toBe(1);
    expect(derivedValueCalls).toBe(1);

    const container = views[0]!;
    expect(container.props.style).toEqual([{ width: 14, height: 14, flexShrink: 0 }, { marginRight: 4 }]);
    expect(container.props.accessibilityElementsHidden).toBe(true);
    expect(container.props.importantForAccessibility).toBe('no-hide-descendants');
    expect(canvases[0]!.props.style).toEqual({ width: 14, height: 14 });
    expect(canvases[0]!.props.pointerEvents).toBe('none');

    // Verify exact frame-0 dot geometry, normalized color, opacities, and disposal.
    const pic = recordedPictures[recordedPictures.length - 1]!;
    const expectedEntry = sessionDotMatrixVariant(undefined);
    const expectedFrame = expectedEntry.frame(0, false);
    expect(pic.bounds).toEqual({ x: 0, y: 0, width: 14, height: 14 });
    expect(pic.circles).toHaveLength(25);
    expect(pic.rectDisposed).toBe(true);
    expect(pic.paintDisposed).toBe(true);
    expect(pic.recorderDisposed).toBe(true);

    pic.circles.forEach((circle, index) => {
      const col = index % 5;
      const row = Math.floor(index / 5);
      expect(circle.cx).toBe(col * 3 + 1);
      expect(circle.cy).toBe(row * 3 + 1);
      expect(circle.r).toBe(1);
      expect(circle.antiAlias).toBe(true);
      expect(circle.color).toBe('hsla(0, 0%, 40%, 1)');
      expect(circle.alpha).toBeCloseTo(expectedFrame[index]!, 6);
    });
  });

  test('omits hidden cells for circular 5x5 glyphs and matches 3x3 geometry', () => {
    // ses_0000000000000002 -> catalog index 29 (circular family, 4 corners masked -> 21 visible dots)
    act(() => {
      tree = create(React.createElement(SessionDotMatrix, { sessionId: 'ses_0000000000000002', size: 14 }));
    });
    const circularEntry = sessionDotMatrixVariant('ses_0000000000000002');
    expect(circularEntry.family).toBe('circular');
    const circularPic = recordedPictures[recordedPictures.length - 1]!;
    expect(circularPic.bounds).toEqual({ x: 0, y: 0, width: 14, height: 14 });
    expect(circularPic.circles).toHaveLength(21);

    // ses_0000000000000001 -> catalog index 0 (dotm-3x3-2, 11px box, 3px dots, 1px gap)
    act(() => {
      tree!.update(React.createElement(SessionDotMatrix, { sessionId: 'ses_0000000000000001', size: 14 }));
    });
    const threeByThreePic = recordedPictures[recordedPictures.length - 1]!;
    expect(threeByThreePic.bounds).toEqual({ x: 0, y: 0, width: 11, height: 11 });
    expect(threeByThreePic.circles.length).toBeGreaterThan(0);
    expect(threeByThreePic.circles.length).toBeLessThanOrEqual(9);
    for (const circle of threeByThreePic.circles) {
      expect(circle.r).toBe(1.5);
    }
  });

  test('multiplies base color alpha by dot opacity for translucent colors', () => {
    act(() => {
      tree = create(
        React.createElement(SessionDotMatrix, {
          size: 14,
          color: 'rgba(255, 255, 255, 0.5)',
        }),
      );
    });
    const pic = recordedPictures[recordedPictures.length - 1]!;
    const expectedFrame = sessionDotMatrixVariant(undefined).frame(0, false);
    expect(pic.circles[0]!.color).toBe('rgba(255, 255, 255, 0.5)');
    expect(pic.circles[0]!.alpha).toBeCloseTo(0.5 * expectedFrame[0]!, 6);
  });

  test('advances sample via single useFrameCallback and updates Picture in one draw pass', () => {
    act(() => {
      tree = create(React.createElement(SessionDotMatrix, { size: 14 }));
    });
    const entry = sessionDotMatrixVariant(undefined);
    const track = dotMatrixTrack(entry, false);
    const elapsedMs = 300;
    const expectedSample = trackSampleIndex(track.periodMs, elapsedMs);
    expect(expectedSample).toBeGreaterThan(0);

    const beforeCount = recordedPictures.length;
    lastFrameCallback?.({ timeSincePreviousFrame: elapsedMs });
    expect(recordedPictures.length).toBe(beforeCount + 1);

    const nextPicture = recordedPictures[recordedPictures.length - 1]!;
    expect(nextPicture.circles).toHaveLength(25);
    nextPicture.circles.forEach((circle, index) => {
      expect(circle.alpha).toBeCloseTo(track.data[expectedSample * track.cells + index]!, 6);
    });
  });

  test('respects Reduce Motion and LoopMotionContext', () => {
    reducedMotion = true;
    act(() => {
      tree = create(React.createElement(SessionDotMatrix, { sessionId: 'ses_0000000000000001', size: 14 }));
    });
    expect(lastFrameActiveHistory[0]).toBe(false);
    const idleFrame = sessionDotMatrixVariant('ses_0000000000000001').frame(0, true);
    const pic = recordedPictures[recordedPictures.length - 1]!;
    // dotm-3x3-2 idle frame has one 0-opacity cell (row 0, col 2) which is skipped
    const nonZeroExpected = idleFrame.filter((v): v is number => v !== null && v > 0);
    expect(pic.circles).toHaveLength(nonZeroExpected.length);

    reducedMotion = false;
    lastFrameActiveHistory = [];
    act(() => {
      tree!.update(
        React.createElement(
          LoopMotionContext.Provider,
          { value: false },
          React.createElement(SessionDotMatrix, { sessionId: 'ses_0000000000000001', size: 14 }),
        ),
      );
    });
    expect(lastFrameActiveHistory[lastFrameActiveHistory.length - 1]).toBe(false);
  });

  test('skips drawing safely if track cell count lags behind geometry on a glyph switch', () => {
    const entry3 = DOT_MATRIX_CATALOG.find((v) => v.grid === 3)!;
    const entry5 = DOT_MATRIX_CATALOG.find((v) => v.grid === 5)!;
    const geom3 = buildDotMatrixGeometry(entry3, dotMatrixLayout(entry3, 14));
    const track5 = dotMatrixTrack(entry5, false);

    // Invoke via the component's mocked Skia runtime by requiring it directly.
    const { Skia } = require('@shopify/react-native-skia') as typeof import('@shopify/react-native-skia');
    const pic = recordDotMatrixPicture(Skia, track5, 0, geom3, 'hsla(0, 0%, 40%, 1)') as unknown as RecordedPicture;
    expect(pic.circles).toHaveLength(0);
    expect(pic.recorderDisposed).toBe(true);
  });
});
