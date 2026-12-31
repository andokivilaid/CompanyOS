/**
 * Auth welcome screen: the web sign-in page's blue dither band (DitherBand)
 * falling from the top, the Kortix symbol in the free space, the welcome line,
 * the ways to sign in.
 *
 * The first way in is the one filled pill, the rest are outlined. Google and
 * Apple (iOS) sign in from here; email and SSO push the email form
 * (app/auth/email.tsx). A private deployment shows only the providers its web
 * auth page shows, and SSO only when its Supabase has SAML on
 * (lib/auth/auth-config).
 *
 * The quiet last row opens the private-deployment sheet
 * (components/auth/DeploymentSheet) and names the host once one is chosen.
 */

import * as React from 'react';
import { View, Platform, ScrollView, useWindowDimensions } from 'react-native';
import { useRouter, Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useColorScheme } from 'nativewind';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useIsFocused } from 'expo-router/react-navigation';

import { DitherBand } from '@/components/animations/dither-band';
import { DeploymentSheet } from '@/components/auth/DeploymentSheet';
import { AppleIcon, GoogleIcon } from '@/components/icons/auth-icons';
import { KortixLogo } from '@/components/kortix/KortixLogo';
import { PlatformFullWidthButton } from '@/components/kortix/platform-button';
import type { SheetRef } from '@/components/kortix/sheet';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { useAuthContext } from '@/contexts';
import { useOAuthSignIn } from '@/hooks/useOAuthSignIn';
import { appleEnabled, googleEnabled } from '@/lib/auth/auth-config';
import { fetchSsoEnabled } from '@/lib/deployment/deployment';
import { activeDeployment } from '@/lib/deployment/store';
import { BuildingsIcon, EnvelopeIcon } from '@/lib/icons';
import { THEME } from '@/lib/utils/theme';

export default function AuthScreen() {
  const router = useRouter();
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  // NativeWind's resolved scheme drives the CSS variables behind every
  // Button fill, so the screen's own colors read from the same source.
  const { colorScheme } = useColorScheme();
  const scheme = colorScheme === 'dark' ? 'dark' : 'light';
  const colors = THEME[scheme];
  const { isAuthenticated, mfaRequired, passwordRecoveryRequired } = useAuthContext();
  const { pending: oauthPending, error: oauthError, signInWith } = useOAuthSignIn();
  const deploymentSheetRef = React.useRef<SheetRef>(null);
  // Kortix Cloud always offers SSO. A private deployment offers it when its
  // Supabase has SAML on (the web auth page's own check).
  const [ssoEnabled, setSsoEnabled] = React.useState(!activeDeployment);
  React.useEffect(() => {
    if (!activeDeployment) return;
    let active = true;
    void fetchSsoEnabled(activeDeployment, (url, init) => fetch(url, init)).then((enabled) => {
      if (active) setSsoEnabled(enabled);
    });
    return () => {
      active = false;
    };
  }, []);

  // Already-signed-in users never see auth; sessions awaiting MFA or password
  // recovery stay on their auth step via AuthLayout/AuthProtection.
  React.useEffect(() => {
    if (isAuthenticated && !mfaRequired && !passwordRecoveryRequired) router.replace('/');
  }, [isAuthenticated, mfaRequired, passwordRecoveryRequired, router]);

  // The auth stack keeps this screen mounted under the email screen; the
  // dither stops while it is covered.
  const isFocused = useIsFocused();
  // The symbol: a quarter of the width, less on a short screen.
  const symbolSize = Math.round(Math.min(width * 0.26, height * 0.13, 120));

  return (
    <>
      <Stack.Screen options={{ headerShown: false, gestureEnabled: false }} />
      <StatusBar style={scheme === 'dark' ? 'light' : 'dark'} />
      <ScrollView
        style={{ flex: 1, backgroundColor: colors.background }}
        contentContainerStyle={{
          flexGrow: 1,
          paddingHorizontal: 24,
          paddingBottom: insets.bottom + 8,
        }}
        bounces={false}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled">
        <DitherBand width={width} topInset={insets.top} color={colors.ring} paused={!isFocused} />

        <View
          className="flex-1 items-center justify-center"
          style={{ paddingTop: insets.top, minHeight: insets.top + 200 }}>
          {/* `color` names the background it sits on: dark → white mark. */}
          <KortixLogo
            size={symbolSize}
            color={scheme}
            accessible
            accessibilityRole="image"
            accessibilityLabel="Kortix"
          />
        </View>

        <Text variant="h1" className="mb-12 font-roobert">
          {'Welcome to\nKortix CompanyOS'}
        </Text>

        {oauthError ? (
          <Text variant="muted" className="mb-4 text-center text-destructive" accessibilityRole="alert">
            {oauthError}
          </Text>
        ) : null}

        {/* Equal size and place, so Apple is as easy to pick as Google (App
            Store guideline 4.8). Pending is an inline disabled state: the label
            says it, the icon stays (KRTX-244). */}
        <View className="gap-3">
          {googleEnabled && (
            <PlatformFullWidthButton
              size="xl"
              label={oauthPending === 'google' ? 'Opening Google…' : 'Continue with Google'}
              leadingPosition="inline"
              leading={<GoogleIcon size={20} />}
              disabled={!!oauthPending}
              onPress={() => void signInWith('google')}
            />
          )}

          {appleEnabled && Platform.OS === 'ios' && (
            <PlatformFullWidthButton
              size="xl"
              variant={googleEnabled ? 'outline' : 'default'}
              label={oauthPending === 'apple' ? 'Opening Apple…' : 'Continue with Apple'}
              leadingPosition="inline"
              leading={<AppleIcon size={20} color={googleEnabled ? colors.foreground : colors.primaryForeground} />}
              disabled={!!oauthPending}
              onPress={() => void signInWith('apple')}
            />
          )}

          <PlatformFullWidthButton
            size="xl"
            variant="outline"
            label="Continue with email"
            leadingPosition="inline"
            leading={<Icon as={EnvelopeIcon} size={20} className="text-foreground" />}
            disabled={!!oauthPending}
            onPress={() => router.push('/auth/email')}
          />

          {ssoEnabled && (
            <PlatformFullWidthButton
              size="xl"
              variant="outline"
              label="Continue with SSO"
              leadingPosition="inline"
              leading={<Icon as={BuildingsIcon} size={20} className="text-foreground" />}
              disabled={!!oauthPending}
              onPress={() => router.push('/auth/email?method=sso')}
            />
          )}
        </View>

        <Button
          variant="ghost"
          size="sm"
          className="mt-3 self-center rounded-full"
          disabled={!!oauthPending}
          onPress={() => deploymentSheetRef.current?.open()}>
          <Text className="text-muted-foreground">
            {activeDeployment ? new URL(activeDeployment.origin).host : 'Self-hosted'}
          </Text>
        </Button>
      </ScrollView>
      <DeploymentSheet ref={deploymentSheetRef} />
    </>
  );
}
