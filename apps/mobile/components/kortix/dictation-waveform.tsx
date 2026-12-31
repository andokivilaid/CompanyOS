/**
 * DictationWaveform — the composer's listening indicator. It fills the row
 * between Cancel and Done: one bar per microphone level sample (the
 * recorder's metering, every 80 ms), newest on the right next to Done, so the
 * voice scrolls in from the right as it is heard. Older bars fade out toward
 * the left edge of the row.
 *
 * Runs on the UI thread: `levels` is a shared value `useDictation` writes to,
 * so the composer never re-renders per sample. Until recording starts, and
 * while the clip is transcribed, the bars rest as dots at 40% opacity.
 */
import * as React from 'react';
import type { LayoutChangeEvent } from 'react-native';
import Animated, {
  Easing,
  useAnimatedStyle,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { useReduceMotion } from '@/lib/ui/reduce-motion';

import { DICTATION_BAR_COUNT } from '@/lib/session/dictation';

const BAR_WIDTH = 3;
const BAR_GAP = 3;
const MIN_HEIGHT = 3;
const MAX_HEIGHT = 24;
/** A little shorter than the sample interval (80 ms), so each bar settles before the next shift. */
const BAR_DURATION_MS = 70;
const BAR_STEP = BAR_WIDTH + BAR_GAP;
const BAR_EASING = Easing.out(Easing.quad);

function Bar({
  index,
  visible,
  levels,
  reduceMotion,
}: {
  index: number;
  /** How many bars fit the row; the ones left of them are clipped. */
  visible: number;
  levels: SharedValue<number[]>;
  reduceMotion: boolean;
}) {
  // Across the bars that fit: oldest (left edge) 25% → newest (by Done) 100%.
  const position = index - (DICTATION_BAR_COUNT - visible);
  const opacity = 0.25 + (0.75 * Math.max(0, position)) / Math.max(1, visible - 1);
  const style = useAnimatedStyle(() => {
    const level = levels.value[index] ?? 0;
    const height = MIN_HEIGHT + (MAX_HEIGHT - MIN_HEIGHT) * level;
    return {
      height: reduceMotion
        ? height
        : withTiming(height, { duration: BAR_DURATION_MS, easing: BAR_EASING }),
    };
  });
  return (
    <Animated.View
      className="rounded-full bg-foreground"
      style={[{ width: BAR_WIDTH, opacity }, style]}
    />
  );
}

export function DictationWaveform({
  levels,
  listening,
}: {
  levels: SharedValue<number[]>;
  /** False while the recogniser is still starting: dots at 40%. */
  listening: boolean;
}) {
  const reduceMotion = useReduceMotion();
  // Before the first layout, a phone-width guess; onLayout sets the real fit.
  const [visible, setVisible] = React.useState(40);
  const onLayout = (event: LayoutChangeEvent) => {
    const fit = Math.floor((event.nativeEvent.layout.width + BAR_GAP) / BAR_STEP);
    setVisible(Math.max(1, Math.min(DICTATION_BAR_COUNT, fit)));
  };
  const restStyle = useAnimatedStyle(() => ({
    opacity: withTiming(listening ? 1 : 0.4, { duration: 160, easing: BAR_EASING }),
  }));
  return (
    <Animated.View
      // Right-aligned and clipped: the row is always full, newest bar by Done.
      className="flex-1 flex-row items-center justify-end overflow-hidden"
      style={[{ gap: BAR_GAP, height: MAX_HEIGHT }, restStyle]}
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={listening ? 'Listening' : 'Not listening'}
      accessibilityLiveRegion="polite"
      onLayout={onLayout}>
      {/* Only the bars that fit are drawn: the newest `visible` samples. */}
      {Array.from({ length: visible }, (_, k) => {
        const i = DICTATION_BAR_COUNT - visible + k;
        return <Bar key={i} index={i} visible={visible} levels={levels} reduceMotion={reduceMotion} />;
      })}
    </Animated.View>
  );
}
