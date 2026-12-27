import { ActivityIndicator, View, type ViewStyle } from 'react-native';
import { useColorScheme } from 'nativewind';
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

// The shipped animation is white. Light mode needs a black loader, and
// lottie-react-native's colorFilters keypath matching is unreliable across
// platforms/versions (the loader rendered white-on-white in light mode), so
// recolor the animation data itself — deterministic on every renderer.
// Both LottieView and the recolored JSON are deferred lazily so importing
// `KortixLoader` at cold boot does zero Lottie/JSON work.
function recolorLottie(source: unknown, rgb: [number, number, number]) {
  const clone = JSON.parse(JSON.stringify(source));
  const walk = (node: any) => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (node && typeof node === 'object') {
      // 'fl' = fill, 'st' = stroke; static colors keep their alpha channel.
      if ((node.ty === 'fl' || node.ty === 'st') && Array.isArray(node.c?.k)) {
        node.c.k = node.c.k.length > 3 ? [...rgb, node.c.k[3]] : [...rgb];
      }
      Object.values(node).forEach(walk);
    }
  };
  walk(clone);
  return clone;
}

let cachedLottieView: typeof import('lottie-react-native').default | null = null;
let cachedWhiteSource: unknown = null;
let cachedBlackSource: unknown = null;

function getLottieView() {
  if (!cachedLottieView) {
    const mod = require('lottie-react-native') as { default?: typeof import('lottie-react-native').default };
    cachedLottieView = (mod.default ?? mod) as typeof import('lottie-react-native').default;
  }
  return cachedLottieView;
}

function getBrandSource(theme: 'light' | 'dark'): any {
  if (!cachedWhiteSource) {
    cachedWhiteSource = require('@/components/animations/loading.json');
  }
  if (theme === 'dark') return cachedWhiteSource;
  if (!cachedBlackSource) {
    cachedBlackSource = recolorLottie(cachedWhiteSource, [0, 0, 0]);
  }
  return cachedBlackSource;
}

/**
 * KortixBrandLoader - the animated Kortix mark (Lottie): white on dark, black
 * on light. Only the start-route screens draw it, once the native splash has
 * hidden and while the landing resolves (`app/index.tsx`, `app/welcome.tsx`).
 * Every other loading state is `KortixLoader`. `kortix-loader-size.test.ts`
 * enforces both sites (KRTX-5412).
 */
export function KortixBrandLoader() {
  const { colorScheme } = useColorScheme();
  const theme = colorScheme === 'dark' ? 'dark' : 'light';
  const LottieView = getLottieView();

  return (
    <View className="items-center justify-center">
      <LottieView
        // Remount when the theme flips — LottieView doesn't reliably reload
        // a changed `source` in place.
        key={theme}
        source={getBrandSource(theme)}
        style={{ width: BRAND_SIZE, height: BRAND_SIZE }}
        autoPlay
        loop
        speed={1.2}
      />
    </View>
  );
}
