/**
 * CollapsibleLargeHeader — Claude iOS 26 style floating Liquid Glass top bar
 * paired with an in-flow large page title that smoothly collapses on scroll.
 *
 * All scroll-linked motion runs 100% on the UI thread via Reanimated shared
 * values (transform + opacity only, zero layout thrash, zero JS re-renders).
 * Under Reduce Motion, the compact title crossfades with opacity only.
 */
import * as React from 'react';
import { StyleSheet, View, type LayoutChangeEvent } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import Animated, {
  Extrapolation,
  interpolate,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useSharedValue,
  type SharedValue,
} from 'react-native-reanimated';
import { useReduceMotion } from '@/lib/ui/reduce-motion';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { BackButton } from '@/components/kortix/back-button';
import { HEADER_BUTTON_PT, HEADER_BUTTON_SIZE, HEADER_ICON_SIZE, MENU_ICON_SIZE } from '@/components/kortix/header-button';
import { GlassButtons, GlassGroup, useLiquidGlassAvailable } from '@/components/kortix/liquid-glass';
import { MenuButton } from '@/components/kortix/menu-button';
import { MenuIcon } from '@/components/icons/menu-icon';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { CaretLeftIcon, PlusIcon } from '@/lib/icons';
import { withAlpha } from '@/lib/utils/theme';
import { useThemePalette } from '@/lib/utils/use-theme-palette';

/** Vertical gap between safe-area top and the floating control row. */
const TOP_OFFSET = 8;
/** Bottom breathing room below the floating control row before the large title starts. */
const BAR_BOTTOM_GAP = 10;
/** Extra gradient feather below the bar row so scrolled cards dissolve smoothly. */
const SCRIM_FEATHER = 26;
/** Minimum horizontal clearance between the compact centred title and side controls. */
const TITLE_GAP = 10;

/**
 * Scroll range (in pt) over which the large title transitions into the compact
 * floating header title. Exported for unit tests and shared tuning.
 */
export const LARGE_TITLE_COLLAPSE_START = 18;
export const LARGE_TITLE_COLLAPSE_END = 52;
export const COMPACT_TITLE_APPEAR_START = 24;
export const COMPACT_TITLE_APPEAR_END = 56;
export const HEADER_SCRIM_FADE_END = 40;

/**
 * Pure interpolation helper (also unit-tested) for the scroll-collapsing large
 * title and compact floating bar title.
 */
export function computeCollapsibleHeaderProgress(scrollY: number, reducedMotion: boolean) {
  'worklet';
  const y = Math.max(0, scrollY);
  const largeOpacity = interpolate(
    y,
    [LARGE_TITLE_COLLAPSE_START, LARGE_TITLE_COLLAPSE_END],
    [1, 0],
    Extrapolation.CLAMP
  );
  const largeTranslateY = reducedMotion
    ? 0
    : interpolate(y, [0, LARGE_TITLE_COLLAPSE_END], [0, -6], Extrapolation.CLAMP);

  const compactOpacity = interpolate(
    y,
    [COMPACT_TITLE_APPEAR_START, COMPACT_TITLE_APPEAR_END],
    [0, 1],
    Extrapolation.CLAMP
  );
  const compactTranslateY = reducedMotion
    ? 0
    : interpolate(y, [COMPACT_TITLE_APPEAR_START, COMPACT_TITLE_APPEAR_END], [6, 0], Extrapolation.CLAMP);

  const scrimOpacity = interpolate(y, [0, HEADER_SCRIM_FADE_END], [0, 1], Extrapolation.CLAMP);

  return {
    largeOpacity,
    largeTranslateY,
    compactOpacity,
    compactTranslateY,
    scrimOpacity,
  };
}

/**
 * Hook pairing a UI-thread `scrollY` shared value with an animated scroll
 * handler and the top content inset needed to start the large title cleanly
 * below the floating header bar.
 */
export function useCollapsibleHeaderScroll() {
  const insets = useSafeAreaInsets();
  const scrollY = useSharedValue(0);
  const onScroll = useAnimatedScrollHandler((event) => {
    scrollY.value = event.contentOffset.y;
  });
  const headerInset = insets.top + TOP_OFFSET + HEADER_BUTTON_PT + BAR_BOTTOM_GAP;
  return { scrollY, onScroll, headerInset };
}

export interface CollapsibleLargeHeaderProps {
  /** Compact title that fades into the floating bar as the user scrolls past the large title. */
  title: string;
  /** UI-thread scroll position shared with the page's scroll view / flat list. */
  scrollY: SharedValue<number>;
  /** Opens the project drawer (left floating glass hamburger). */
  onOpenDrawer?: () => void;
  /** Back navigation (replaces hamburger on sub-pages, or groups with hamburger inside a folder). */
  onBack?: () => void;
  /** Trailing action buttons rendered inside a shared Liquid Glass capsule on iOS 26+. */
  rightActions?: React.ReactNode;
  /** Optional trailing `+` create action appended inside the right glass capsule. */
  onAdd?: () => void;
  addLabel?: string;
}

