/**
 * FadeEdges — a scroll view's content fading out at its top and bottom edges
 * (the workspace switcher's list; Jay, 2026-11-11).
 *
 * - iOS: uses an alpha mask (`@react-native-masked-view/masked-view`, required
 *   lazily) because an iOS 26 native sheet sits on system Liquid Glass with no
 *   solid colour to fade to.
 * - Android / other: renders children directly with lightweight top/bottom
 *   `LinearGradient` overlays using the surface background color (never
 *   `RNCMaskedView`, which forces full-ScrollView offscreen `ARGB_8888` bitmap
 *   compositing on every scroll frame).
 *
 * Pad the scroll content by at least the edge size, so the first and last rows
 * can rest outside the fade.
 */
import * as React from 'react';
import { Platform, StyleSheet, View, type ViewStyle } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';

import { useSheetBackground } from '@/components/kortix/sheet';
import { SurfaceContext } from '@/components/kortix/surface-context';
import { loadMaskedView } from '@/lib/ui/masked-view';
import { withAlpha } from '@/lib/utils/theme';
import { useThemePalette } from '@/lib/utils/use-theme-palette';

/** Only the mask's alpha counts: opaque shows the content, clear hides it. */
const OPAQUE = 'black';
const CLEAR = 'rgba(0,0,0,0)'; // hex-allowlist: mask alpha only (black at 0 alpha), never drawn as a colour

interface FadeEdgesProps {
  /** Height of the top fade, in points. */
  top?: number;
  /** Height of the bottom fade, in points. */
  bottom?: number;
  /** Explicit surface background override for Android gradient fades. */
  background?: string;
  style?: ViewStyle;
  children: React.ReactNode;
}

function IosFadeEdges({ top = 16, bottom = 24, style, children }: FadeEdgesProps) {
  const Masked = loadMaskedView();
  if (!Masked) return <View style={[{ flex: 1 }, style]}>{children}</View>;
  return (
    <Masked
      style={[{ flex: 1 }, style] as unknown as ViewStyle}
      maskElement={
        <View style={StyleSheet.absoluteFill}>
          <LinearGradient colors={[CLEAR, OPAQUE]} style={{ height: top }} />
          <View style={{ flex: 1, backgroundColor: OPAQUE }} />
          <LinearGradient colors={[OPAQUE, CLEAR]} style={{ height: bottom }} />
        </View>
      }>
      {children}
    </Masked>
  );
}

function GradientFadeEdges({ top = 16, bottom = 24, background, style, children }: FadeEdgesProps) {
  const surface = React.useContext(SurfaceContext);
  const sheetBg = useSheetBackground();
  const palette = useThemePalette();
  const fadeBg = background ?? (surface === 'page' ? palette.background : sheetBg);

  return (
    <View style={[{ flex: 1 }, style]}>
      {children}
      {top > 0 ? (
        <LinearGradient
          pointerEvents="none"
          colors={[withAlpha(fadeBg, 1), withAlpha(fadeBg, 0)]}
          style={{ position: 'absolute', top: 0, left: 0, right: 0, height: top }}
        />
      ) : null}
      {bottom > 0 ? (
        <LinearGradient
          pointerEvents="none"
          colors={[withAlpha(fadeBg, 0), withAlpha(fadeBg, 1)]}
          style={{ position: 'absolute', bottom: 0, left: 0, right: 0, height: bottom }}
        />
      ) : null}
    </View>
  );
}

export function FadeEdges(props: FadeEdgesProps) {
  if (Platform.OS === 'ios') return <IosFadeEdges {...props} />;
  return <GradientFadeEdges {...props} />;
}
