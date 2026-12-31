/**
 * ThinkingSlider — how hard the model thinks: Default, then each level.
 *
 * The thumb follows the finger 1:1, stretches with speed and springs onto the
 * nearest stop with the finger's velocity. Stops near the thumb swell, the level
 * name rolls in the direction of travel, and each stop crossed ticks. The fill
 * heats up with the position itself, so colour and thumb are one motion: the
 * accent for the everyday levels, amber for xhigh, ember with drifting sparks
 * (`ThinkingSparkles`) for max.
 *
 * Only transforms, colour and opacity animate, on the UI thread. Reduced
 * motion: no spring, no stretch, no swell, still sparks. A vertical drag fails
 * the pan, so the sheet still scrolls and closes.
 */
import * as React from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Reanimated, {
  Easing,
  FadeInDown,
  FadeInUp,
  interpolateColor,
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';

import { SurfaceContext, rowSurface } from '@/components/kortix/surface-context';
import { ThinkingSparkles } from '@/components/session/ThinkingSparkles';
import { Text } from '@/components/ui/text';
import { haptics } from '@/lib/haptics';
import { nearestStop, stopOffset, variantDisplayName } from '@/lib/session/composer-config';
import { useAccentTint } from '@/lib/ui/accent-tint';
import { useReduceMotion } from '@/lib/ui/reduce-motion';
import { cn } from '@/lib/utils/utils';

export interface ModelThinking {
  /** The active model's levels. Empty hides the control. */
  levels: string[];
  selected: string | null;
  onSelect: (level: string | null) => void;
}

/** React key of the "no level" (`null`) stop. */
const DEFAULT_LEVEL = '__default__';

const HIT_HEIGHT = 52;
const TRACK_HEIGHT = 44;
/** The thumb's slot is as wide as the track is tall; the knob sits inside it. */
const THUMB_SIZE = TRACK_HEIGHT;
const KNOB_INSET = 4;
const DOT_SIZE = 5;
/** Release and tap: keeps the drag's velocity and lands with a small give. */
const SNAP_SPRING = { duration: 360, dampingRatio: 0.72 };
const SQUASH_SPRING = { duration: 320, dampingRatio: 0.55 };
/** A pick made elsewhere (another model, a screen reader step). */
const FOLLOW = { duration: 240, easing: Easing.bezier(0.23, 1, 0.32, 1) };
/** Points per second at which the knob is fully stretched. */
const STRETCH_VELOCITY = 1800;
const labelIn = (from: typeof FadeInDown | typeof FadeInUp, y: number) =>
  from.duration(180).easing(Easing.out(Easing.cubic)).withInitialValues({ transform: [{ translateY: y }] });
const LABEL_UP = labelIn(FadeInDown, 9);
const LABEL_DOWN = labelIn(FadeInUp, -9);

const KNOB_SHADOW = '0px 1px 2px rgba(0, 0, 0, 0.18), 0px 3px 8px rgba(0, 0, 0, 0.16)'; // hex-allowlist: black knob shadow
const BLUE = '#1A8CFF'; // hex-allowlist: Kortix blue; the neutral default accent is white, the knob's own colour
const AMBER = '#FF9A1F'; // hex-allowlist: xhigh, warm amber
const EMBER = '#FF5630'; // hex-allowlist: max, hot ember

type Heat = 0 | 1 | 2;
function heatOf(level: string | null): Heat {
  const name = (level ?? '').toLowerCase().replace(/[\s_-]/g, '');
  if (name === 'max' || name === 'ultra') return 2;
  if (name === 'xhigh' || name === 'extrahigh') return 1;
  return 0;
}

export function ThinkingSlider({ levels, selected, onSelect }: ModelThinking) {
  const stops = React.useMemo<(string | null)[]>(() => [null, ...levels], [levels]);
  const count = stops.length;
  const selectedIndex = Math.max(0, stops.indexOf(selected));
  const reducedMotion = useReduceMotion();
  const accent = useAccentTint();
  const base = accent.isCustom ? accent.ctaFill : BLUE;

  const [trackWidth, setTrackWidth] = React.useState(0);
  const travel = Math.max(0, trackWidth - THUMB_SIZE);
  // The stop under the thumb while dragging; the header reads it.
  const [live, setLive] = React.useState({ index: selectedIndex, up: true });
  const showStop = React.useCallback(
    (index: number) => setLive((prev) => (prev.index === index ? prev : { index, up: index > prev.index })),
    [],
  );

  const offset = useSharedValue(0);
  const dragStart = useSharedValue(0);
  const hoverIndex = useSharedValue(selectedIndex);
  /** 0 at rest, 1 fully stretched along the track. */
  const stretch = useSharedValue(0);

  // First layout snaps; a level or model changed elsewhere eases there. The
  // slider's own pick is already on its way (`settling`) and keeps its spring.
  const laidOutTravel = React.useRef(0);
  const settling = React.useRef<number | null>(null);
  React.useEffect(() => {
    const own = settling.current === selectedIndex && laidOutTravel.current === travel;
    settling.current = null;
    if (own) return;
    showStop(selectedIndex);
    hoverIndex.value = selectedIndex;
    const target = stopOffset(selectedIndex, travel, count);
    const animate = !reducedMotion && laidOutTravel.current === travel && travel > 0;
    offset.value = animate ? withTiming(target, FOLLOW) : target;
    laidOutTravel.current = travel;
  }, [selectedIndex, travel, count, offset, hoverIndex, reducedMotion, showStop]);

  const hover = React.useCallback(
    (index: number) => {
      haptics.selection();
      showStop(index);
    },
    [showStop],
  );
  const commit = React.useCallback(
    (index: number) => {
      if (index === selectedIndex) return;
      settling.current = index;
      onSelect(stops[index] ?? null);
    },
    [selectedIndex, onSelect, stops],
  );

  const gesture = React.useMemo(() => {
    const settle = (index: number, velocity: number) => {
      'worklet';
      const target = stopOffset(index, travel, count);
      offset.value = reducedMotion ? target : withSpring(target, { ...SNAP_SPRING, velocity });
      if (index !== hoverIndex.value) {
        hoverIndex.value = index;
        scheduleOnRN(hover, index);
      }
      scheduleOnRN(commit, index);
    };
    const pan = Gesture.Pan()
      .activeOffsetX([-6, 6])
      .failOffsetY([-12, 12])
      .onStart(() => {
        dragStart.value = offset.value;
      })
      .onUpdate((e) => {
        offset.value = Math.min(travel, Math.max(0, dragStart.value + e.translationX));
        if (!reducedMotion) {
          // Eased toward the speed: a raw velocity flickers from event to event.
          const speed = Math.min(1, Math.abs(e.velocityX) / STRETCH_VELOCITY);
          stretch.value += (speed - stretch.value) * 0.3;
        }
        const index = nearestStop(offset.value, travel, count);
        if (index !== hoverIndex.value) {
          hoverIndex.value = index;
          scheduleOnRN(hover, index);
        }
      })
      .onEnd((e) => settle(nearestStop(offset.value, travel, count), e.velocityX))
      .onFinalize(() => {
        stretch.value = reducedMotion ? 0 : withSpring(0, SQUASH_SPRING);
      });
    const tap = Gesture.Tap().onEnd((e) => {
      if (!reducedMotion) stretch.value = withSequence(withTiming(0.8, { duration: 90 }), withSpring(0, SQUASH_SPRING));
      settle(nearestStop(e.x - THUMB_SIZE / 2, travel, count), 0);
    });
    return Gesture.Exclusive(pan, tap);
  }, [travel, count, reducedMotion, offset, dragStart, hoverIndex, stretch, hover, commit]);

  const heat = heatOf(stops[live.index] ?? null);
  const labelColor = live.index === 0 ? undefined : heat === 2 ? EMBER : heat === 1 ? AMBER : base;

  const colors = React.useMemo(
    // Default has no heat yet: the fill clears on the way back to it.
    () => stops.map((level) => (level === null ? 'rgba(127, 127, 127, 0.25)' : [base, AMBER, EMBER][heatOf(level)]!)), // hex-allowlist: neutral grey ring
    [stops, base],
  );
  const positions = React.useMemo(() => stops.map((_, i) => i), [stops]);
  const maxIndex = stops.findIndex((level) => heatOf(level) === 2);
  const step = count > 1 ? travel / (count - 1) : 0;

  // The spring may overshoot; the knob and the fill stay inside the track.
  const thumbStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: Math.min(travel, Math.max(0, offset.value)) }],
  }));
  const knobStyle = useAnimatedStyle(() => ({
    transform: [{ scaleX: 1 + 0.2 * stretch.value }, { scaleY: 1 - 0.14 * stretch.value }],
  }));
  // One track-wide pill slides out from the left edge up to the thumb's far side.
  const fillStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: Math.min(travel, Math.max(0, offset.value)) - travel }],
    backgroundColor: interpolateColor(step > 0 ? offset.value / step : 0, positions, colors),
  }));
  const sparkStyle = useAnimatedStyle(() => ({
    opacity: maxIndex < 0 || step <= 0 ? 0 : Math.min(1, Math.max(0, 1 + (offset.value - maxIndex * step) / step)),
  }));

  // The rows' own fill: the track and the list below it are one surface.
  const trackFill = rowSurface(React.useContext(SurfaceContext));
  const stepBy = (delta: number) => {
    const index = Math.min(count - 1, Math.max(0, selectedIndex + delta));
    if (index !== selectedIndex) {
      haptics.selection();
      onSelect(stops[index] ?? null);
    }
  };

  return (
    <View>
      <View className="mb-1 flex-row items-baseline justify-between px-2">
        <Text variant="muted">Thinking</Text>
        <Reanimated.View
          key={stops[live.index] ?? DEFAULT_LEVEL}
          entering={reducedMotion ? undefined : live.up ? LABEL_UP : LABEL_DOWN}>
          <Text variant="small" className="leading-5" style={labelColor ? { color: labelColor } : undefined}>
            {variantDisplayName(stops[live.index] ?? null)}
          </Text>
        </Reanimated.View>
      </View>
      <GestureDetector gesture={gesture}>
        <View
          onLayout={(e) => setTrackWidth(e.nativeEvent.layout.width)}
          className="justify-center"
          style={{ height: HIT_HEIGHT }}
          accessible
          accessibilityRole="adjustable"
          accessibilityLabel="Thinking"
          accessibilityValue={{ text: variantDisplayName(selected) }}
          accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
          onAccessibilityAction={(e) => stepBy(e.nativeEvent.actionName === 'increment' ? 1 : -1)}>
          <View
            pointerEvents="none"
            className={cn('overflow-hidden rounded-full', trackFill)}
            style={{ height: TRACK_HEIGHT }}>
            {trackWidth > 0 ? (
              <Reanimated.View className="absolute inset-0 overflow-hidden rounded-full" style={fillStyle}>
                {maxIndex >= 0 ? (
                  <Reanimated.View className="absolute inset-0" style={sparkStyle}>
                    {heat === 2 ? (
                      <ThinkingSparkles
                        width={trackWidth}
                        height={TRACK_HEIGHT}
                        from={AMBER}
                        to={EMBER}
                        still={reducedMotion}
                      />
                    ) : null}
                  </Reanimated.View>
                ) : null}
              </Reanimated.View>
            ) : null}
            {stops.map((level, index) => (
              <StopDot
                key={level ?? DEFAULT_LEVEL}
                at={stopOffset(index, travel, count)}
                offset={offset}
                passed={index < live.index}
                still={reducedMotion}
              />
            ))}
          </View>
          <Reanimated.View pointerEvents="none" style={[styles.thumb, thumbStyle]}>
            <Reanimated.View className="rounded-full bg-white" style={[styles.knob, knobStyle]} />
          </Reanimated.View>
        </View>
      </GestureDetector>
    </View>
  );
}

