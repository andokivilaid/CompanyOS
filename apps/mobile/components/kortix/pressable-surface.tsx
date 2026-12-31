/**
 * A `Pressable` whose style depends on the pressed state, with zero React
 * re-renders on `onPressIn` / `onPressOut`.
 *
 * NativeWind's css-interop wraps React Native's `Pressable` and drops a
 * function `style` (`style={({ pressed }) => …}`) on device — with every
 * layout rule inside it. Instead of calling `useState(false)` on every press
 * (which re-rendered each surface and its subtree twice per tap across ~25
 * components), we evaluate the rest and pressed style objects once per render
 * and drive only the pressed delta on the UI thread via Reanimated
 * (`SharedValue` + `useAnimatedStyle`), plus native `android_ripple` on
 * Android.
 */
import * as React from 'react';
import {
  Platform,
  Pressable,
  StyleSheet,
  type PressableProps,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import Animated, {
  Easing,
  interpolateColor,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { useReduceMotion } from '@/lib/ui/reduce-motion';

import { withAlpha } from '@/lib/utils/theme';

interface PressableSurfaceProps extends Omit<PressableProps, 'style'> {
  style: (state: { pressed: boolean }) => StyleProp<ViewStyle>;
  /**
   * Optional UI-thread press scale (e.g. `0.98` for interactive cards).
   * Defaults to `1` so full-width rows stay anchored unless opted in.
   */
  pressScale?: number;
}

const EMPTY_STYLE: ViewStyle = {};
const IDENTITY_TRANSFORM: NonNullable<ViewStyle['transform']> = [{ scale: 1 }];
const DEFAULT_ANDROID_RIPPLE = { borderless: false, foreground: true } as const;
const PRESS_EASING = Easing.bezier(0.23, 1, 0.32, 1);
const PRESS_IN_CONFIG = { duration: 110, easing: PRESS_EASING };
const PRESS_OUT_CONFIG = { duration: 150, easing: PRESS_EASING };
const ROUNDED_CLASS_RE = /(?:^|\s)rounded(?:-[^\s]+)?(?=\s|$)/;
const ROUNDED_NONE_RE = /(?:^|\s)rounded-none(?=\s|$)/;

function isRoundedSurface(style: ViewStyle, className?: string): boolean {
  if (
    (typeof style.borderRadius === 'number' && style.borderRadius > 0) ||
    (typeof style.borderTopLeftRadius === 'number' && style.borderTopLeftRadius > 0) ||
    (typeof style.borderTopRightRadius === 'number' && style.borderTopRightRadius > 0) ||
    (typeof style.borderBottomLeftRadius === 'number' && style.borderBottomLeftRadius > 0) ||
    (typeof style.borderBottomRightRadius === 'number' && style.borderBottomRightRadius > 0) ||
    (typeof style.borderStartStartRadius === 'number' && style.borderStartStartRadius > 0) ||
    (typeof style.borderStartEndRadius === 'number' && style.borderStartEndRadius > 0) ||
    (typeof style.borderEndStartRadius === 'number' && style.borderEndStartRadius > 0) ||
    (typeof style.borderEndEndRadius === 'number' && style.borderEndEndRadius > 0)
  ) {
    return true;
  }
  return typeof className === 'string' && ROUNDED_CLASS_RE.test(className) && !ROUNDED_NONE_RE.test(className);
}

const useAndroidSurfaceRipple = (() => {
  if (Platform.OS !== 'android') {
    return () => undefined;
  }
  try {
    const { useColorScheme } = require('nativewind') as typeof import('nativewind');
    const { THEME } = require('@/lib/utils/theme') as typeof import('@/lib/utils/theme');
    const lightRipple = THEME?.light?.foreground
      ? ({ color: withAlpha(THEME.light.foreground, 0.1), borderless: false, foreground: true } as const)
      : DEFAULT_ANDROID_RIPPLE;
    const darkRipple = THEME?.dark?.foreground
      ? ({ color: withAlpha(THEME.dark.foreground, 0.1), borderless: false, foreground: true } as const)
      : DEFAULT_ANDROID_RIPPLE;
    return (disabled?: boolean | null) => {
      const { colorScheme } = useColorScheme();
      if (disabled) return undefined;
      return colorScheme === 'dark' ? darkRipple : lightRipple;
    };
  } catch {
    return (disabled?: boolean | null) => (disabled ? undefined : DEFAULT_ANDROID_RIPPLE);
  }
})();

// Forward ref into JSX `<Pressable>` so NativeWind's css-interop compiles
// `className` cleanly on the inner Pressable while Reanimated strips and drives
// `animatedDelta` directly on the native view ref.
const InteropPressable = React.forwardRef<React.ComponentRef<typeof Pressable>, PressableProps>(
  function InteropPressable(props, ref) {
    return <Pressable ref={ref} {...props} />;
  },
);

const AnimatedPressable =
  typeof Animated?.createAnimatedComponent === 'function'
    ? Animated.createAnimatedComponent(InteropPressable)
    : null;

function flattenStyle(value: StyleProp<ViewStyle>): ViewStyle {
  if (!value) return EMPTY_STYLE;
  if (typeof StyleSheet?.flatten === 'function') {
    const flat = StyleSheet.flatten(value);
    if (flat && typeof flat === 'object' && !Array.isArray(flat)) return flat as ViewStyle;
  }
  if (Array.isArray(value)) {
    const merged: Record<string, unknown> = {};
    for (const item of value) {
      if (item && typeof item === 'object') Object.assign(merged, flattenStyle(item));
    }
    return merged as ViewStyle;
  }
  return typeof value === 'object' ? (value as ViewStyle) : EMPTY_STYLE;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return JSON.stringify(a) === JSON.stringify(b);
  }
  return false;
}

function computePressDelta(rest: ViewStyle, pressed: ViewStyle): {
  hasDelta: boolean;
  restDelta: ViewStyle;
  pressedDelta: ViewStyle;
} {
  const keys = new Set([...Object.keys(rest), ...Object.keys(pressed)]);
  const restDelta: Record<string, unknown> = {};
  const pressedDelta: Record<string, unknown> = {};
  let hasDelta = false;

  for (const key of keys) {
    const restVal = (rest as Record<string, unknown>)[key];
    const pressedVal = (pressed as Record<string, unknown>)[key];
    if (valuesEqual(restVal, pressedVal)) continue;
    hasDelta = true;
    if (key === 'opacity') {
      restDelta.opacity = restVal ?? 1;
      pressedDelta.opacity = pressedVal ?? 1;
    } else if (key === 'transform') {
      restDelta.transform = restVal ?? IDENTITY_TRANSFORM;
      pressedDelta.transform = pressedVal ?? IDENTITY_TRANSFORM;
    } else if (key === 'backgroundColor') {
      restDelta.backgroundColor = restVal ?? 'transparent';
      pressedDelta.backgroundColor = pressedVal ?? 'transparent';
    } else {
      restDelta[key] = restVal;
      pressedDelta[key] = pressedVal;
    }
  }

  return {
    hasDelta,
    restDelta: restDelta as ViewStyle,
    pressedDelta: pressedDelta as ViewStyle,
  };
}

const COMMA_HSL_RE = /^hsl\(\s*([\d.]+)\s*,\s*([\d.]+)%\s*,\s*([\d.]+)%\s*\)$/i;
const SPACE_HSL_RE = /^hsl\(\s*[\d.]+\s+[\d.]+%\s+[\d.]+%\s*\)$/i;
const COMMA_HSLA_RE = /^hsla\(\s*([\d.]+)\s*,\s*([\d.]+)%\s*,\s*([\d.]+)%\s*,\s*[\d.]+\s*\)$/i;
const RGB_RE = /^rgb\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*\)$/i;
const RGBA_RE = /^rgba\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*[\d.]+\s*\)$/i;
const HEX3_RE = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i;
const HEX6_RE = /^#([0-9a-f]{6})$/i;
const HEX8_RE = /^#([0-9a-f]{6})[0-9a-f]{2}$/i;

