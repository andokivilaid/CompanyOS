/**
 * Reveal — content that opens under a row and pushes the rows below it: the
 * box grows to the measured height while the content fades in, and shrinks a
 * little faster. Open when it mounts (a list row that scrolls back) = no motion.
 * Reduce Motion keeps the fade and drops the growth. Closed content unmounts once it has shrunk.
 *
 * Height is a layout property: use it for one row a person opened, never for a
 * list that reflows by itself.
 */
import * as React from 'react';
import Animated, { Easing, useAnimatedStyle, useReducedMotion, useSharedValue, withTiming } from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';

const EASING = Easing.bezier(0.23, 1, 0.32, 1);
const OPEN_MS = 220;
const CLOSE_MS = 170;

export function Reveal({ open, children }: { open: boolean; children: React.ReactNode }) {
  const reducedMotion = useReducedMotion();
  const [mounted, setMounted] = React.useState(open);
  if (open && !mounted) setMounted(true);
  const progress = useSharedValue(open ? 1 : 0);
  const height = useSharedValue(0);

  React.useEffect(() => {
    const duration = open ? OPEN_MS : CLOSE_MS;
    progress.value = withTiming(open ? 1 : 0, { duration, easing: EASING }, (finished) => {
      if (finished && !open) scheduleOnRN(setMounted, false);
    });
  }, [open, progress]);

  const box = useAnimatedStyle(() => ({
    height: height.value * (reducedMotion ? 1 : progress.value),
    opacity: progress.value,
  }));
  if (!mounted) return null;
  return (
    <Animated.View style={[{ overflow: 'hidden' }, box]} pointerEvents={open ? 'auto' : 'none'}>
      <Animated.View
        style={{ position: 'absolute', top: 0, left: 0, right: 0 }}
        onLayout={(event) => {
          height.value = event.nativeEvent.layout.height;
        }}>
        {children}
      </Animated.View>
    </Animated.View>
  );
}
