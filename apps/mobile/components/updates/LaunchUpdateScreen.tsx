/**
 * The launch screen while an over-the-air update installs: the splash's mark
 * and background, plus one line at the bottom centre.
 *
 * `OtaUpdateManager` downloads; this screen decides whether the launch waits
 * for it. It waits only when the update was found while the native splash was
 * still up (`shouldInstallAtLaunch`), then reloads into the new version. A
 * failed or slow download (`LAUNCH_INSTALL_TIMEOUT_MS`) opens the app as it
 * is, and the update applies on the next cold start. Launches with no update
 * never see it and never wait.
 */

import { useEffect, useState } from 'react';
import { BackHandler, Image, Platform, StyleSheet, View } from 'react-native';
import Animated, { FadeIn, ReduceMotion } from 'react-native-reanimated';
import { getLinkingURL } from 'expo-linking';
import * as Updates from 'expo-updates';
import { useColorScheme } from 'nativewind';
import { useTranslation } from 'react-i18next';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { KortixLogo } from '@/components/kortix/KortixLogo';
import { Text } from '@/components/ui/text';
import { log } from '@/lib/logger';
import { getNotifications } from '@/lib/notifications/registration';
import {
  LAUNCH_INSTALL_TIMEOUT_MS,
  reloadScreenImageOption,
  shouldInstallAtLaunch,
  wasLaunchedFromNotification,
} from '@/lib/updates/launch-update';
import { THEME, toHexColor } from '@/lib/utils/theme';
import { useBootStore } from '@/stores/boot-store';
import { usePushStore } from '@/stores/push-store';

/** `imageWidth` of the native splash (app.json). */
const MARK_SIZE = 80;

const SPLASH_IMAGE = {
  light: require('@/assets/images/splash.png'),
  dark: require('@/assets/images/splash-dark.png'),
} as const;

/** The screen itself, without the update logic (also `/update-preview`). */
export function LaunchUpdateView({ onLayout }: { onLayout?: () => void }) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const { colorScheme } = useColorScheme();

  return (
    <View
      onLayout={onLayout}
      style={[StyleSheet.absoluteFill, { zIndex: 9999 }]}
      className="items-center justify-center bg-background">
      <KortixLogo size={MARK_SIZE} color={colorScheme === 'dark' ? 'dark' : 'light'} />
      <Animated.View
        entering={FadeIn.duration(200).reduceMotion(ReduceMotion.System)}
        style={{ position: 'absolute', left: 24, right: 24, bottom: insets.bottom + 24 }}>
        <Text variant="muted" className="text-center" accessibilityLiveRegion="polite">
          {t('appUpdate.installing')}
        </Text>
      </Animated.View>
    </View>
  );
}

function openedFromOutside(): boolean {
  return (
    getLinkingURL() != null ||
    wasLaunchedFromNotification() ||
    usePushStore.getState().pendingOpen != null ||
    getNotifications()?.getLastNotificationResponse() != null
  );
}

export function LaunchUpdateScreen({ onReady }: { onReady: () => void }) {
  const { isUpdateAvailable, isUpdatePending, downloadError, restartCount } = Updates.useUpdates();
  const splashHidden = useBootStore((s) => s.splashHidden);
  const { colorScheme } = useColorScheme();
  const scheme = colorScheme === 'dark' ? 'dark' : 'light';
  const [phase, setPhase] = useState<'idle' | 'installing' | 'done'>('idle');

  const updateFound = isUpdateAvailable || isUpdatePending;
  useEffect(() => {
    if (phase !== 'idle' || !updateFound) return;
    const install = shouldInstallAtLaunch({
      enabled: !__DEV__ && Updates.isEnabled,
      updateFound,
      splashHidden,
      restartCount,
      openedFromOutside: openedFromOutside(),
    });
    setPhase(install ? 'installing' : 'done');
  }, [phase, updateFound, splashHidden, restartCount]);

  useEffect(() => {
    const installing = phase === 'installing';
    useBootStore.getState().setOtaInstalling(installing);
    return () => {
      if (installing) useBootStore.getState().setOtaInstalling(false);
    };
  }, [phase]);

  // Trap Android hardware/gesture Back while an OTA update is installing at launch.
  useEffect(() => {
    if (phase !== 'installing' || Platform.OS !== 'android') return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => true);
    return () => subscription.remove();
  }, [phase]);

  useEffect(() => {
    if (phase !== 'installing') return;
    const timer = setTimeout(() => setPhase('done'), LAUNCH_INSTALL_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [phase]);

  useEffect(() => {
    if (phase !== 'installing') return;
    if (downloadError) {
      setPhase('done');
      return;
    }
    if (!isUpdatePending) return;
    const image = reloadScreenImageOption(
      Platform.OS,
      Image.resolveAssetSource(SPLASH_IMAGE[scheme])?.uri,
      MARK_SIZE,
    );
    Updates.reloadAsync({
      // The same mark on the same background, so the restart does not flash.
      reloadScreenOptions: {
        backgroundColor: toHexColor(THEME[scheme].background),
        ...(image ? { image } : null),
        spinner: { enabled: false },
      },
    }).catch((error) => {
      log.error('❌ OTA: Could not restart into the update:', error);
      setPhase('done');
    });
  }, [phase, isUpdatePending, downloadError, scheme]);

  return phase === 'installing' ? <LaunchUpdateView onLayout={onReady} /> : null;
}