function zeroAlphaColor(color: string): string {
  const trimmed = color.trim();
  if (SPACE_HSL_RE.test(trimmed)) return withAlpha(trimmed, 0);
  const commaHsl = COMMA_HSL_RE.exec(trimmed);
  if (commaHsl) return `hsla(${commaHsl[1]}, ${commaHsl[2]}%, ${commaHsl[3]}%, 0)`;
  const commaHsla = COMMA_HSLA_RE.exec(trimmed);
  if (commaHsla) return `hsla(${commaHsla[1]}, ${commaHsla[2]}%, ${commaHsla[3]}%, 0)`;
  const rgb = RGB_RE.exec(trimmed);
  if (rgb) return `rgba(${rgb[1]}, ${rgb[2]}, ${rgb[3]}, 0)`;
  const rgba = RGBA_RE.exec(trimmed);
  if (rgba) return `rgba(${rgba[1]}, ${rgba[2]}, ${rgba[3]}, 0)`;
  const hex3 = HEX3_RE.exec(trimmed);
  if (hex3) return `#${hex3[1]}${hex3[1]}${hex3[2]}${hex3[2]}${hex3[3]}${hex3[3]}00`;
  const hex6 = HEX6_RE.exec(trimmed);
  if (hex6) return `#${hex6[1]}00`;
  const hex8 = HEX8_RE.exec(trimmed);
  if (hex8) return `#${hex8[1]}00`;
  return 'transparent';
}

