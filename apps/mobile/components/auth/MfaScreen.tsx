/**
 * TOTP step-up: a session with a verified TOTP factor enters the code from the
 * authenticator app before it reaches the app (lib/auth/mfa). The routing
 * gates (`AuthProtection`, the auth layout, the start screen) send it here and
 * on to `/` once auth-js reports the aal2 session.
 *
 * A small title at the left edge with Sign out at the right, the request and six rings in
 * the middle, the app's own number pad below (components/kortix/number-pad).
 * The sixth digit submits, so there is no Verify button. A failed check buzzes
 * and clears the code, so the next one can be typed at once. No back button:
 * the only way out is Sign out, which signs this device out.
 *
 * `preview` (dev builds, `/mfa-preview` from the Debug page): the same screen
 * outside the auth gates, which send any session that owes no code away from
 * `/auth/mfa`. Verify is fake (`000000` passes, anything else is a wrong code)
 * and Sign out only goes back, so the screen can be checked while
 * signed in.
 */

import * as React from 'react';
import { ScrollView, View } from 'react-native';
import { Stack, useRouter } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useColorScheme } from 'nativewind';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import * as Clipboard from 'expo-clipboard';

import { CODE_LENGTH, CodeDots, codeDigits } from '@/components/kortix/code-dots';
import { NumberPad } from '@/components/kortix/number-pad';
import { useToast } from '@/components/kortix/toast-provider';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { useAuthContext } from '@/contexts';
import { haptics } from '@/lib/haptics';
import { useSignOutAndRoute } from '@/hooks/useSignOutAndRoute';

type VerifyTotp = ReturnType<typeof useAuthContext>['verifyTotp'];

const previewVerify: VerifyTotp = async (code) => {
  await new Promise((resolve) => setTimeout(resolve, 600));
  return code === '000000' ? null : { code: 'mfa_verification_failed' };
};

export function MfaScreen({ preview = false }: { preview?: boolean }) {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { colorScheme } = useColorScheme();
  const { t } = useTranslation();
  const toast = useToast();
  const auth = useAuthContext();
  const verifyTotp = preview ? previewVerify : auth.verifyTotp;

  const [code, setCode] = React.useState('');
  const [verifying, setVerifying] = React.useState(false);
  const { signingOut, signOutAndRoute } = useSignOutAndRoute();
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);

  // Refs, not state: two quick taps can land before the next render.
  const codeRef = React.useRef('');
  const checking = React.useRef(false);

  const changeCode = React.useCallback(
    async (digits: string) => {
      if (checking.current) return;
      codeRef.current = digits;
      setCode(digits);
      setErrorMessage(null);
      if (digits.length < CODE_LENGTH) return;

      checking.current = true;
      setVerifying(true);
      let error: { code?: string } | null = null;
      try {
        error = await verifyTotp(digits);
      } catch {
        error = {};
      } finally {
        checking.current = false;
        setVerifying(false);
      }
      // Success: the routing gates leave this screen (preview: go back).
      if (!error) {
        if (preview) router.back();
        return;
      }
      haptics.error();
      codeRef.current = '';
      setCode('');
      setErrorMessage(
        t(error.code === 'mfa_verification_failed' ? 'auth.mfa.invalidCode' : 'auth.mfa.verifyFailed')
      );
    },
    [verifyTotp, t, preview, router]
  );

  const handlePaste = React.useCallback(async () => {
    const digits = codeDigits(await Clipboard.getStringAsync().catch(() => ''));
    if (digits) void changeCode(digits);
    else haptics.error();
  }, [changeCode]);

  const handleSignOut = React.useCallback(async () => {
    if (preview) {
      router.back();
      return;
    }
    const ok = await signOutAndRoute();
    if (!ok) {
      toast.error(t('auth.signOutFailed'));
    }
  }, [signOutAndRoute, preview, router, t, toast]);

  const busy = verifying || signingOut;

  return (
    <>
      <Stack.Screen options={{ headerShown: false, gestureEnabled: false }} />
      <StatusBar style={colorScheme === 'dark' ? 'light' : 'dark'} />

      <ScrollView
        className="flex-1 bg-background"
        bounces={false}
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{
          flexGrow: 1,
          paddingHorizontal: 24,
          paddingTop: insets.top + 8,
          paddingBottom: insets.bottom + 16,
        }}>
        <View className="min-h-10 flex-row items-center justify-between gap-2">
          <Text className="flex-1 font-roobert-medium" numberOfLines={1} accessibilityRole="header">
            {t('auth.mfa.title')}
          </Text>
          <Button
            variant="ghost"
            size="sm"
            className="-mr-3 rounded-full"
            disabled={busy}
            onPress={() => void handleSignOut()}>
            <Text className="text-muted-foreground">{t('auth.signOut')}</Text>
          </Button>
        </View>

        <View className="flex-1 items-center justify-center py-4">
          <Text variant="h3" className="max-w-xs text-center">
            {t('auth.mfa.enterCode')}
          </Text>
          <View className="mt-5">
            <CodeDots
              value={code}
              onChangeText={(digits) => void changeCode(digits)}
              invalid={!!errorMessage}
              editable={!busy}
              accessibilityLabel={t('auth.mfa.codeLabel')}
            />
          </View>
          {/* Reserve at least two lines while allowing Large Text to expand cleanly. */}
          <View className="mt-3 min-h-10 max-w-xs">
            <Text
              variant="muted"
              className={errorMessage ? 'text-center text-destructive' : 'text-center'}
              accessibilityLiveRegion="polite">
              {errorMessage ?? (verifying ? t('auth.mfa.verifying') : '')}
            </Text>
          </View>
        </View>

        <NumberPad
          onDigit={(digit) => {
            if (codeRef.current.length < CODE_LENGTH) void changeCode(codeRef.current + digit);
          }}
          onDelete={() => void changeCode(codeRef.current.slice(0, -1))}
          onPaste={() => void handlePaste()}
          canDelete={code.length > 0}
          disabled={busy}
          deleteLabel={t('common.delete')}
          pasteLabel={t('auth.mfa.paste')}
        />
      </ScrollView>
    </>
  );
}
