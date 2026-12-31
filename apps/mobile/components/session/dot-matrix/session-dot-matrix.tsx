/**
 * SessionDotMatrix — the busy indicator's glyph.
 *
 * Mirrors apps/web `components/ui/dot-matrix/session-dot-matrix.tsx`: the
 * session id hashes (FNV-1a) onto one of 52 dot-matrix animations, so each
 * session keeps one glyph for its whole life, the same one web shows. No
 * session id → `dotm-square-14`.
 *
 * The animations are pure functions of elapsed time (`lib/session/dot-matrix`),
 * which cannot run as worklets (they close over Maps, Sets and helper
 * functions). So the JS thread samples the glyph once per mount into a track,
 * a single `useFrameCallback` on the UI thread advances a sample index, and a
 * single `useDerivedValue` worklet records all visible dots into one Skia
 * `SkPicture` rendered inside a single `<Canvas>`. No per-dot React components,
 * no per-dot `<Animated.View>`s, no per-dot `useAnimatedStyle` worklets, and
 * no per-frame JS work. Reduce Motion → web's idle frame, no loop.
 * `LoopMotionContext` false → the glyph holds its current frame.
 *
 * If Skia is unavailable in the current runtime (e.g. an unmocked unit test
 * environment), falls back to static `<View>` dots for the initial/idle frame.
 */

import { memo, useContext, useEffect, useMemo, useRef } from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';
import type { SkPicture } from '@shopify/react-native-skia';
import {
  useDerivedValue,
  useFrameCallback,
  useSharedValue,
} from 'react-native-reanimated';
import { useReduceMotion } from '@/lib/ui/reduce-motion';

import { LoopMotionContext } from '@/components/kortix/text-shimmer';
import { useTurnPalette } from '@/components/session/tool/shared/styles';
import {
  dotMatrixLayout,
  dotMatrixTrack,
  sessionDotMatrixVariant,
  trackSampleIndex,
  type DotMatrixLayout,
  type DotMatrixTrack,
  type DotMatrixVariant,
} from '@/lib/session/dot-matrix';

export interface SessionDotMatrixProps {
  /** Picks the glyph. Absent → `dotm-square-14`. */
  sessionId?: string;
  /** Box size in px (web `size`). The busy indicator passes 14. */
  size?: number;
  /** Dot colour. Default: `muted-foreground` (web `currentColor` in the muted row). */
  color?: string;
  style?: StyleProp<ViewStyle>;
}

export interface DotMatrixGeometry {
  /** Row-major cell indices of non-hidden dots. */
  indices: number[];
  /** Center X for each visible dot, aligned with `indices`. */
  cx: number[];
  /** Center Y for each visible dot, aligned with `indices`. */
  cy: number[];
  /** Dot radius (`dotSize / 2`). */
  radius: number;
  /** Dot diameter (`dotSize`). */
  dotSize: number;
  /** Total cells in the grid (`grid * grid`), used to guard track swaps. */
  expectedCells: number;
  /** Width and height of the matrix box in px. */
  span: number;
}

type SkiaModule = typeof import('@shopify/react-native-skia');
type SkiaApi = SkiaModule['Skia'];

interface SkiaRuntime {
  Canvas: SkiaModule['Canvas'];
  Picture: SkiaModule['Picture'];
  Skia: SkiaApi;
}

let skiaResolved = false;
let cachedSkia: SkiaRuntime | null = null;

function isAndroidRuntime(): boolean {
  try {
    // Loaded via `require` so tests that mock `react-native` without `Platform`
    // do not fail ESM named-export resolution.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Platform } = require('react-native') as { Platform?: { OS?: string } };
    return Platform?.OS === 'android';
  } catch {
    return false;
  }
}

function resolveSkia(): SkiaRuntime | null {
  // Never require Skia on Android (excluded from Android autolinking): use `FallbackDotMatrix`.
  if (isAndroidRuntime()) return null;
  if (skiaResolved) return cachedSkia;
  skiaResolved = true;
  try {
    const mod = require('@shopify/react-native-skia') as Partial<SkiaModule> | null | undefined;
    if (
      !mod ||
      !mod.Canvas ||
      !mod.Picture ||
      !mod.Skia ||
      typeof mod.Skia.PictureRecorder !== 'function' ||
      typeof mod.Skia.Paint !== 'function' ||
      typeof mod.Skia.Color !== 'function' ||
      typeof mod.Skia.XYWHRect !== 'function'
    ) {
      cachedSkia = null;
      return null;
    }
    cachedSkia = {
      Canvas: mod.Canvas,
      Picture: mod.Picture,
      Skia: mod.Skia,
    };
    return cachedSkia;
  } catch {
    cachedSkia = null;
    return null;
  }
}