/** A stop. It swells as the thumb comes near. */
function StopDot({
  at,
  offset,
  passed,
  still,
}: {
  at: number;
  offset: SharedValue<number>;
  passed: boolean;
  still: boolean;
}) {
  const style = useAnimatedStyle(() => {
    const near = still ? 0 : Math.max(0, 1 - Math.abs(offset.value - at) / (THUMB_SIZE * 1.6));
    return { transform: [{ scale: 1 + near }] };
  });
  return (
    <Reanimated.View
      className={cn('absolute rounded-full', passed ? 'bg-white/70' : 'bg-muted-foreground/40')}
      style={[styles.dot, { left: THUMB_SIZE / 2 + at - DOT_SIZE / 2 }, style]}
    />
  );
}

const styles = StyleSheet.create({
  dot: { width: DOT_SIZE, height: DOT_SIZE, top: (TRACK_HEIGHT - DOT_SIZE) / 2 },
  thumb: {
    position: 'absolute',
    left: 0,
    top: (HIT_HEIGHT - THUMB_SIZE) / 2,
    width: THUMB_SIZE,
    height: THUMB_SIZE,
    padding: KNOB_INSET,
  },
  knob: { flex: 1, ...(Platform.OS === 'ios' ? { boxShadow: KNOB_SHADOW } : { elevation: 2 }) },
});
