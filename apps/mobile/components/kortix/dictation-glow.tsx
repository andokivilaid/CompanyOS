/**
 * DictationGlow — light that rises from the composer card's bottom edge with
 * the voice while a dictation take records, the mobile counterpart of the web
 * composer's voice glow. Light tints of the ring blue (the brand accent:
 * mobile has no wallpaper to take colours from), shaded into white on light
 * and black on dark, widen and brighten with the newest microphone level, and
 * never rise past 90% of the card's height.
 *
 * It fills the card behind its content, clipped to the card's corners, and
 * takes no touches. Everything runs on the UI thread: `levels` is the shared
 * value `useDictation` writes, so the composer never re-renders per sample.
 * Reduced motion holds the glow still at a low level.
 */
import type * as SkiaModule from '@shopify/react-native-skia';
import { LinearGradient } from 'expo-linear-gradient';
import * as React from 'react';
import { Platform, StyleSheet, View, type LayoutChangeEvent } from 'react-native';
import Animated, {
  Easing,
  useAnimatedStyle,
  useDerivedValue,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { useReduceMotion } from '@/lib/ui/reduce-motion';

/**
 * Light tints of the ring blue (`--ring`, #0099ff), shaded toward the page: on
 * light they whiten into the card, on dark they deepen into black. Each lobe
 * runs core → mid → clear.
 */
// hex-allowlist: brand ring blue glow gradient stops
const PALETTE = {
  light: {
    wide: ['#b8e2ffcc', '#dff1ff80', '#ffffff00'],
    core: ['#8fd0ff', '#c9e9ff99', '#ffffff00'],
  },
  dark: {
    wide: ['#3aa9ff80', '#0d2a4266', '#00000000'],
    core: ['#a6dcff', '#4db8ff66', '#00000000'],
  },
} as const;
/** How long the glow takes to follow the voice; longer than the 80 ms sample, so it breathes, not flickers. */
const FOLLOW_MS = 180;
const FADE_MS = 320;
/** The glow rises at most this share of the card's height from its bottom edge. */
const MAX_REACH = 0.9;
/** Reduced motion: a still glow at this level. */
const STILL_LEVEL = 0.35;

type SkiaRuntime = typeof SkiaModule;
let cachedSkia: SkiaRuntime | null | undefined;

/**
 * Lazy-load Skia on non-Android platforms only so Android never requires
 * `@shopify/react-native-skia` (excluded from Android autolinking).
 */
function loadSkia(): SkiaRuntime | null {
  if (Platform.OS === 'android') return null;
  if (cachedSkia !== undefined) return cachedSkia;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('@shopify/react-native-skia') as Partial<SkiaRuntime> | null | undefined;
    cachedSkia =
      mod && mod.Canvas && mod.Circle && mod.Group && mod.RadialGradient && typeof mod.vec === 'function'
        ? (mod as SkiaRuntime)
        : null;
  } catch {
    cachedSkia = null;
  }
  return cachedSkia;
}

interface DictationGlowProps {
  levels: SharedValue<number[]>;
  /** Recording: the glow shows and follows the voice. Off, it fades out. */
  active: boolean;
  /** The card's corner radius, so the glow is clipped to the card. */
  radius: number;
  /** The colour scheme: tints whiten on light, deepen on dark. */
  dark: boolean;
}

/** Lightweight GPU-composited bottom-edge glow for Android (no Skia). */
function FallbackDictationGlow({ levels, active, radius, dark }: DictationGlowProps) {
  const reduceMotion = useReduceMotion();
  const level = useDerivedValue(() => {
    if (reduceMotion) return STILL_LEVEL;
    const history = levels.value;
    const latest = history[history.length - 1] ?? 0;
    return withTiming(latest, { duration: FOLLOW_MS, easing: Easing.out(Easing.quad) });
  });
  const presence = useDerivedValue(
    () => withTiming(active ? 1 : 0, { duration: FADE_MS, easing: Easing.out(Easing.cubic) }),
  );
  const glowStyle = useAnimatedStyle(() => ({
    opacity: presence.value * (0.45 + 0.55 * level.value),
  }));
  const colors = PALETTE[dark ? 'dark' : 'light'];

  return (
    <View
      pointerEvents="none"
      style={[StyleSheet.absoluteFill, { borderRadius: radius, overflow: 'hidden' }]}>
      <Animated.View style={[StyleSheet.absoluteFill, glowStyle]}>
        <LinearGradient
          colors={[colors.wide[2], colors.wide[1], colors.wide[0]]}
          start={{ x: 0.5, y: 0.1 }}
          end={{ x: 0.5, y: 1 }}
          style={StyleSheet.absoluteFill}
        />
      </Animated.View>
    </View>
  );
}

function SkiaDictationGlow({
  skia,
  levels,
  active,
  radius,
  dark,
}: DictationGlowProps & { skia: SkiaRuntime }) {
  const { Canvas, Circle, Group, RadialGradient, vec } = skia;
  const reduceMotion = useReduceMotion();
  const [size, setSize] = React.useState({ width: 0, height: 0 });
  const onLayout = (event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    setSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
  };

  const level = useDerivedValue(() => {
    if (reduceMotion) return STILL_LEVEL;
    const history = levels.value;
    const latest = history[history.length - 1] ?? 0;
    return withTiming(latest, { duration: FOLLOW_MS, easing: Easing.out(Easing.quad) });
  });
  const presence = useDerivedValue(
    () => withTiming(active ? 1 : 0, { duration: FADE_MS, easing: Easing.out(Easing.cubic) }),
  );

  const { width, height } = size;
  const colors = PALETTE[dark ? 'dark' : 'light'];
  // The lobes are circles on the bottom edge, stretched sideways to span the
  // card. Their radius is the glow's height, so it never passes MAX_REACH.
  const reach = height * MAX_REACH;
  const center = vec(width / 2, height);
  const stretch = reach > 0 ? (width * 0.5) / reach : 1;
  const wideRadius = useDerivedValue(() => reach * (0.7 + 0.3 * level.value));
  const coreRadius = useDerivedValue(() => reach * (0.4 + 0.45 * level.value));
  const wideOpacity = useDerivedValue(() => presence.value * (0.55 + 0.45 * level.value));
  const coreOpacity = useDerivedValue(() => presence.value * (0.3 + 0.6 * level.value));

  return (
    <View
      pointerEvents="none"
      onLayout={onLayout}
      style={[StyleSheet.absoluteFill, { borderRadius: radius, overflow: 'hidden' }]}>
      {width > 0 ? (
        <Canvas style={StyleSheet.absoluteFill}>
          <Group transform={[{ scaleX: stretch }]} origin={center}>
            <Group opacity={wideOpacity}>
              <Circle c={center} r={wideRadius}>
                <RadialGradient c={center} r={wideRadius} colors={[...colors.wide]} />
              </Circle>
            </Group>
            <Group opacity={coreOpacity}>
              <Circle c={center} r={coreRadius}>
                <RadialGradient c={center} r={coreRadius} colors={[...colors.core]} />
              </Circle>
            </Group>
          </Group>
        </Canvas>
      ) : null}
    </View>
  );
}

export function DictationGlow(props: DictationGlowProps) {
  const skia = Platform.OS === 'android' ? null : loadSkia();
  if (!skia) return <FallbackDictationGlow {...props} />;
  return <SkiaDictationGlow {...props} skia={skia} />;
}