const SPACE_HSL = /^hsla?\(\s*([+-]?[\d.]+(?:deg)?)\s+([\d.]+)%\s+([\d.]+)%(?:\s*\/\s*([\d.]+%?))?\s*\)$/i;
const SPACE_RGB = /^rgba?\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+%?))?\s*\)$/i;

function parseAlphaToken(raw: string | undefined): string {
  if (!raw) return '1';
  if (raw.endsWith('%')) {
    const pct = Number.parseFloat(raw.slice(0, -1));
    return Number.isFinite(pct) ? String(Math.max(0, Math.min(1, pct / 100))) : '1';
  }
  return raw;
}

/**
 * Converts CSS Color 4 space-separated `hsl(H S% L% [/ A])` and
 * `rgb(R G B [/ A])` strings into comma-separated `hsla(...)` / `rgba(...)`.
 * Skia's native CSSColorParser strips spaces and splits on commas, so THEME
 * tokens like `hsl(0 0% 40%)` parse as empty unless normalized.
 */
export function normalizeSkiaColor(color: string): string {
  const trimmed = color.trim();
  const hsl = SPACE_HSL.exec(trimmed);
  if (hsl) {
    const hue = hsl[1]!.replace(/deg$/i, '');
    return `hsla(${hue}, ${hsl[2]}%, ${hsl[3]}%, ${parseAlphaToken(hsl[4])})`;
  }
  const rgb = SPACE_RGB.exec(trimmed);
  if (rgb) {
    return `rgba(${rgb[1]}, ${rgb[2]}, ${rgb[3]}, ${parseAlphaToken(rgb[4])})`;
  }
  return trimmed;
}

/**
 * Precomputes visible cell indices and circle centers once per glyph/size so
 * the UI-thread Skia draw pass performs zero modulo/division per frame.
 */
export function buildDotMatrixGeometry(
  entry: DotMatrixVariant,
  layout: DotMatrixLayout,
): DotMatrixGeometry {
  // Hidden cells are a fixed mask per glyph (pinned by dot-matrix.test.ts),
  // so they are omitted from the draw list.
  const visible = entry.frame(0, true);
  const pitch = layout.track + layout.gap;
  const radius = layout.dotSize / 2;
  const indices: number[] = [];
  const cx: number[] = [];
  const cy: number[] = [];
  for (let index = 0; index < visible.length; index += 1) {
    if (visible[index] === null) continue;
    indices.push(index);
    cx.push((index % layout.grid) * pitch + radius);
    cy.push(Math.floor(index / layout.grid) * pitch + radius);
  }
  return {
    indices,
    cx,
    cy,
    radius,
    dotSize: layout.dotSize,
    expectedCells: layout.grid * layout.grid,
    span: layout.span,
  };
}

/** Records one frame of all visible dots into a single Skia `SkPicture`. */
export function recordDotMatrixPicture(
  skia: SkiaApi,
  track: DotMatrixTrack,
  sampleIndex: number,
  geometry: DotMatrixGeometry,
  skiaColor: string,
): SkPicture {
  'worklet';
  const recorder = skia.PictureRecorder();
  const bounds = skia.XYWHRect(0, 0, geometry.span, geometry.span);
  try {
    const canvas = recorder.beginRecording(bounds);
    const { data, cells } = track;
    // The table lags one frame behind a glyph change; skip rather than misindex.
    if (cells === geometry.expectedCells) {
      const paint = skia.Paint();
      try {
        paint.setAntiAlias(true);
        paint.setColor(skia.Color(skiaColor));
        const baseAlpha = paint.getAlphaf();
        const offset = sampleIndex * cells;
        const { indices, cx, cy, radius } = geometry;
        for (let i = 0; i < indices.length; i += 1) {
          const opacity = data[offset + indices[i]!] ?? 0;
          if (opacity <= 0) continue;
          paint.setAlphaf(baseAlpha * opacity);
          canvas.drawCircle(cx[i]!, cy[i]!, radius, paint);
        }
      } finally {
        paint.dispose?.();
      }
    }
    return recorder.finishRecordingAsPicture();
  } finally {
    bounds.dispose?.();
    recorder.dispose?.();
  }
}