/**
 * Floating top chrome that sits above the page's scroll view (`position: 'absolute'`).
 * At rest only the left/right Liquid Glass controls show over the clean canvas.
 * On scroll, a subtle progressive background scrim and the centred 17pt Semibold
 * compact title smoothly materialize on the UI thread.
 */
export function CollapsibleLargeHeader({
  title,
  scrollY,
  onOpenDrawer,
  onBack,
  rightActions,
  onAdd,
  addLabel = 'New',
}: CollapsibleLargeHeaderProps) {
  const insets = useSafeAreaInsets();
  const glassy = useLiquidGlassAvailable();
  const reducedMotion = useReduceMotion() ?? false;
  const palette = useThemePalette();
  const hasLeft = !!(onOpenDrawer || onBack);
  const hasRight = !!(rightActions || onAdd);

  const [leading, setLeading] = React.useState(
    onOpenDrawer && onBack ? HEADER_BUTTON_PT * 2 : hasLeft ? HEADER_BUTTON_PT : 0
  );
  const [trailing, setTrailing] = React.useState(hasRight ? HEADER_BUTTON_PT : 0);

  React.useEffect(() => {
    if (!hasLeft) setLeading(0);
  }, [hasLeft]);
  React.useEffect(() => {
    if (!hasRight) setTrailing(0);
  }, [hasRight]);

  const onLeadingLayout = React.useCallback((e: LayoutChangeEvent) => {
    const next = Math.ceil(e.nativeEvent.layout.width);
    setLeading((prev) => (prev === next ? prev : next));
  }, []);
  const onTrailingLayout = React.useCallback((e: LayoutChangeEvent) => {
    const next = Math.ceil(e.nativeEvent.layout.width);
    setTrailing((prev) => (prev === next ? prev : next));
  }, []);

  const compactTitleStyle = useAnimatedStyle(() => {
    const p = computeCollapsibleHeaderProgress(scrollY.value, reducedMotion);
    return {
      opacity: p.compactOpacity,
      transform: [{ translateY: p.compactTranslateY }],
    };
  });

  const scrimStyle = useAnimatedStyle(() => {
    const p = computeCollapsibleHeaderProgress(scrollY.value, reducedMotion);
    return {
      opacity: p.scrimOpacity,
    };
  });

  const leftInset = hasLeft && leading > 0 ? leading + TITLE_GAP : 0;
  const rightInset = hasRight && trailing > 0 ? trailing + TITLE_GAP : 0;
  const balance = Math.abs(leftInset - rightInset);
  const balanceSpacer = <View style={{ flexBasis: balance, flexShrink: 1000 }} pointerEvents="none" />;

  const barRowTop = insets.top + TOP_OFFSET;
  const scrimHeight = barRowTop + HEADER_BUTTON_PT + SCRIM_FEATHER;
  const solidStop = Math.min(0.82, Math.max(0.55, (barRowTop + HEADER_BUTTON_PT * 0.88) / Math.max(scrimHeight, 1)));
  const scrimColors = React.useMemo(
    () =>
      glassy
        ? ([
            withAlpha(palette.background, 1),
            withAlpha(palette.background, 0.96),
            withAlpha(palette.background, 0.78),
            withAlpha(palette.background, 0),
          ] as const)
        : ([
            withAlpha(palette.background, 1),
            withAlpha(palette.background, 0.98),
            withAlpha(palette.background, 0),
          ] as const),
    [glassy, palette.background]
  );
  const scrimLocations = React.useMemo(
    () => (glassy ? ([0, solidStop * 0.72, solidStop, 1] as const) : ([0, solidStop, 1] as const)),
    [glassy, solidStop]
  );

  const leftControls =
    onOpenDrawer && onBack ? (
      <NavButtonGroup onOpenDrawer={onOpenDrawer} onBack={onBack} />
    ) : (
      <>
        {onOpenDrawer ? <MenuButton onPress={onOpenDrawer} /> : null}
        {onBack ? <BackButton onPress={onBack} /> : null}
      </>
    );

  const rightControls =
    rightActions || onAdd ? (
      <View className={glassy ? 'flex-row items-center' : '-mr-2.5 flex-row items-center'}>
        <GlassButtons shared radius={HEADER_BUTTON_PT / 2}>
          {rightActions}
          {onAdd ? (
            <Button
              variant="ghost"
              size={HEADER_BUTTON_SIZE}
              className="rounded-full"
              onPress={onAdd}
              accessibilityLabel={addLabel}
              hitSlop={{ top: 10, bottom: 10 }}>
              <Icon as={PlusIcon} size={HEADER_ICON_SIZE} className="text-foreground" />
            </Button>
          ) : null}
        </GlassButtons>
      </View>
    ) : null;

  return (
    <>
      <Animated.View
        pointerEvents="none"
        style={[{ position: 'absolute', top: 0, left: 0, right: 0, height: scrimHeight, zIndex: 19 }, scrimStyle]}>
        <LinearGradient colors={scrimColors} locations={scrimLocations} style={StyleSheet.absoluteFill} />
      </Animated.View>
      <View
        pointerEvents="box-none"
        className="absolute inset-x-4 flex-row items-center"
        style={{ top: barRowTop, minHeight: HEADER_BUTTON_PT, zIndex: 20 }}>
        <View
          pointerEvents="none"
          style={[StyleSheet.absoluteFill, { paddingLeft: leftInset, paddingRight: rightInset }]}
          className="flex-row items-center">
          {rightInset > leftInset ? balanceSpacer : null}
          <View style={{ flexGrow: 1, flexBasis: 0 }} />
          <Animated.View style={[{ flexShrink: 1, minWidth: 0 }, compactTitleStyle]}>
            <Text
              numberOfLines={1}
              className="font-roobert-semibold text-center text-foreground"
              style={{ fontSize: 17, lineHeight: 22, letterSpacing: -0.3 }}>
              {title}
            </Text>
          </Animated.View>
          <View style={{ flexGrow: 1, flexBasis: 0 }} />
          {leftInset > rightInset ? balanceSpacer : null}
        </View>

        <View onLayout={onLeadingLayout} className="flex-row items-center gap-2">
          {leftControls}
        </View>
        <View className="flex-1" pointerEvents="none" />
        <View onLayout={onTrailingLayout} className="flex-row items-center justify-end">
          {rightControls}
        </View>
      </View>
    </>
  );
}

