/**
 * FloatingMenuButton — the floating hamburger at the top left of the project
 * screens without a header bar: project home, a thread, and a connecting
 * session. It opens the project drawer (every project page shows it).
 * `children` render at the right end of the same row: the thread's
 * sub-agent chip and `···` (`ProjectHeaderActions`).
 *
 * `fade` adds a header scrim behind the button, for a screen whose content
 * scrolls under it (the thread). On iOS 26 Liquid Glass, it paints only a
 * whisper-light status-bar edge fade so scrolling transcript text, headers,
 * and cards pass directly behind the 44pt Liquid Glass buttons and refract
 * live. On Android / pre-iOS 26 / Reduce Transparency, it stays an opaque
 * page-background strip ending in an 18pt fade at `FLOATING_MENU_CLEARANCE`
 * (70pt below the safe-area edge on iOS, 66pt on Android).
 *
 * `title` (COR-140) is the thread's `SessionThreadTitle` (the session name),
 * centred on the SCREEN, not in the gap between the hamburger and `children`
 * (Jay, 2026-09-27: the trailing chip and `···` are wider than the hamburger,
 * so the gap's centre sat left of the screen's). It lies over the whole row
 * and may use all the width between the two measured ends; a spacer on the
 * narrower end, as wide as the difference, keeps a short title on the
 * screen's centre. That spacer gives way first, so a long title runs into
 * the free space — while a thread loads there are no trailing controls, and
 * the title fills their place until they arrive (Jay, 2026-09-27). The row
 * is inset 16pt on both sides, so its centre is the screen's. It takes the same row height (`HEADER_BUTTON_PT`), so the header
 * strip never grows for it. Omitted on project home and the connecting
 * state, which have no title to show.
 */

import * as React from 'react';
import { Platform, StyleSheet, View, type LayoutChangeEvent, type ViewStyle } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { HEADER_BUTTON_PT } from '@/components/kortix/header-button';
import { useLiquidGlassAvailable } from '@/components/kortix/liquid-glass';
import { MenuButton } from '@/components/kortix/menu-button';
import { Text, TextClassContext } from '@/components/ui/text';
import { loadMaskedView, type MaskedViewComponent } from '@/lib/ui/masked-view';
import { THEME, withAlpha } from '@/lib/utils/theme';
import { useThemePalette } from '@/lib/utils/use-theme-palette';
import { HEADER_TITLE_MAX_FONT_SCALE } from '@/lib/ui/font-scale';

/**
 * The system blur and its mask, only on iOS where the binary has `ExpoBlur`
 * and `RNCMaskedView` (an OTA can reach an older build). Required, not
 * imported: Android and the bun tests never load them (same loader as `PinnedBar`).
 */
const BLUR: { BlurView: typeof import('expo-blur').BlurView; MaskedView: MaskedViewComponent } | null = (() => {
  if (Platform?.OS !== 'ios') return null;
  try {
    const { requireOptionalNativeModule } = require('expo') as typeof import('expo');
    if (requireOptionalNativeModule('ExpoBlur') == null) return null;
    const MaskedView = loadMaskedView();
    if (!MaskedView) return null;
    return {
      BlurView: (require('expo-blur') as typeof import('expo-blur')).BlurView,
      MaskedView,
    };
  } catch {
    return null;
  }
})();

/**
 * How far the blur band reaches below the header buttons. Jay, 2026-12-21:
 * a shorter band, its edge close under the buttons. The band is solid blur to
 * the buttons' middle, then feathers out to this distance below them, so the
 * edge is a soft gradient rather than a line.
 */
const BLUR_BELOW = 10;
/** Blur strength under the header: enough to make scrolled text unreadable. */
const BLUR_INTENSITY = 28;