function SkiaDotMatrix({
  skiaRuntime,
  built,
  geometry,
  looping,
  skiaColor,
  style,
}: {
  skiaRuntime: SkiaRuntime;
  built: DotMatrixTrack;
  geometry: DotMatrixGeometry;
  looping: boolean;
  skiaColor: string;
  style?: StyleProp<ViewStyle>;
}) {
  const { Canvas, Picture, Skia: skia } = skiaRuntime;
  const track = useSharedValue<DotMatrixTrack>(built);
  const sample = useSharedValue(0);
  const clock = useSharedValue(0);

  // The initial value covers the first render; hand the UI thread a new table
  // only when the glyph or Reduce Motion changes.
  const synced = useRef(built);
  useEffect(() => {
    if (synced.current === built) return;
    synced.current = built;
    track.value = built;
    sample.value = 0;
    clock.value = 0;
  }, [built, track, sample, clock]);

  const loop = useFrameCallback((info) => {
    'worklet';
    clock.value += info.timeSincePreviousFrame ?? 0;
    const next = trackSampleIndex(track.value.periodMs, clock.value);
    if (next !== sample.value) sample.value = next;
  }, looping);
  useEffect(() => {
    loop.setActive(looping);
  }, [loop, looping]);

  const picture = useDerivedValue(
    () => recordDotMatrixPicture(skia, track.value, sample.value, geometry, skiaColor),
    [skia, geometry, skiaColor],
  );

  return (
    <View
      style={[{ width: geometry.span, height: geometry.span, flexShrink: 0 }, style]}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <Canvas style={{ width: geometry.span, height: geometry.span }} pointerEvents="none">
        <Picture picture={picture} />
      </Canvas>
    </View>
  );
}

function FallbackDotMatrix({
  built,
  geometry,
  dotColor,
  style,
}: {
  built: DotMatrixTrack;
  geometry: DotMatrixGeometry;
  dotColor: string;
  style?: StyleProp<ViewStyle>;
}) {
  return (
    <View
      style={[{ width: geometry.span, height: geometry.span, flexShrink: 0 }, style]}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {geometry.indices.map((cellIndex, i) => (
        <View
          key={cellIndex}
          style={{
            position: 'absolute',
            left: geometry.cx[i]! - geometry.radius,
            top: geometry.cy[i]! - geometry.radius,
            width: geometry.dotSize,
            height: geometry.dotSize,
            borderRadius: geometry.radius,
            backgroundColor: dotColor,
            opacity: built.data[cellIndex] ?? 0,
          }}
        />
      ))}
    </View>
  );
}

function SessionDotMatrixImpl({ sessionId, size = 14, color, style }: SessionDotMatrixProps) {
  const palette = useTurnPalette();
  const still = useReduceMotion();
  const loopMotion = useContext(LoopMotionContext);
  const looping = !still && loopMotion;
  const entry = useMemo(() => sessionDotMatrixVariant(sessionId), [sessionId]);
  const layout = dotMatrixLayout(entry, size);
  const geometry = useMemo(
    () => buildDotMatrixGeometry(entry, layout),
    [entry, layout.grid, layout.span, layout.dotSize, layout.gap, layout.track],
  );
  const built = useMemo(() => dotMatrixTrack(entry, still), [entry, still]);
  const dotColor = color ?? palette.mutedForeground;
  const skiaColor = useMemo(() => normalizeSkiaColor(dotColor), [dotColor]);
  const skiaRuntime = resolveSkia();

  if (skiaRuntime) {
    return (
      <SkiaDotMatrix
        skiaRuntime={skiaRuntime}
        built={built}
        geometry={geometry}
        looping={looping}
        skiaColor={skiaColor}
        style={style}
      />
    );
  }

  return <FallbackDotMatrix built={built} geometry={geometry} dotColor={dotColor} style={style} />;
}

export const SessionDotMatrix = memo(SessionDotMatrixImpl);
SessionDotMatrix.displayName = 'SessionDotMatrix';
