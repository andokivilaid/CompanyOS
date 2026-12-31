/**
 * PlatformButton — a native SwiftUI button on iOS, the design-system `Button`
 * everywhere else.
 *
 * iOS renders `@expo/ui`'s SwiftUI `Button` (plain style on the `secondary`
 * token, clipped to a circle or capsule). Android renders
 * `@/components/ui/button` with `rounded-full`, so both platforms show a pill.
 *
 * `PlatformFullWidthButton` is the full-width sibling (the auth sign-in
 * pills): a lightweight Reanimated `Pressable` (0.97 press scale + continuous
 * corner curve on iOS) drawn in the design-system variant's tokens, avoiding
 * `UIHostingController` bridge overhead on the auth screen.
 *
 * OTA safety: `runtimeVersion` is a fixed string, so an OTA update can reach a
 * binary built before `@expo/ui` was added. The SwiftUI path is used only when
 * the `ExpoUI` native module is present in the running binary; otherwise iOS
 * falls back to the design-system button instead of crashing.
 */

import * as React from 'react';
import { Platform, Pressable, View } from 'react-native';
import { requireOptionalNativeModule } from 'expo';
import { useColorScheme } from 'nativewind';
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { useReduceMotion } from '@/lib/ui/reduce-motion';
import { type AppIcon } from '@/lib/icons';

import { Button, buttonTextVariants, buttonVariants } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text, TextClassContext } from '@/components/ui/text';
import { THEME, toHexColor } from '@/lib/utils/theme';
import { cn } from '@/lib/utils/utils';

type SwiftUIModule = typeof import('@expo/ui/swift-ui');
type SwiftUIModifiers = typeof import('@expo/ui/swift-ui/modifiers');
// `sf-symbols-typescript` is @expo/ui's own dependency and not resolvable from
// this package under pnpm, so take the symbol name type from the Image props.
type SFSymbol = NonNullable<React.ComponentProps<SwiftUIModule['Image']>['systemName']>;

const nativeUIAvailable = Platform.OS === 'ios' && requireOptionalNativeModule('ExpoUI') != null;
const swiftUI: SwiftUIModule | null = nativeUIAvailable
  ? (require('@expo/ui/swift-ui') as SwiftUIModule)
  : null;
const swiftUIModifiers: SwiftUIModifiers | null = nativeUIAvailable
  ? (require('@expo/ui/swift-ui/modifiers') as SwiftUIModifiers)
  : null;

/** Matches `Button size="icon"` (h-10 w-10). */
const ICON_BUTTON_SIZE = 40;
/**
 * Same height as the icon-only button, so a labelled pill ("+ New") and a
 * round icon button (search) sitting side by side in a header line up exactly.
 * Matches `Button size="default"` (h-10).
 */
const LABEL_BUTTON_HEIGHT = ICON_BUTTON_SIZE;

interface PlatformButtonProps {
  /** Visible text. Omit for an icon-only button (then `accessibilityLabel` names it). */
  label?: string;
  /** SF Symbol for the native iOS button, e.g. "plus", "chevron.left". */
  systemImage?: SFSymbol;
  /** Icon (from `@/lib/icons`) for the design-system fallback. */
  icon?: AppIcon;
  /** Design-system variant used off iOS (and on iOS without the native module). */
  fallbackVariant?: 'default' | 'secondary' | 'outline' | 'ghost';
  accessibilityLabel: string;
  disabled?: boolean;
  onPress: () => void;
}