function resolveColorPair(restVal: unknown, pressedVal: unknown): [string, string] | null {
  if (typeof restVal !== 'string' || typeof pressedVal !== 'string') return null;
  if (restVal === 'transparent' && pressedVal !== 'transparent') {
    return [zeroAlphaColor(pressedVal), pressedVal];
  }
  if (pressedVal === 'transparent' && restVal !== 'transparent') {
    return [restVal, zeroAlphaColor(restVal)];
  }
  return [restVal, pressedVal];
}

function extractSimpleScale(transform: ViewStyle['transform']): number | null {
  if (!Array.isArray(transform) || transform.length !== 1) return null;
  const entry = transform[0] as Record<string, unknown>;
  return typeof entry?.scale === 'number' && Object.keys(entry).length === 1 ? entry.scale : null;
}

function flatStylesEqual(a: ViewStyle, b: ViewStyle): boolean {
  if (a === b) return true;
  const aRec = a as Record<string, unknown>;
  const bRec = b as Record<string, unknown>;
  const aKeys = Object.keys(aRec);
  const bKeys = Object.keys(bRec);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bRec, key)) return false;
    if (!valuesEqual(aRec[key], bRec[key])) return false;
  }
  return true;
}

function pairsEqual(a: [string, string] | null, b: [string, string] | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a[0] === b[0] && a[1] === b[1];
}

interface PressAnimConfig {
  hasDelta: boolean;
  restDelta: ViewStyle;
  pressedDelta: ViewStyle;
  hasOpacity: boolean;
  restOpacity: number;
  pressedOpacity: number;
  bgPair: [string, string] | null;
  borderPair: [string, string] | null;
  hasTransformDelta: boolean;
  restSimpleScale: number | null;
  pressedSimpleScale: number | null;
  baseTransform: ViewStyle['transform'] | null;
}

function animConfigsEqual(a: PressAnimConfig, b: PressAnimConfig): boolean {
  return (
    a.hasDelta === b.hasDelta &&
    a.hasOpacity === b.hasOpacity &&
    a.restOpacity === b.restOpacity &&
    a.pressedOpacity === b.pressedOpacity &&
    a.hasTransformDelta === b.hasTransformDelta &&
    a.restSimpleScale === b.restSimpleScale &&
    a.pressedSimpleScale === b.pressedSimpleScale &&
    pairsEqual(a.bgPair, b.bgPair) &&
    pairsEqual(a.borderPair, b.borderPair) &&
    valuesEqual(a.baseTransform, b.baseTransform) &&
    flatStylesEqual(a.restDelta, b.restDelta) &&
    flatStylesEqual(a.pressedDelta, b.pressedDelta)
  );
}

