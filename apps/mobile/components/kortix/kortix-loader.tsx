import { useEffect } from 'react';
import { ActivityIndicator, View, type ViewStyle } from 'react-native';
import Animated, {
  Easing,
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated';
import { useReduceMotion } from '@/lib/ui/reduce-motion';
import { useColorScheme } from 'nativewind';
import { KortixLogo } from '@/components/kortix/KortixLogo';
import { cn } from '@/lib/utils';
import { THEME } from '@/lib/utils/theme';

interface KortixLoaderProps {
  /**
   * Size preset. `small` is the loader everywhere: lists, pages, sheets,
   * previews, buttons. `large` is the not-found redirect screen only, `medium`
   * the session-wake screen only (`SessionConnecting`); both draw the large
   * native spinner. `kortix-loader-size.test.ts` enforces this (KRTX-559).
   * @default 'small'
   */
  size?: 'small' | 'medium' | 'large';
  /**
   * Custom size in points (overrides the preset): the small spinner, scaled
   * into a box of this size. For inline status glyphs in rows and tool cards.
   */
  customSize?: number;
  /**
   * Additional className for the container
   */
  className?: string;
  /**
   * Additional style for the container
   */
  style?: ViewStyle;
  /**
   * Color the spinner for this theme's surface instead of the app's theme
   * (a loader on an inverted, primary-filled button).
   */
  forceTheme?: 'light' | 'dark';
}

// The native small spinner is 20 pt on iOS and 20 dp on Android.
const SMALL_SPINNER = 20;

/**
 * KortixLoader - the app's loading indicator: the platform's own spinner
 * (`ActivityIndicator`), in the theme's muted foreground (KRTX-5412).
 *
 * The animated Kortix mark is `KortixBrandLoader`, for the start-route screen
 * right after the native splash only.
 *
 * @example
 * ```tsx
 * <KortixLoader />
 * <KortixLoader customSize={14} />
 * ```
 */
export function KortixLoader({
  size = 'small',
  customSize,
  className,
  style,
  forceTheme,
}: KortixLoaderProps) {
  const { colorScheme } = useColorScheme();
  const theme = forceTheme ?? (colorScheme === 'dark' ? 'dark' : 'light');

  return (
    <View className={cn('items-center justify-center', className)} style={style}>
      <ActivityIndicator
        size={(customSize || size === 'small') ? 'small' : 'large'}
        color={THEME[theme].mutedForeground}
        style={
          customSize
            ? { width: customSize, height: customSize, transform: [{ scale: customSize / SMALL_SPINNER }] }
            : undefined
        }
      />
    </View>
  );
}

// 80 pt: the width of the native splash mark, so the hand-off from the splash
// does not jump.
const BRAND_SIZE = 80;
const PULSE_DURATION_MS = 750;

/**
 * KortixBrandLoader - the animated Kortix mark (Reanimated pulse/scale on
 * `KortixLogo`): white on dark, black on light, static under Reduce Motion.
 * Only the start-route screens draw it, once the native splash has hidden and
 * while the landing resolves (`app/index.tsx`, `app/welcome.tsx`). Every other
 * loading state is `KortixLoader`. `kortix-loader-size.test.ts` enforces both
 * sites (KRTX-5412).
 */
export function KortixBrandLoader() {
  const { colorScheme } = useColorScheme();
  const theme = colorScheme === 'dark' ? 'dark' : 'light';
  const reducedMotion = useReduceMotion();
  const scale = useSharedValue(1);
  const opacity = useSharedValue(1);

  useEffect(() => {
    if (reducedMotion) {
      cancelAnimation(scale);
      cancelAnimation(opacity);
      scale.value = 1;
      opacity.value = 1;
      return;
    }

    const easing = Easing.inOut(Easing.ease);
    scale.value = withRepeat(
      withSequence(
        withTiming(1.06, { duration: PULSE_DURATION_MS, easing }),
        withTiming(0.96, { duration: PULSE_DURATION_MS, easing }),
      ),
      -1,
      false,
    );
    opacity.value = withRepeat(
      withSequence(
        withTiming(0.55, { duration: PULSE_DURATION_MS, easing }),
        withTiming(1, { duration: PULSE_DURATION_MS, easing }),
      ),
      -1,
      false,
    );

    return () => {
      cancelAnimation(scale);
      cancelAnimation(opacity);
    };
  }, [reducedMotion, scale, opacity]);

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{ scale: scale.value }],
    opacity: opacity.value,
  }));

  return (
    <View className="items-center justify-center">
      <Animated.View style={[{ width: BRAND_SIZE, height: BRAND_SIZE }, animatedStyle]}>
        <KortixLogo variant="symbol" size={BRAND_SIZE} color={theme} />
      </Animated.View>
    </View>
  );
}
