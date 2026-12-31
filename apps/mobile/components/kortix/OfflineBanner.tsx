/**
 * Global connectivity pill. Slides down to just under the page header when the backend is
 * unreachable ("No internet connection") and briefly flashes a green
 * "Back online" when it recovers, then slides away. Overlay-positioned so it
 * never disturbs the navigator layout; non-interactive (taps pass through).
 * It sits BELOW the header row: a full-width bar hid the page title and the
 * menu button for as long as the connection was down.
 *
 * Defers the initial reachability probe until the native splash has hidden so
 * boot API requests get full priority, and returns `null` whenever hidden so
 * no invisible `Animated.View` sits mounted at the root.
 */

import { useEffect, useRef, useState } from 'react';
import { Animated, StyleSheet, View } from 'react-native';
import { useReduceMotion } from '@/lib/ui/reduce-motion';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useColorScheme } from 'nativewind';
import { WifiSlashIcon as WifiOff, WifiHighIcon as Wifi } from '@/lib/icons';
import { FullWindowOverlay } from '@/components/kortix/full-window-overlay';
import { Text } from '@/components/ui/text';
import { THEME, withAlpha } from '@/lib/utils/theme';
import { useOnlineStatus } from '@/lib/network/use-online-status';
import { useBootStore } from '@/stores/boot-store';

/** The header row's height under the status bar (`FLOATING_MENU_CLEARANCE` minus its gap). */
const HEADER_ROW = 52;
const HIDDEN_Y = -200;

type Mode = 'hidden' | 'offline' | 'reconnected';

export function OfflineBanner() {
  const splashHidden = useBootStore((s) => s.splashHidden);
  if (!splashHidden) return null;
  return <OfflineBannerActive />;
}

function OfflineBannerActive() {
  const online = useOnlineStatus();
  const insets = useSafeAreaInsets();
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const reduceMotion = useReduceMotion();

  const [mode, setMode] = useState<Mode>('hidden');
  const [rendered, setRendered] = useState(false);
  const modeRef = useRef<Mode>('hidden');
  modeRef.current = mode;
  const wasOffline = useRef(false);
  const [translateY] = useState(() => new Animated.Value(HIDDEN_Y));

  // Drive the banner state from connectivity transitions.
  useEffect(() => {
    if (!online) {
      wasOffline.current = true;
      setRendered(true);
      setMode('offline');
    } else if (wasOffline.current) {
      wasOffline.current = false;
      setRendered(true);
      setMode('reconnected');
      const t = setTimeout(() => setMode('hidden'), 1800);
      return () => clearTimeout(t);
    }
  }, [online]);

  // Slide in/out (snap immediately under OS Reduce Motion), unmounting once slid away.
  useEffect(() => {
    if (!rendered) return;
    const toValue = mode === 'hidden' ? HIDDEN_Y : 0;
    if (reduceMotion) {
      translateY.setValue(toValue);
      if (mode === 'hidden') setRendered(false);
      return;
    }
    const anim = Animated.spring(translateY, {
      toValue,
      useNativeDriver: true,
      damping: 19,
      stiffness: 190,
      mass: 0.75,
    });
    anim.start(({ finished }) => {
      if (finished && modeRef.current === 'hidden') {
        setRendered(false);
      }
    });
    return () => anim.stop();
  }, [mode, rendered, translateY, reduceMotion]);

  if (!rendered && mode === 'hidden') return null;

  const offline = mode === 'offline';

  // The pill is an absolute overlay above the whole navigator, so it MUST stay
  // opaque: an opaque theme background carries the tint layer below.
  const base = isDark ? THEME.dark.background : THEME.light.background;
  const accent = THEME.accent[isDark ? 'dark' : 'light'];
  // Standard /15 status tint over the opaque page surface.
  const tint = offline
    ? withAlpha(isDark ? THEME.dark.destructive : THEME.light.destructive, 0.15)
    : withAlpha(accent.green, 0.15);
  // Foreground: the state's accent in both themes. `destructive` and
  // `accent.green` both have a per-theme value (J-7). Keep the status signal
  // in the text, not only in the low-alpha tint.
  const fg = offline
    ? (isDark ? THEME.dark.destructive : THEME.light.destructive)
    : accent.green;

  return (
    <FullWindowOverlay>
      <Animated.View
        pointerEvents="none"
        accessibilityRole="alert"
        accessibilityLiveRegion="polite"
        style={{ position: 'absolute', top: insets.top + HEADER_ROW, left: 16, right: 16, alignItems: 'center', zIndex: 9999, transform: [{ translateY }] }}
      >
        <View style={{ paddingVertical: 6, paddingHorizontal: 14, borderRadius: 999, overflow: 'hidden', backgroundColor: base }}>
          <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: tint }]} />
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7 }}>
            {offline ? <WifiOff size={14} color={fg} /> : <Wifi size={14} color={fg} />}
            <Text variant="small" className="leading-5" style={{ color: fg }}>
              {offline ? 'No internet connection' : 'Back online'}
            </Text>
          </View>
        </View>
      </Animated.View>
    </FullWindowOverlay>
  );
}
