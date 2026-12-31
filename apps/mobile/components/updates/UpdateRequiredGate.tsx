/**
 * Minimum-version gate (P4.6). Reads the API's mobile release policy
 * (`GET /v1/clients/mobile`, public: it runs before login) and covers the app
 * with a blocking "Update required" screen when this binary is older than
 * `minimum_version`. Mounted once in `app/_layout.tsx`, over the navigator.
 *
 * Fails open: an error, a non-200 answer, a null or unparsable minimum, or an
 * unknown own version never shows the gate. The gate lives in the JS bundle,
 * so an OTA update delivers it to every build with the same `runtimeVersion`.
 *
 * The policy refetches on return to the foreground once it is 5 minutes old
 * (the query client's `focusManager` follows `AppState`).
 */

import { useContext, useEffect } from 'react';
import * as RN from 'react-native';
import { Platform, ScrollView, StyleSheet, View } from 'react-native';
import Constants from 'expo-constants';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { compareSemver, getMobileClientPolicy } from '@kortix/sdk';

import { FullWindowOverlay } from '@/components/kortix/full-window-overlay';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { log } from '@/lib/logger';
import { openLink } from '@/lib/utils/open-link';
import { useBootStore } from '@/stores/boot-store';

const POLICY_STALE_MS = 5 * 60 * 1000;

async function openStoreUrl(storeUrl: string): Promise<void> {
  try {
    if (RN.Linking?.openURL) {
      await RN.Linking.openURL(storeUrl);
      return;
    }
  } catch {
    // Fall back to the in-app browser if the store app handoff fails.
  }
  await openLink(storeUrl);
}

export function UpdateRequiredGate() {
  const { t } = useTranslation();
  const insets = useContext(SafeAreaInsetsContext);
  const splashHidden = useBootStore((s) => s.splashHidden);
  const otaInstalling = useBootStore((s) => s.otaInstalling);
  const { data: policy } = useQuery({
    queryKey: ['client-policy', 'mobile'],
    queryFn: ({ signal }) => getMobileClientPolicy({ signal }),
    enabled: splashHidden && !otaInstalling,
    staleTime: POLICY_STALE_MS,
    refetchOnWindowFocus: true,
    retry: 1,
  });

  const appVersion = Constants.nativeAppVersion ?? Constants.expoConfig?.version;
  const below =
    !!appVersion && !!policy?.minimum_version && compareSemver(appVersion, policy.minimum_version) === -1;
  const blocking = !!policy && below;

  // Trap the Android hardware/gesture back button while the update gate is active.
  useEffect(() => {
    if (!blocking || Platform.OS !== 'android') return;
    const subscription = RN.BackHandler?.addEventListener?.('hardwareBackPress', () => true);
    return () => subscription?.remove();
  }, [blocking]);

  if (!blocking) return null;

  const storeUrl = Platform.OS === 'ios' ? policy.store_url_ios : Platform.OS === 'android' ? policy.store_url_android : null;
  const topInset = insets?.top ?? 0;
  const bottomInset = insets?.bottom ?? 0;

  return (
    <FullWindowOverlay>
      <View style={[StyleSheet.absoluteFill, { zIndex: 10000 }]} className="bg-background">
        <ScrollView
          bounces={false}
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{
            flexGrow: 1,
            alignItems: 'center',
            justifyContent: 'center',
            gap: 12,
            paddingHorizontal: 24,
            paddingTop: topInset + 24,
            paddingBottom: bottomInset + 24,
          }}>
          <Text variant="h4" className="text-center">
            {t('updateRequired.title')}
          </Text>
          <Text variant="muted" className="text-center">
            {t(storeUrl ? 'updateRequired.body' : 'updateRequired.bodyNoStore')}
          </Text>
          {storeUrl ? (
            <Button
              size="lg"
              className="mt-3 rounded-full"
              onPress={() => openStoreUrl(storeUrl).catch((error) => log.error('❌ Update: cannot open the store:', error))}>
              <Text>{t('updateRequired.button')}</Text>
            </Button>
          ) : null}
        </ScrollView>
      </View>
    </FullWindowOverlay>
  );
}
