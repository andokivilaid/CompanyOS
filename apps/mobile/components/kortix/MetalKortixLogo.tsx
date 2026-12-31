/**
 * MetalKortixLogo — the Kortix symbol as a shader that answers the phone's
 * movement (Jay, 2026-09-21). Two styles (`lib/effects/logo-style`), one per
 * Paper shader ported to SkSL and drawn by Skia, so one code path serves iOS
 * and Android (Paper's own build is WebGL and cannot run in React Native):
 *  - `dither`: `lib/effects/dithering-sksl.ts`, the default. A lit sphere
 *    through the symbol's silhouette in Bayer-dithered cells.
 *  - `heatmap`: `lib/effects/heatmap-sksl.ts`. Dark is Paper's design exactly
 *    as exported (contour 1, inner glow 0.89, white and near-black,
 *    transparent back). Light is its own palette on the same shader, because
 *    Paper's white vanishes on a white page.
 *
 * A third style, liquid metal (Paper's LiquidMetal), shipped briefly on
 * 2026-09-22 and was removed the same day (Jay: keep only heatmap and
 * dither). `lib/effects/liquid-metal-sksl.ts` is gone; the mask texture it
 * shared with the dither (`assets/brand/kortix-liquid-metal.png`) stays,
 * because the dither still reads its alpha plane.
 *
 * Both styles read the same tilt (`useTiltMotion`): a move sweeps the
 * shader's time from Paper's rest frame, the direction of the move turns its
 * angle. A still phone shows the rest frame; nothing draws at rest.
 *
 * The layout box is `size` x `size`, the same as `KortixLogo`, which draws the
 * 30 x 25 symbol at full width, centred vertically; the shaders place the
 * symbol in that same box. The heatmap's canvas is larger and centred on the
 * box, for the halo baked into its texture. Until the texture and shader are
 * ready, or if the device cannot compile the shader, the flat `KortixLogo`
 * renders in the same box.
 *
 * Reduce Motion, an unfocused screen and a backgrounded app draw the rest
 * frame and unmount the IMU rotation sensor completely (0 Hz).
 *
 * **Switching `style` crossfades** (Jay, 2026-09-22): a change of style would
 * otherwise cut instantly, because each style is a different shader over a
 * different texture — there is no shared uniform to animate between them. The
 * exported `MetalKortixLogo` keeps the outgoing style mounted as
 * `SingleStyleLogo`, stacked under the incoming one, and fades one out while
 * the other fades in over `LOGO_STYLE_CROSSFADE_MS`; the outgoing layer then
 * unmounts. Both shaders draw for that one crossfade only.
 */