/** Button offset below the safe area. */
const BUTTON_TOP = 8;
/** `MenuButton`'s box (`header-button.ts`). */
const BUTTON_SIZE = HEADER_BUTTON_PT;
/** The gradient below the header row. Same height as the fade above the chat input. */
const FADE_HEIGHT = 18;
/** Minimum space between the title and the buttons at each end (Jay, 2026-10-20: was 4pt). */
const TITLE_GAP = 12;
/** Crisp floating session title capsule typography (16.5pt / 21pt Semibold, -0.25 tracking). */
const TITLE_TEXT_CLASS = 'font-roobert-semibold text-[16.5px] leading-[21px] tracking-[-0.25px] text-foreground'; // audit:allow mobile floating header title capsule scale (16.5/21/-0.25)
const TITLE_TEXT_STYLE = { fontSize: 16.5, lineHeight: 21, letterSpacing: -0.25 } as const;

/**
 * Space below the safe-area edge that the header strip takes: 8pt offset +
 * the button (44pt iOS, 40pt Android) + 18pt fade. Scrolling content starts here, where the fade ends.
 */
export const FLOATING_MENU_CLEARANCE = BUTTON_TOP + BUTTON_SIZE + FADE_HEIGHT;

interface FloatingMenuButtonProps {
  onPress?: () => void;
  fade?: boolean;
  /** Centred content between the hamburger and `children` (COR-140's thread
   *  title + status). Takes the remaining row width; omit for a plain
   *  hamburger-and-trailing-controls row (project home, connecting). */
  title?: React.ReactNode;
  /** Takes the row's place, over the same blur (Find in chat). */
  replace?: React.ReactNode;
  /** Header controls at the right end of the hamburger's row. */
  children?: React.ReactNode;
}

