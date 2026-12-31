/**
 * TextShimmer: the "AI is working" label. A soft band of light crosses the
 * words from left to right, rests, and repeats, the same on iOS and Android.
 *
 * No mask and no gradient view (`MaskedView` is not in the Android build). The
 * dim label stays still; over it, a clipped window slides right while the
 * bright copy inside slides left by the same amount, so the copy stays on top
 * of the label and only the window's part of it shows. Nested narrower windows
 * give the band its soft edges.
 *
 * Cost per frame: one native-driver value and transforms. No JS, no layout, no
 * text redraw.
 *
 * Still text, with no animation mounted: Reduce animation (the phone's or the
 * app's), `ToolMotionContext` of `false`, or `LoopMotionContext` of `false`.
 */

import { createContext, memo, useContext, useEffect, useMemo, useState, type ComponentProps, type ReactNode } from 'react';
import { Animated, Easing, StyleSheet, View, type StyleProp, type TextStyle, type ViewStyle } from 'react-native';
import { useColorScheme } from 'nativewind';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { Text } from '@/components/ui/text';
import { SHIMMER } from '@/lib/session/activity';
import { useReduceMotion } from '@/lib/ui/reduce-motion';
import { THEME, withAlpha } from '@/lib/utils/theme';

type TextShimmerTone = 'default' | 'muted';

type TextVariant = ComponentProps<typeof Text>['variant'];

interface TextShimmerProps {
  children: string;
  /** The closest `Text` variant; `style` overrides size, leading, and weight. */
  variant?: TextVariant;
  /** Typography of the label. */
  style?: StyleProp<TextStyle>;
  numberOfLines?: number;
  tone?: TextShimmerTone;
  /** Colour of the still label, when it is not the tone's own. */
  stillColor?: string;
  /** One sweep, in seconds (default 1.4), then a short rest. */
  duration?: number;
  /** Kept for caller compatibility. */
  spread?: number;
  /** Layout of the wrapper (flex, min width). */
  containerStyle?: StyleProp<ViewStyle>;
}

/**
 * Whether the tool row around this label is live. A tool row in a finished
 * turn (Stop, an interrupt, a crash) provides `false` so `RunningLoader` draws
 * an empty box of the same size instead of a spinner, and `TextShimmer` holds still.
 */
export const ToolMotionContext = createContext(true);

/**
 * Whether looping decorative motion may run here. A turn provides `false` to
 * everything while it is off screen. Unlike `ToolMotionContext`, it does not
 * gate `RunningLoader`.
 */
export const LoopMotionContext = createContext(true);

/** The spinner twin for tool rows: while motion is off it keeps the box and draws nothing. */
export function RunningLoader({ size }: { size: number }) {
  return useContext(ToolMotionContext) ? (
    <KortixLoader customSize={size} />
  ) : (
    <View style={{ width: size, height: size }} />
  );
}

function labelColor(tone: TextShimmerTone, isDark: boolean): string {
  const t = isDark ? THEME.dark : THEME.light;
  return tone === 'muted' ? withAlpha(t.mutedForeground, 0.7) : t.mutedForeground;
}

/** The band's opacity from its edge to its centre, one nested window per step. */
const BAND_STEPS = [0.15, 0.4, 0.65, 0.85, 1] as const;

/** Each copy draws over the ones under it: its own opacity that adds up to the step. */
export const BAND_ALPHAS = BAND_STEPS.map((step, i) => {
  const under = i === 0 ? 0 : BAND_STEPS[i - 1];
  return (step - under) / (1 - under);
});

/** Wide enough to read as light on one word, narrow enough to travel. */
export function bandWidth(labelWidth: number): number {
  return Math.round(Math.min(72, Math.max(36, labelWidth * 0.6)));
}

function sweepColors(isDark: boolean) {
  const t = isDark ? THEME.dark : THEME.light;
  // Dimmer than a still label: the light needs something to stand out from.
  return { base: withAlpha(t.mutedForeground, isDark ? 0.7 : 0.6), highlight: t.foreground };
}