import * as React from 'react';
import { AppState, Platform, StyleSheet, View } from 'react-native';
import type * as SkiaModule from '@shopify/react-native-skia';
import { useIsFocused } from 'expo-router';
import Animated, {
  Easing,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { useReduceMotion } from '@/lib/ui/reduce-motion';
import { scheduleOnRN } from 'react-native-worklets';

import { KortixLogo } from '@/components/kortix/KortixLogo';
import type { TiltSensorDriver as TiltSensorDriverType } from '@/hooks/useTiltMotion';
import {
  DITHERING_PARAMS as D,
  DITHERING_REST_TIME,
  DITHERING_SKSL,
  DITHERING_SWEEP_SECONDS,
  type DitheringUniforms,
} from '@/lib/effects/dithering-sksl';
import {
  HEATMAP_REST_TIME,
  HEATMAP_SKSL,
  HEATMAP_SWEEP_SECONDS,
  PAPER_HEATMAP_PARAMS as P,
  type HeatmapUniforms,
} from '@/lib/effects/heatmap-sksl';
import { SYMBOL_ASPECT } from '@/lib/effects/mark-math';
import { LOGO_STYLE_COLORS, type LogoStyleId } from '@/lib/effects/logo-style';

type Tone = 'light' | 'dark';
type Rgba = [number, number, number, number];

// Paper's `colors[0]` (outline and streaks) and `colors[1]` (body) of the
// heatmap. Fixed brand-metal values, not themed UI surfaces. Dark is Paper's
// export. The shader maps low heat to transparent, so white vanishes on a
// white page and light is designed separately, not inverted.
// hex-allowlist: dark = white #FFFFFF and near-black #242424 (Paper's export); light = near-black #242424 and light gray #E6E6E6
const HEATMAP_PALETTE: Record<Tone, { first: Rgba; second: Rgba }> = {
  dark: { first: [1, 1, 1, 1], second: [0.141, 0.141, 0.141, 1] },
  light: { first: [0.141, 0.141, 0.141, 1], second: [0.9, 0.9, 0.9, 1] },
};
const TRANSPARENT: Rgba = [0, 0, 0, 0];

const HEATMAP_TEXTURE = require('@/assets/brand/kortix-heatmap.png');
const SYMBOL_TEXTURE = require('@/assets/brand/kortix-liquid-metal.png');

const SKSL: Record<LogoStyleId, string> = {
  heatmap: HEATMAP_SKSL,
  dither: DITHERING_SKSL,
};

type SkiaImage = NonNullable<ReturnType<typeof SkiaModule.useImage>>;
type SkiaEffect = NonNullable<ReturnType<typeof SkiaModule.Skia.RuntimeEffect.Make>>;

interface MetalLogoRuntime {
  skia: typeof SkiaModule;
  TiltSensorDriver: typeof TiltSensorDriverType;
  sampling: { filter: SkiaModule.FilterMode; mipmap: SkiaModule.MipmapMode };
}

let cachedRuntime: MetalLogoRuntime | null | undefined;

/**
 * Lazy-load Skia and the IMU tilt driver on non-Android platforms only so
 * Android never requires `@shopify/react-native-skia` or boots the 25 Hz IMU.
 */
function loadMetalLogoRuntime(): MetalLogoRuntime | null {
  if (Platform.OS === 'android') return null;
  if (cachedRuntime !== undefined) return cachedRuntime;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const skia = require('@shopify/react-native-skia') as typeof SkiaModule;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { TiltSensorDriver } = require('@/hooks/useTiltMotion') as typeof import('@/hooks/useTiltMotion');
    if (!skia?.Canvas || !skia?.Skia?.RuntimeEffect?.Make || !skia?.useImage) {
      cachedRuntime = null;
      return null;
    }
    cachedRuntime = {
      skia,
      TiltSensorDriver,
      sampling: { filter: skia.FilterMode.Linear, mipmap: skia.MipmapMode.None },
    };
  } catch {
    cachedRuntime = null;
  }
  return cachedRuntime;
}

/**
 * Module-scope cache of compiled `Skia.RuntimeEffect` instances keyed by
 * `LogoStyleId`. SkSL runtime effects are immutable; keeping the compiled
 * shaders warm avoids recompiling + disposing the fragment shader on every
 * navigation and eliminates the flat-logo flash on re-entry.
 */
const EFFECT_CACHE = new Map<LogoStyleId, SkiaEffect | null>();

function getCompiledEffect(skia: typeof SkiaModule, style: LogoStyleId): SkiaEffect | null {
  if (EFFECT_CACHE.has(style)) return EFFECT_CACHE.get(style) ?? null;
  const made = skia.Skia.RuntimeEffect.Make(SKSL[style]);
  if (!made && __DEV__) console.warn(`MetalKortixLogo: the ${style} shader did not compile`);
  EFFECT_CACHE.set(style, made ?? null);
  return made ?? null;
}

const CROSSFADE_EASING = Easing.bezier(0.23, 1, 0.32, 1);

interface MetalKortixLogoProps {
  /** Side of the layout box, in points. Same meaning as `KortixLogo.size`. */
  size: number;
  tone: Tone;
  style: LogoStyleId;
  /**
   * The user's colours (`logoPaletteColors`, `lib/effects/logo-palette`) for
   * the heatmap in place of its default metal for `tone`. Null: the default.
   */
  palette?: { first: Rgba; second: Rgba } | null;
  /** The dither's cell colour (`logoFrontColor`). Null: the default for `tone`. */
  front?: Rgba | null;
}

/** How long a style switch takes to crossfade. */
const LOGO_STYLE_CROSSFADE_MS = 260;

export function MetalKortixLogo(props: MetalKortixLogoProps) {
  const runtime = Platform.OS === 'android' ? null : loadMetalLogoRuntime();
  if (!runtime) return <KortixLogo size={props.size} color={props.tone} />;
  return <SkiaMetalKortixLogo {...props} runtime={runtime} />;
}