export function PressableSurface({
  style,
  pressScale = 1,
  onPressIn,
  onPressOut,
  android_ripple,
  ...props
}: PressableSurfaceProps) {
  const pressed = useSharedValue(0);
  const reducedMotion = useReduceMotion() ?? false;
  const rawRestStyle = flattenStyle(style({ pressed: false }));
  const nextRestStyle =
    Platform.OS === 'android' &&
    rawRestStyle.overflow === undefined &&
    isRoundedSurface(rawRestStyle, (props as { className?: string }).className)
      ? { ...rawRestStyle, overflow: 'hidden' as const }
      : rawRestStyle;
  const nextPressedStyle = flattenStyle(style({ pressed: true }));

  const restStyleRef = React.useRef<ViewStyle>(nextRestStyle);
  if (!flatStylesEqual(restStyleRef.current, nextRestStyle)) {
    restStyleRef.current = nextRestStyle;
  }
  const stableRestStyle = restStyleRef.current;

  const { hasDelta, restDelta, pressedDelta } = computePressDelta(nextRestStyle, nextPressedStyle);
  const hasTransformDelta = restDelta.transform !== undefined || pressedDelta.transform !== undefined;
  const nextConfig: PressAnimConfig = {
    hasDelta,
    restDelta,
    pressedDelta,
    hasOpacity: restDelta.opacity !== undefined || pressedDelta.opacity !== undefined,
    restOpacity: typeof restDelta.opacity === 'number' ? restDelta.opacity : 1,
    pressedOpacity: typeof pressedDelta.opacity === 'number' ? pressedDelta.opacity : 1,
    bgPair:
      restDelta.backgroundColor !== undefined || pressedDelta.backgroundColor !== undefined
        ? resolveColorPair(restDelta.backgroundColor, pressedDelta.backgroundColor)
        : null,
    borderPair:
      restDelta.borderColor !== undefined || pressedDelta.borderColor !== undefined
        ? resolveColorPair(restDelta.borderColor, pressedDelta.borderColor)
        : null,
    hasTransformDelta,
    restSimpleScale: hasTransformDelta ? extractSimpleScale(restDelta.transform) : null,
    pressedSimpleScale: hasTransformDelta ? extractSimpleScale(pressedDelta.transform) : null,
    baseTransform: !hasTransformDelta && Array.isArray(nextRestStyle.transform) ? nextRestStyle.transform : null,
  };

  // Keep a stable object identity across renders when style values match so
  // `useAnimatedStyle` does not rebuild its UI-thread worklet on every render.
  const configRef = React.useRef<PressAnimConfig>(nextConfig);
  if (!animConfigsEqual(configRef.current, nextConfig)) {
    configRef.current = nextConfig;
  }
  const config = configRef.current;

  const hasScale = pressScale !== 1 && !reducedMotion;
  const hasAnimation = config.hasDelta || hasScale;

  const animatedDelta = useAnimatedStyle(() => {
    const t = pressed.value;
    const out: Record<string, unknown> = t >= 0.5 ? { ...config.pressedDelta } : { ...config.restDelta };

    if (config.hasOpacity) {
      out.opacity = config.restOpacity + (config.pressedOpacity - config.restOpacity) * t;
    }
    if (config.bgPair) {
      out.backgroundColor = interpolateColor(t, [0, 1], config.bgPair);
    }
    if (config.borderPair) {
      out.borderColor = interpolateColor(t, [0, 1], config.borderPair);
    }
    if (config.hasTransformDelta) {
      if (config.restSimpleScale !== null && config.pressedSimpleScale !== null) {
        const deltaScale = config.restSimpleScale + (config.pressedSimpleScale - config.restSimpleScale) * t;
        const optScale = hasScale ? 1 + (pressScale - 1) * t : 1;
        out.transform = [{ scale: deltaScale * optScale }];
      } else if (hasScale) {
        const optScale = 1 + (pressScale - 1) * t;
        const active = (t >= 0.5 ? config.pressedDelta.transform : config.restDelta.transform) ?? IDENTITY_TRANSFORM;
        out.transform = Array.isArray(active) ? [...active, { scale: optScale }] : [{ scale: optScale }];
      }
    } else if (hasScale) {
      const scale = 1 + (pressScale - 1) * t;
      out.transform = config.baseTransform ? [...config.baseTransform, { scale }] : [{ scale }];
    }

    return out as ViewStyle;
  }, [config, hasScale, pressScale]);

  const combinedStyle = React.useMemo(
    () => (hasAnimation ? [stableRestStyle, animatedDelta] : stableRestStyle),
    [hasAnimation, stableRestStyle, animatedDelta],
  );

  const defaultRipple = useAndroidSurfaceRipple(props.disabled);
  const resolvedRipple = android_ripple ?? defaultRipple;

  const handlePressIn = React.useCallback<NonNullable<PressableProps['onPressIn']>>(
    (event) => {
      if (hasAnimation && !props.disabled) {
        pressed.value = reducedMotion ? 1 : withTiming(1, PRESS_IN_CONFIG);
      }
      onPressIn?.(event);
    },
    [hasAnimation, onPressIn, pressed, props.disabled, reducedMotion],
  );

  const handlePressOut = React.useCallback<NonNullable<PressableProps['onPressOut']>>(
    (event) => {
      if (hasAnimation) {
        pressed.value = reducedMotion ? 0 : withTiming(0, PRESS_OUT_CONFIG);
      }
      onPressOut?.(event);
    },
    [hasAnimation, onPressOut, pressed, reducedMotion],
  );

  if (!AnimatedPressable) {
    return (
      <Pressable
        {...props}
        android_ripple={resolvedRipple}
        onPressIn={onPressIn}
        onPressOut={onPressOut}
        style={stableRestStyle}
      />
    );
  }

  return (
    <AnimatedPressable
      {...props}
      android_ripple={resolvedRipple}
      onPressIn={handlePressIn}
      onPressOut={handlePressOut}
      style={combinedStyle}
    />
  );
}
