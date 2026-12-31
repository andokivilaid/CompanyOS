/**
 * DitherBand — the web sign-in page's blue dither (`AuthDitherBand` in
 * `apps/web/src/features/auth/kortix-auth-frame.tsx`) for the mobile welcome
 * screen: slow noise in light bands, drawn as 2pt dots, fading out from the
 * top edge. The formula and the fade are the web's.
 *
 * - iOS: one Skia runtime shader, 30 frames a second.
 * - Android: no Skia. The `kortix-dither-field` native view, off the main thread.
 * - Neither (Expo Go, an older binary): a soft gradient in the same blue.
 *
 * Reduce animation and `paused` hold one still frame.
 */
import * as React from 'react';
import { Platform, StyleSheet, View, processColor } from 'react-native';
import type * as SkiaModule from '@shopify/react-native-skia';
import { LinearGradient } from 'expo-linear-gradient';
import { useDerivedValue, useFrameCallback, useSharedValue } from 'react-native-reanimated';

import { NativeDitherField } from '@/modules/kortix-dither-field';
import { useReduceMotion } from '@/lib/ui/reduce-motion';
import { withAlpha } from '@/lib/utils/theme';

/** The web band: 326 tall, a 150 fade across the full width, an ellipse twice as deep. */
const BAND_HEIGHT = 326;
const BAND_FADE = 150;
/** The web field's own still frame. */
const STILL_TIME = 4;
const FRAME_MS = 33;

const SKSL = `
uniform float2 res;
uniform float t;
uniform float fade;
uniform float4 ink;

float hash(float2 p) { return fract(sin(dot(p, float2(127.1, 311.7))) * 43758.5453); }
float noise(float2 p) {
  float2 i = floor(p);
  float2 f = fract(p);
  float2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + float2(1.0, 0.0)), u.x),
    mix(hash(i + float2(0.0, 1.0)), hash(i + float2(1.0, 1.0)), u.x),
    u.y
  );
}
float fbm(float2 p) {
  float v = 0.0;
  float a = 0.5;
  for (int i = 0; i < 4; i++) {
    v += a * noise(p);
    p = p * 2.03 + float2(4.1, 1.7);
    a *= 0.5;
  }
  return v;
}
float bayer2(float2 a) { a = floor(a); return fract(a.x / 2.0 + a.y * a.y * 0.75); }
float bayer4(float2 a) { return bayer2(0.5 * a) * 0.25 + bayer2(a); }
float bayer8(float2 a) { return bayer4(0.5 * a) * 0.25 + bayer2(a); }

half4 main(float2 xy) {
  float2 cell = floor(float2(xy.x, res.y - xy.y) / 2.0);
  float2 p = cell * 2.0 / res.y;
  float s = t * 0.06;
  float2 surface = float2(p.x * 1.6 + s, p.y * 2.4);
  float flow = fbm(surface + float2(fbm(surface * 1.5 + s), 0.0));
  float bands = 0.5 + 0.5 * sin(p.y * 18.0 + flow * 8.0);
  float level = mix(0.35, 1.0, p.y) * mix(0.35, 1.0, bands) * mix(0.6, 1.0, flow);
  float band = clamp(1.0 - xy.y / fade, 0.0, 1.0);
  float2 reach = float2(xy.x / res.x * 2.0 - 1.0, xy.y / (fade * 2.0));
  float ellipse = clamp(1.0 - length(reach), 0.0, 1.0);
  float a = step(bayer8(cell) + 0.02, level) * 0.55 * (band + ellipse * (1.0 - band));
  return half4(half3(ink.rgb * a), half(a));
}
`;

type SkiaRuntime = typeof SkiaModule;
type SkiaEffect = NonNullable<ReturnType<SkiaRuntime['Skia']['RuntimeEffect']['Make']>>;

let loaded: { skia: SkiaRuntime; effect: SkiaEffect } | null | undefined;

function loadShader() {
  if (Platform.OS === 'android') return null;
  if (loaded !== undefined) return loaded;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const skia = require('@shopify/react-native-skia') as SkiaRuntime;
    const effect = skia.Skia.RuntimeEffect.Make(SKSL);
    loaded = effect ? { skia, effect } : null;
  } catch {
    loaded = null;
  }
  return loaded;
}

type DitherBandProps = {
  width: number;
  /** The status bar's height: the fade starts below it, as the web's starts below the browser. */
  topInset: number;
  /** A theme color (`hsl(H S% L%)`). */
  color: string;
  paused?: boolean;
};

export function DitherBand({ width, topInset, color, paused = false }: DitherBandProps) {
  const still = useReduceMotion();
  const height = BAND_HEIGHT + topInset;
  const fade = BAND_FADE + topInset;
  const shader = loadShader();

  return (
    <View
      style={[styles.band, { height }]}
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants">
      {shader ? (
        <ShaderField {...shader} width={width} height={height} fade={fade} color={color} still={still} paused={paused} />
      ) : NativeDitherField ? (
        <NativeDitherField
          style={StyleSheet.absoluteFill}
          ink={processColor(color) as number}
          band={fade}
          still={still || paused}
        />
      ) : (
        <LinearGradient
          colors={[withAlpha(color, 0.16), withAlpha(color, 0.04), withAlpha(color, 0)]}
          style={StyleSheet.absoluteFill}
        />
      )}
    </View>
  );
}

function ShaderField({
  skia,
  effect,
  width,
  height,
  fade,
  color,
  still,
  paused,
}: {
  skia: SkiaRuntime;
  effect: SkiaEffect;
  width: number;
  height: number;
  fade: number;
  color: string;
  still: boolean;
  paused: boolean;
}) {
  const { Canvas, Fill, Shader } = skia;
  // Skia's color parser needs commas, which `withAlpha` writes.
  const ink = React.useMemo(() => Array.from(skia.Skia.Color(withAlpha(color, 1))), [skia, color]);
  const time = useSharedValue(STILL_TIME);
  const drawn = useSharedValue(0);
  const frames = useFrameCallback(({ timestamp, timeSincePreviousFrame }) => {
    // Skip the frames between: the drift is slow, and each new time redraws the canvas.
    if (timestamp - drawn.value < FRAME_MS - 4) return;
    const step = drawn.value === 0 ? (timeSincePreviousFrame ?? 0) : timestamp - drawn.value;
    drawn.value = timestamp;
    // A return from the background continues, it does not jump.
    time.value += Math.min(step, 100) / 1000;
  }, false);
  const running = !still && !paused;
  React.useEffect(() => frames.setActive(running), [frames, running]);

  const uniforms = useDerivedValue(() => ({ res: [width, height], t: time.value, fade, ink }));
  return (
    <Canvas style={StyleSheet.absoluteFill}>
      <Fill>
        <Shader source={effect} uniforms={uniforms} />
      </Fill>
    </Canvas>
  );
}

const styles = StyleSheet.create({
  band: { position: 'absolute', top: 0, left: 0, right: 0, overflow: 'hidden' },
});