function SkiaMetalKortixLogo({ runtime, ...props }: MetalKortixLogoProps & { runtime: MetalLogoRuntime }) {
  const { size, tone, style, palette, front } = props;
  const reduceMotion = useReduceMotion();
  const [previous, setPrevious] = React.useState<{ style: LogoStyleId; props: MetalKortixLogoProps } | null>(null);
  const fade = useSharedValue(1);
  // Plain refs, not state: they only feed the plain-JS comparison below, and
  // updating them must never itself trigger a render.
  const lastStyleRef = React.useRef(style);
  const lastPropsRef = React.useRef(props);

  React.useEffect(() => {
    const currentProps: MetalKortixLogoProps = { size, tone, style, palette, front };
    if (style !== lastStyleRef.current) {
      if (reduceMotion) {
        setPrevious(null);
        fade.value = 1;
      } else {
        setPrevious({ style: lastStyleRef.current, props: lastPropsRef.current });
        fade.value = 0;
        fade.value = withTiming(1, { duration: LOGO_STYLE_CROSSFADE_MS, easing: CROSSFADE_EASING }, (finished) => {
          if (finished) scheduleOnRN(setPrevious, null);
        });
      }
    }
    lastStyleRef.current = style;
    lastPropsRef.current = currentProps;
  }, [size, tone, style, palette, front, fade, reduceMotion]);

  const topStyle = useAnimatedStyle(() => ({ opacity: fade.value }));
  const bottomStyle = useAnimatedStyle(() => ({ opacity: 1 - fade.value }));

  if (!previous) return <SingleStyleLogo {...props} runtime={runtime} />;

  return (
    <View style={{ width: size, height: size, flexShrink: 0 }} pointerEvents="none">
      <Animated.View style={[StyleSheet.absoluteFill, bottomStyle]} pointerEvents="none">
        <SingleStyleLogo {...previous.props} style={previous.style} runtime={runtime} />
      </Animated.View>
      <Animated.View style={[StyleSheet.absoluteFill, topStyle]} pointerEvents="none">
        <SingleStyleLogo {...props} runtime={runtime} />
      </Animated.View>
    </View>
  );
}

/** The single shader for one style, with the flat fallback while its texture loads. */
function SingleStyleLogo({ size, tone, style, palette, front, runtime }: MetalKortixLogoProps & { runtime: MetalLogoRuntime }) {
  const image = runtime.skia.useImage(style === 'heatmap' ? HEATMAP_TEXTURE : SYMBOL_TEXTURE);
  const effect = React.useMemo(() => getCompiledEffect(runtime.skia, style), [runtime.skia, style]);

  if (!image || !effect) return <KortixLogo size={size} color={tone} />;

  return (
    <ShaderLogo
      size={size}
      tone={tone}
      style={style}
      palette={palette}
      front={front}
      image={image}
      effect={effect}
      runtime={runtime}
    />
  );
}

/** The texture and shader are ready: mount the IMU driver only while running and draw the chosen style. */
function ShaderLogo({
  size,
  tone,
  style,
  palette,
  front,
  image,
  effect,
  runtime,
}: MetalKortixLogoProps & { image: SkiaImage; effect: SkiaEffect; runtime: MetalLogoRuntime }) {
  const reduceMotion = useReduceMotion();
  const isFocused = useIsFocused();
  const appActive = useAppActive();
  const running = isFocused && appActive && !reduceMotion;
  const sweep = useSharedValue(0);
  const angle = useSharedValue(0);
  const { TiltSensorDriver } = runtime;

  const shared = { size, tone, image, effect, sweep, angle, runtime };
  return (
    <>
      {running ? <TiltSensorDriver sweep={sweep} angle={angle} /> : null}
      {style === 'heatmap' ? <HeatmapCanvas {...shared} palette={palette} /> : <DitherCanvas {...shared} front={front} />}
    </>
  );
}

type CanvasProps = {
  size: number;
  tone: Tone;
  image: SkiaImage;
  effect: SkiaEffect;
  sweep: SharedValue<number>;
  angle: SharedValue<number>;
  runtime: MetalLogoRuntime;
};

