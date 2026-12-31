/**
 * A sheet opened from another sheet, on Android: a full page that slides in from
 * the right over the first one, with Back at the top left (iOS stacks its native
 * sheets instead). `KortixBottomSheetModal` decides on `present()`; call sites do
 * nothing.
 *
 * gorhom still hosts the body (its inputs, scroll views and keyboard handling
 * keep working), but it opens at full height with no motion of its own. The one
 * animation is this container's `translateX`, on the UI thread.
 */
import * as React from 'react';
import { StyleSheet, useWindowDimensions } from 'react-native';
import Animated, {
  Easing,
  interpolate,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';

const EASE = Easing.bezier(0.32, 0.72, 0, 1);
const PUSH = { duration: 320, easing: EASE } as const;
const POP = { duration: 240, easing: EASE } as const;

/** The sheets on screen now, first opened first. A closing one has left already. */
const openSheets = new Set<object>();
export const trackSheet = (id: object) => void openSheets.add(id);
export const untrackSheet = (id: object) => void openSheets.delete(id);
export const opensOverSheet = (id: object) => [...openSheets].some((other) => other !== id);

export interface SheetPage {
  /** gorhom's `containerComponent`. */
  Container: React.ComponentType<React.PropsWithChildren>;
  /** Slides the page out, then runs `then`. */
  pop: (then: () => void) => void;
}

/** `onRest` runs when the page has slid in: the body mounts its long lists then. */
export function useSheetPage(background: string, onRest: () => void): SheetPage {
  const progress = useSharedValue(0);
  const restRef = React.useRef(onRest);
  restRef.current = onRest;
  const rest = React.useCallback(() => restRef.current(), []);

  const Container = React.useCallback(
    ({ children }: React.PropsWithChildren) => (
      <PageContainer progress={progress} background={background} onRest={rest}>
        {children}
      </PageContainer>
    ),
    [background, progress, rest],
  );
  const pop = React.useCallback(
    (then: () => void) => {
      progress.value = withTiming(0, POP, (finished) => {
        if (finished) scheduleOnRN(then);
      });
    },
    [progress],
  );
  return React.useMemo(() => ({ Container, pop }), [Container, pop]);
}

function PageContainer({
  progress,
  background,
  onRest,
  children,
}: React.PropsWithChildren<{ progress: SharedValue<number>; background: string; onRest: () => void }>) {
  const { width } = useWindowDimensions();
  React.useEffect(() => {
    progress.value = 0;
    progress.value = withTiming(1, PUSH, (finished) => {
      if (finished) scheduleOnRN(onRest);
    });
  }, [onRest, progress]);
  const slide = useAnimatedStyle(() => ({
    transform: [{ translateX: interpolate(progress.value, [0, 1], [width, 0]) }],
  }));
  return (
    <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: background }, slide]}>{children}</Animated.View>
  );
}