export function PlatformButton({
  label,
  systemImage,
  icon,
  fallbackVariant = 'default',
  accessibilityLabel,
  disabled,
  onPress,
}: PlatformButtonProps) {
  const { colorScheme } = useColorScheme();

  // A native button needs visible content: a label, a symbol, or both.
  if (swiftUI && swiftUIModifiers && (label || systemImage)) {
    const { Host, Button: NativeButton, HStack, Image, Text: NativeText } = swiftUI;
    const {
      accessibilityLabel: a11yLabel,
      background,
      buttonStyle,
      clipShape,
      disabled: disabledModifier,
      fixedSize,
      font,
      foregroundStyle,
      frame,
      lineLimit,
      padding,
    } = swiftUIModifiers;
    // The label is an explicit HStack, not `label` + `systemImage`: that pair
    // renders a SwiftUI `Label`, which a styled button can collapse to
    // icon-only (seen on the iOS 26.5 simulator: "New" was dropped).
    // `fixedSize`: without it SwiftUI compresses the text to "…" inside the
    // Host's measured width (seen on the iOS 26.5 simulator).
    const content = label ? (
      <HStack spacing={6}>
        {systemImage ? <Image systemName={systemImage} size={15} /> : null}
        <NativeText modifiers={[font({ weight: 'medium' }), lineLimit(1), fixedSize({ horizontal: true })]}>
          {label}
        </NativeText>
      </HStack>
    ) : (
      <Image systemName={systemImage} size={17} />
    );
    // No Liquid Glass here: `buttonStyle('glass')` draws a ~17pt drop shadow
    // outside the button, and a Host sized to the button clips it — a hard,
    // square-cornered halo (verified on the iOS 26.5 simulator). A plain
    // SwiftUI button on the `secondary` token,
    // clipped to a circle / capsule, keeps native press behaviour with no
    // shadow to clip. The fill must be hex: the modifier silently drops hsl
    // and UIKit semantic names (`secondarySystemFill` rendered no fill at all).
    const scheme = colorScheme === 'dark' ? 'dark' : 'light';
    const fill = toHexColor(THEME[scheme].secondary);
    const ink = toHexColor(THEME[scheme].foreground);
    return (
      <Host matchContents colorScheme={scheme}>
        <NativeButton
          modifiers={[
            buttonStyle('plain'),
            foregroundStyle(ink),
            label
              ? padding({ horizontal: 14 })
              : frame({ width: ICON_BUTTON_SIZE, height: ICON_BUTTON_SIZE }),
            ...(label ? [frame({ height: LABEL_BUTTON_HEIGHT })] : []),
            background(fill),
            label ? clipShape('capsule') : clipShape('circle'),
            disabledModifier(!!disabled),
            a11yLabel(accessibilityLabel),
          ]}
          onPress={onPress}>
          {content}
        </NativeButton>
      </Host>
    );
  }

  const iconOnly = !label;
  return (
    <Button
      variant={fallbackVariant}
      size={iconOnly ? 'icon' : 'default'}
      className="rounded-full"
      accessibilityLabel={accessibilityLabel}
      disabled={disabled}
      onPress={onPress}>
      {icon ? <Icon as={icon} size={iconOnly ? 20 : 16} /> : null}
      {label ? <Text>{label}</Text> : null}
    </Button>
  );
}

/** Pill heights matching `Button` `size="lg"` (h-11) and `size="xl"` (h-12). */
const FULL_WIDTH_HEIGHT = { lg: 44, xl: 48 } as const;
const PRESS_IN = { duration: 90, easing: Easing.out(Easing.quad) };
const PRESS_OUT = { duration: 140, easing: Easing.out(Easing.quad) };

interface PlatformFullWidthButtonProps {
  label: string;
  /** Drawn at the pill's left edge: a brand icon or a spinner. */
  leading?: React.ReactElement;
  /** `inline` puts `leading` beside the label, the pair centred. Default `edge`. */
  leadingPosition?: 'edge' | 'inline';
  /** Design-system variant. */
  variant?: 'default' | 'outline';
  size?: 'lg' | 'xl';
  disabled?: boolean;
  onPress: () => void;
}

/**
 * A full-width pill (`rounded-full`) with the label centred and `leading`
 * pinned to the left edge. Uses a lightweight Reanimated `Pressable` (0.97
 * press scale + continuous corner curve) in the design-system variant's tokens.
 */
export function PlatformFullWidthButton({
  label,
  leading,
  leadingPosition = 'edge',
  variant = 'default',
  size = 'lg',
  disabled,
  onPress,
}: PlatformFullWidthButtonProps) {
  const reduced = useReduceMotion();
  const scale = useSharedValue(1);
  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{ scale: scale.value }],
  }));
  const height = FULL_WIDTH_HEIGHT[size];

  const handlePressIn = React.useCallback(() => {
    if (reduced || disabled) return;
    scale.value = withTiming(0.97, PRESS_IN);
  }, [disabled, reduced, scale]);

  const handlePressOut = React.useCallback(() => {
    if (reduced) return;
    scale.value = withTiming(1, PRESS_OUT);
  }, [reduced, scale]);

  return (
    <Animated.View style={animatedStyle}>
      <TextClassContext.Provider value={buttonTextVariants({ variant, size })}>
        <Pressable
          role="button"
          accessibilityRole="button"
          accessibilityLabel={label}
          accessibilityState={{ disabled: !!disabled }}
          disabled={disabled}
          onPress={onPress}
          onPressIn={handlePressIn}
          onPressOut={handlePressOut}
          className={cn(disabled && 'opacity-50', buttonVariants({ variant, size }), 'w-full rounded-full')}
          style={{
            height,
            borderRadius: height / 2,
            ...(Platform.OS === 'ios' ? { borderCurve: 'continuous' as const } : null),
          }}>
          {leading && leadingPosition === 'inline' ? (
            <View pointerEvents="none">{leading}</View>
          ) : leading ? (
            <View pointerEvents="none" className="absolute bottom-0 left-5 top-0 justify-center">
              {leading}
            </View>
          ) : null}
          <Text numberOfLines={1}>{label}</Text>
        </Pressable>
      </TextClassContext.Provider>
    </Animated.View>
  );
}