/** The symbol's 30 x 25 box inside the square layout box: full width, centred. */
function symbolBox(size: number): Rgba {
  const height = size / SYMBOL_ASPECT;
  return [0, (size - height) / 2, size, height];
}

function HeatmapCanvas({
  size,
  tone,
  palette,
  image,
  effect,
  sweep,
  angle,
  runtime,
}: CanvasProps & { palette?: { first: Rgba; second: Rgba } | null }) {
  const canvasSize = size / P.scale;
  const colors = palette ?? HEATMAP_PALETTE[tone];
  // Plain numbers, so the worklet below captures no Skia object.
  const imageWidth = image.width();
  const imageHeight = image.height();

  const uniforms = useDerivedValue<HeatmapUniforms>(() => ({
    u_resolution: [canvasSize, canvasSize],
    u_imageSize: [imageWidth, imageHeight],
    u_time: HEATMAP_REST_TIME + sweep.value * HEATMAP_SWEEP_SECONDS,
    u_scale: P.scale,
    u_angle: P.angle + angle.value,
    u_contour: P.contour,
    u_innerGlow: P.innerGlow,
    u_outerGlow: P.outerGlow,
    u_noise: P.noise,
    u_color0: colors.first,
    u_color1: colors.second,
    u_colorBack: TRANSPARENT,
  }));

  const offset = -(canvasSize - size) / 2;
  return (
    <ShaderBox
      size={size}
      canvasSize={canvasSize}
      offset={offset}
      image={image}
      effect={effect}
      uniforms={uniforms}
      runtime={runtime}
    />
  );
}

function DitherCanvas({
  size,
  tone,
  front,
  image,
  effect,
  sweep,
  angle,
  runtime,
}: CanvasProps & { front?: Rgba | null }) {
  // Memoized: a new array in the worklet's closure would rebuild the uniforms mapper.
  const box = React.useMemo(() => symbolBox(size), [size]);
  const colorFront: Rgba = React.useMemo(() => front ?? LOGO_STYLE_COLORS[tone].dither.front, [front, tone]);
  const imageWidth = image.width();
  const imageHeight = image.height();

  const uniforms = useDerivedValue<DitheringUniforms>(() => ({
    u_imageSize: [imageWidth, imageHeight],
    u_imageBox: box,
    u_resolution: [size, size],
    u_time: DITHERING_REST_TIME + sweep.value * DITHERING_SWEEP_SECONDS,
    u_scale: D.scale,
    u_rotation: D.rotation + angle.value,
    u_pxSize: D.size,
    u_colorBack: TRANSPARENT,
    u_colorFront: colorFront,
    u_shape: D.shape,
    u_type: D.type,
  }));

  return (
    <ShaderBox
      size={size}
      canvasSize={size}
      offset={0}
      image={image}
      effect={effect}
      uniforms={uniforms}
      runtime={runtime}
    />
  );
}

/** The `size` layout box with a `canvasSize` canvas centred on it, filled by `effect` over the texture. */
function ShaderBox<U extends HeatmapUniforms | DitheringUniforms>({
  size,
  canvasSize,
  offset,
  image,
  effect,
  uniforms,
  runtime,
}: {
  size: number;
  canvasSize: number;
  offset: number;
  image: CanvasProps['image'];
  effect: CanvasProps['effect'];
  uniforms: SharedValue<U>;
  runtime: MetalLogoRuntime;
}) {
  const { Canvas, Fill, Shader, ImageShader } = runtime.skia;
  const imageWidth = image.width();
  const imageHeight = image.height();
  return (
    <View style={{ width: size, height: size, flexShrink: 0 }} pointerEvents="none">
      <Canvas style={{ position: 'absolute', left: offset, top: offset, width: canvasSize, height: canvasSize }}>
        <Fill>
          <Shader source={effect} uniforms={uniforms}>
            <ImageShader
              image={image}
              fit="fill"
              x={0}
              y={0}
              width={imageWidth}
              height={imageHeight}
              tx="clamp"
              ty="clamp"
              sampling={runtime.sampling}
            />
          </Shader>
        </Fill>
      </Canvas>
    </View>
  );
}

function useAppActive(): boolean {
  const [active, setActive] = React.useState(AppState.currentState === 'active');
  React.useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => setActive(s === 'active'));
    return () => sub.remove();
  }, []);
  return active;
}