export function FloatingMenuButton({ onPress, fade = false, title, replace, children }: FloatingMenuButtonProps) {
  const insets = useSafeAreaInsets();
  const palette = useThemePalette();
  const glassy = useLiquidGlassAvailable();
  const background = palette.background;
  const fadeHeight = insets.top + FLOATING_MENU_CLEARANCE;
  // The widths of the row's two ends. Seeded at one button each, so the title
  // does not start full width and jump on the first layout.
  const [leading, setLeading] = React.useState(BUTTON_SIZE);
  const [trailing, setTrailing] = React.useState(BUTTON_SIZE);
  const onLeadingLayout = React.useCallback((e: LayoutChangeEvent) => {
    const next = Math.ceil(e.nativeEvent.layout.width);
    setLeading((prev) => (prev === next ? prev : next));
  }, []);
  const onTrailingLayout = React.useCallback((e: LayoutChangeEvent) => {
    const next = Math.ceil(e.nativeEvent.layout.width);
    setTrailing((prev) => (prev === next ? prev : next));
  }, []);
  const balance = Math.abs(leading - trailing);
  const balanceSpacer = (
    // Shrinks long before the title does (flexShrink is weighted by basis).
    <View style={{ flexBasis: balance, flexShrink: 1000 }} pointerEvents="none" />
  );

  const statusClearStop = Math.min(0.54, Math.max(0.24, (insets.top - 4) / Math.max(fadeHeight, 1)));
  const pillTopStop = Math.min(0.72, Math.max(statusClearStop + 0.12, (insets.top + 16) / Math.max(fadeHeight, 1)));
  const solidEndStop = Math.min(0.86, Math.max(0.4, (fadeHeight - FADE_HEIGHT) / Math.max(fadeHeight, 1)));
  const featherMidStop = Math.min(0.95, solidEndStop + (1 - solidEndStop) * 0.45);

  const scrimColors = React.useMemo(
    () =>
      glassy
        ? ([
            withAlpha(background, 0.62),
            withAlpha(background, 0.26),
            withAlpha(background, 0.06),
            withAlpha(background, 0),
          ] as const)
        : ([
            withAlpha(background, 1),
            withAlpha(background, 0.98),
            withAlpha(background, 0.52),
            withAlpha(background, 0),
          ] as const),
    [glassy, background],
  );
  const scrimLocations = React.useMemo(
    () =>
      glassy
        ? ([0, statusClearStop, pillTopStop, 1] as const)
        : ([0, solidEndStop, featherMidStop, 1] as const),
    [glassy, statusClearStop, pillTopStop, solidEndStop, featherMidStop],
  );

  const formattedTitle =
    typeof title === 'string' ? (
      <Text
        accessibilityRole="header"
        numberOfLines={1}
        maxFontSizeMultiplier={HEADER_TITLE_MAX_FONT_SCALE}
        className="font-roobert-semibold text-foreground"
        style={TITLE_TEXT_STYLE}>
        {title}
      </Text>
    ) : title ? (
      <TextClassContext.Provider value={TITLE_TEXT_CLASS}>{title}</TextClassContext.Provider>
    ) : null;

  const titleNode = formattedTitle;
  const isDark = palette === THEME.dark;
  // iOS: a real blur band behind the status bar and the header row, like the
  // system navigation bar. Scrolled text goes soft before it meets the title.
  const blurHeight = insets.top + BUTTON_TOP + BUTTON_SIZE + BLUR_BELOW;
  const blurSolidStop = (insets.top + BUTTON_TOP + BUTTON_SIZE / 2) / Math.max(blurHeight, 1);

  return (
    <>
      {fade && BLUR ? (
        <View pointerEvents="none" className="absolute inset-x-0 top-0 z-10" style={{ height: blurHeight }}>
          <BLUR.MaskedView
            pointerEvents="none"
            style={StyleSheet.absoluteFill}
            maskElement={
              <LinearGradient
                // Only the mask's alpha counts: full blur to the buttons' middle, then a feather.
                colors={[withAlpha(background, 1), withAlpha(background, 1), withAlpha(background, 0)]}
                locations={[0, blurSolidStop, 1]}
                style={StyleSheet.absoluteFill}
              />
            }>
            <BLUR.BlurView intensity={BLUR_INTENSITY} tint={isDark ? 'dark' : 'light'} style={StyleSheet.absoluteFill} />
          </BLUR.MaskedView>
          {/* A wash of the page over the blur: the band reads as the page, not as grey glass. */}
          <LinearGradient
            colors={[withAlpha(background, 0.78), withAlpha(background, 0.55), withAlpha(background, 0)]}
            locations={[0, blurSolidStop, 1]}
            style={StyleSheet.absoluteFill}
          />
        </View>
      ) : fade ? (
        <View pointerEvents="none" className="absolute inset-x-0 top-0 z-10" style={{ height: fadeHeight }}>
          <LinearGradient colors={scrimColors} locations={scrimLocations} style={StyleSheet.absoluteFill} />
        </View>
      ) : null}
      <View
        className="absolute inset-x-4 z-10 flex-row items-center"
        style={{ top: insets.top + BUTTON_TOP }}
        pointerEvents="box-none">
        {replace ?? (
        <>
        {title ? (
          // Over the whole row, between the measured ends. Two growing
          // spacers centre the title; the balance spacer moves that centre to
          // the screen's. The title's wrapper shrinks, so `numberOfLines`
          // truncates against the real free width. First in the tree, so the
          // ends stay above it for touches.
          <View
            style={[StyleSheet.absoluteFill, { paddingLeft: leading + TITLE_GAP, paddingRight: trailing + TITLE_GAP }]}
            className="flex-row items-center"
            pointerEvents="box-none">
            {trailing > leading ? balanceSpacer : null}
            <View style={{ flexGrow: 1, flexBasis: 0 }} pointerEvents="none" />
            <View style={{ flexShrink: 1, minWidth: 0 }} pointerEvents="box-none">
              {titleNode}
            </View>
            <View style={{ flexGrow: 1, flexBasis: 0 }} pointerEvents="none" />
            {leading > trailing ? balanceSpacer : null}
          </View>
        ) : null}
        <View onLayout={onLeadingLayout}>
          <MenuButton onPress={onPress} />
        </View>
        {/* Pushes `children` to the row's trailing edge. */}
        <View className="flex-1" pointerEvents="none" />
        <View onLayout={onTrailingLayout} className="flex-row items-center">
          {children ? (
            // Keep a plain View here: trailing slots hold non-glass controls
            // (dev Debug pill, badge wrappers, ProjectHeaderActions) that must
            // not be mounted directly inside `UIGlassContainerEffect`.
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: glassy ? 8 : 0 }}>
              {children}
            </View>
          ) : null}
        </View>
        </>
        )}
      </View>
    </>
  );
}