function Sweep({
  width,
  duration,
  highlight,
  renderLabel,
}: {
  width: number;
  duration: number;
  highlight: string;
  renderLabel: (color: string, style: TextStyle) => ReactNode;
}) {
  const [progress] = useState(() => new Animated.Value(0));
  const sweepMs = duration * 1000;
  const totalMs = sweepMs + SHIMMER.holdMs;
  const band = bandWidth(width);

  useEffect(() => {
    progress.setValue(0);
    // One timing, rest included, so the native side loops it without JS.
    const loop = Animated.loop(
      Animated.timing(progress, {
        toValue: 1,
        duration: totalMs,
        easing: Easing.linear,
        useNativeDriver: true,
        isInteraction: false,
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [progress, totalMs, width]);

  const { slide, counter } = useMemo(() => {
    const inputRange = [0, sweepMs / totalMs, 1];
    return {
      slide: { transform: [{ translateX: progress.interpolate({ inputRange, outputRange: [-band, width, width] }) }] },
      counter: { transform: [{ translateX: progress.interpolate({ inputRange, outputRange: [band, -width, -width] }) }] },
    };
  }, [progress, sweepMs, totalMs, band, width]);

  // Inside out: the centre of the band is the deepest window.
  const inset = band / (2 * BAND_ALPHAS.length);
  const copies = BAND_ALPHAS.reduceRight<ReactNode>(
    (inner, alpha, i) => (
      <>
        <Animated.View style={[styles.copy, { left: -inset * i, width }, counter]}>
          {renderLabel(withAlpha(highlight, alpha), { width })}
        </Animated.View>
        {inner ? <View style={[styles.window, { left: inset, right: inset }]}>{inner}</View> : null}
      </>
    ),
    null,
  );

  return (
    <View
      style={styles.clip}
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <Animated.View style={[styles.window, { left: 0, width: band }, slide]}>{copies}</Animated.View>
    </View>
  );
}

export const TextShimmer = memo(function TextShimmer({
  children,
  variant,
  style,
  numberOfLines,
  tone = 'default',
  stillColor,
  duration = SHIMMER.sweepMs / 1000,
  containerStyle,
}: TextShimmerProps) {
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const toolMotion = useContext(ToolMotionContext);
  const loopMotion = useContext(LoopMotionContext);
  const reduceMotion = useReduceMotion();
  const motionOn = toolMotion && loopMotion && !reduceMotion;
  const still = useMemo(() => stillColor ?? labelColor(tone, isDark), [stillColor, tone, isDark]);
  const { base, highlight } = useMemo(() => sweepColors(isDark), [isDark]);
  const [width, setWidth] = useState(0);

  return (
    <View style={[styles.container, containerStyle]}>
      {/* Hugs the words, so the light never crosses an empty row. */}
      <View style={styles.hug} onLayout={(event) => setWidth(Math.ceil(event.nativeEvent.layout.width))}>
        <Text variant={variant} style={[style, { color: motionOn ? base : still }]} numberOfLines={numberOfLines}>
          {children}
        </Text>
        {motionOn && width > 0 ? (
          <Sweep
            width={width}
            duration={duration}
            highlight={highlight}
            renderLabel={(color, box) => (
              <Text variant={variant} style={[style, box, { color }]} numberOfLines={numberOfLines}>
                {children}
              </Text>
            )}
          />
        ) : null}
      </View>
    </View>
  );
});
TextShimmer.displayName = 'TextShimmer';

const styles = StyleSheet.create({
  container: { flexShrink: 1, minWidth: 0 },
  hug: { alignSelf: 'flex-start', maxWidth: '100%' },
  clip: { position: 'absolute', top: 0, bottom: 0, left: 0, right: 0, overflow: 'hidden' },
  window: { position: 'absolute', top: 0, bottom: 0, overflow: 'hidden' },
  copy: { position: 'absolute', top: 0 },
});