export interface CollapsibleLargeTitleProps {
  title: string;
  scrollY: SharedValue<number>;
  /** Optional subtitle or trailing inline node beside the large title. */
  trailing?: React.ReactNode;
  className?: string;
}

/**
 * In-flow 28pt Semibold large page title rendered at the top of the scroll
 * content (`ListHeaderComponent` or first child of `ScrollView`). Smoothly
 * fades/lifts out on the UI thread as the floating bar's compact title enters.
 */
export function CollapsibleLargeTitle({ title, scrollY, trailing, className }: CollapsibleLargeTitleProps) {
  const reducedMotion = useReduceMotion() ?? false;
  const titleStyle = useAnimatedStyle(() => {
    const p = computeCollapsibleHeaderProgress(scrollY.value, reducedMotion);
    return {
      opacity: p.largeOpacity,
      transform: [{ translateY: p.largeTranslateY }],
    };
  });

  return (
    <Animated.View
      style={titleStyle}
      className={`flex-row items-baseline justify-between px-4 pb-3 pt-2 ${className ?? ''}`}>
      <Text
        accessibilityRole="header"
        numberOfLines={1}
        className="flex-1 font-roobert-semibold text-foreground"
        style={{ fontSize: 28, lineHeight: 34, letterSpacing: -0.6 }}>
        {title}
      </Text>
      {trailing}
    </Animated.View>
  );
}

function NavButtonGroup({ onOpenDrawer, onBack }: { onOpenDrawer: () => void; onBack: () => void }) {
  const glassy = useLiquidGlassAvailable();
  const buttons = (
    <>
      <Button
        variant="ghost"
        size={HEADER_BUTTON_SIZE}
        className="rounded-full"
        onPress={onOpenDrawer}
        accessibilityLabel="Open menu"
        hitSlop={{ top: 10, bottom: 10, left: 10 }}>
        <Icon as={MenuIcon} size={MENU_ICON_SIZE} className="text-foreground" />
      </Button>
      <Button
        variant="ghost"
        size={HEADER_BUTTON_SIZE}
        className="rounded-full"
        onPress={onBack}
        accessibilityLabel="Go back"
        hitSlop={{ top: 10, bottom: 10, right: 10 }}>
        <Icon as={CaretLeftIcon} size={HEADER_ICON_SIZE} className="text-foreground" />
      </Button>
    </>
  );
  if (glassy) {
    return (
      <GlassGroup>
        <GlassButtons shared radius={HEADER_BUTTON_PT / 2}>
          {buttons}
        </GlassButtons>
      </GlassGroup>
    );
  }
  return <View className="flex-row items-center rounded-full bg-secondary">{buttons}</View>;
}
