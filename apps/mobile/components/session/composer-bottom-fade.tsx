/**
 * composer-bottom-fade — the page background fading in at the screen's bottom
 * edge, behind a floating composer. It is the project drawer's bottom-bar fade
 * (`ProjectLeftDrawer`: inset + 16pt gap + 44pt controls + 36pt above them,
 * alpha 0 → 0.85 → 1) at `COMPOSER_FADE_SCALE` of its height. The live thread
 * (`SessionPage`) and the waking thread (`SessionConnecting`) both use it.
 */
import { StyleSheet, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';

import { LIQUID_GLASS_AVAILABLE, useLiquidGlassAvailable } from '@/components/kortix/liquid-glass';
import { withAlpha } from '@/lib/utils/theme';

const useGlass =
  typeof useLiquidGlassAvailable === 'function' ? useLiquidGlassAvailable : () => LIQUID_GLASS_AVAILABLE;

/** Height above the bottom safe-area inset covered by the feathered fade behind the composer. */
const COMPOSER_FADE_ABOVE_INSET = 128;

/** The composer's own gap under its card: `pb-3` in `SessionChatInput`, and its gap above the keyboard. */
const COMPOSER_GAP = 12;

/**
 * The padding under a thread composer's `pb-3` at rest (KRTX-2930). The card
 * rests on the safe-area line: `max(inset, 12)` from the screen edge, never
 * `inset + 12`. The inset already holds the home indicator's clearance, so the
 * 12pt gap is not stacked on top of it. Project home uses the same rule.
 */
export function composerSafeAreaPadding(insetBottom: number): number {
  return Math.max(0, insetBottom - COMPOSER_GAP);
}

export function ComposerBottomFade({
  background,
  bottomInset,
  testID,
}: {
  /** The page background the thread sits on. */
  background: string;
  /** The safe-area inset under the composer. */
  bottomInset: number;
  testID?: string;
}) {
  const glassy = useGlass();
  const height = bottomInset + COMPOSER_FADE_ABOVE_INSET;
  // Transition to opaque page background at the bottom edge of the composer so
  // scrolled transcript lines dissolve cleanly and never peek out chopped under
  // the home-indicator strip.
  const solidStart = Math.max(0.68, Math.min(0.86, 1 - (bottomInset + 6) / Math.max(height, 1)));
  return (
    <View
      testID={testID}
      pointerEvents="none"
      style={{ position: 'absolute', right: 0, bottom: 0, left: 0, height }}>
      <LinearGradient
        colors={
          glassy
            ? [
                withAlpha(background, 0),
                withAlpha(background, 0.55),
                withAlpha(background, 0.92),
                withAlpha(background, 1),
              ]
            : [
                withAlpha(background, 0),
                withAlpha(background, 0.7),
                withAlpha(background, 0.96),
                withAlpha(background, 1),
              ]
        }
        locations={[0, 0.38, solidStart - 0.08, solidStart]}
        style={StyleSheet.absoluteFill}
      />
    </View>
  );
}
