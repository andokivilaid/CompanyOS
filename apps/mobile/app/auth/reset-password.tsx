/**
 * Set a new password after opening a Supabase password-recovery email link.
 *
 * Matches `app/auth/email.tsx`: `SettingsHeader` (system glass Go back,
 * centred title), plain hairline rows (`PillInput`), one filled pill (tinted
 * Liquid Glass on iOS 26 once valid), and keyboard-safe scroll layout.
 *
 * Leaving the screen before saving signs out the recovery session so an
 * unfinished recovery link can never enter the app. A user with verified TOTP
 * 2FA completes `/auth/mfa` before `authRedirect` routes here.
 */

import * as React from 'react';
import { BackHandler, ScrollView, StyleSheet, View, type TextInputInstance } from 'react-native';
import { Stack, useRouter } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useColorScheme } from 'nativewind';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';

import { GlassButtons } from '@/components/kortix/liquid-glass';
import { PillInput } from '@/components/kortix/pill-input';
import { SettingsHeader } from '@/components/kortix/settings-list';
import { useToast } from '@/components/kortix/toast-provider';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { useAuthContext, useLanguage } from '@/contexts';
import { useSignOutAndRoute } from '@/hooks/useSignOutAndRoute';
import {
  MIN_RECOVERY_PASSWORD_LENGTH,
  validateNewPassword,
} from '@/lib/auth/password-recovery';
import { log } from '@/lib/logger';
import { useThemePalette } from '@/lib/utils/use-theme-palette';

const FIELD_ROW_STYLE = {
  height: 52,
  borderRadius: 0,
  backgroundColor: 'transparent',
  paddingHorizontal: 0,
} as const;

function FieldRow({ children }: { children: React.ReactNode }) {
  return (
    <View>
      {children}
      <View className="bg-border" style={{ height: StyleSheet.hairlineWidth }} />
    </View>
  );
}

export default function ResetPasswordScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { colorScheme } = useColorScheme();
  const palette = useThemePalette();
  const { t } = useLanguage();
  const toast = useToast();
  const { updatePassword } = useAuthContext();
  const { signingOut, signOutAndRoute } = useSignOutAndRoute();

  const [password, setPassword] = React.useState('');
  const [confirmPassword, setConfirmPassword] = React.useState('');
  const [loading, setLoading] = React.useState(false);
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);

  const confirmRef = React.useRef<TextInputInstance>(null);
  const submittingRef = React.useRef(false);

  const busy = loading || signingOut;
  const canSubmit =
    password.length >= MIN_RECOVERY_PASSWORD_LENGTH && confirmPassword.length > 0;

  const handleBack = React.useCallback(async () => {
    if (busy) return;
    const ok = await signOutAndRoute();
    if (!ok) {
      toast.error(
        t('auth.signOutFailed', 'Unable to sign out. Check your connection and try again.')
      );
    }
  }, [busy, signOutAndRoute, t, toast]);

  React.useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      void handleBack();
      return true;
    });
    return () => sub.remove();
  }, [handleBack]);

  const handleSubmit = React.useCallback(async () => {
    if (submittingRef.current || busy) return;
    const validation = validateNewPassword(password, confirmPassword);
    if (validation === 'too_short') {
      setErrorMessage(
        t('auth.passwordTooShort', 'Password must be at least 8 characters')
      );
      return;
    }
    if (validation === 'mismatch') {
      setErrorMessage(t('auth.passwordsDontMatch', "Passwords don't match"));
      return;
    }

    submittingRef.current = true;
    setLoading(true);
    setErrorMessage(null);
    try {
      const res = await updatePassword(password);
      if (!res?.success) {
        setErrorMessage(
          res?.error?.message ||
            t('auth.passwordUpdateFailed', 'Could not update your password. Try again.')
        );
        return;
      }
      toast.success(t('auth.passwordUpdated', 'Password updated'));
      router.replace('/');
    } catch (err: any) {
      log.error('Password update exception:', err);
      setErrorMessage(
        err?.message ||
          t('auth.passwordUpdateFailed', 'Could not update your password. Try again.')
      );
    } finally {
      submittingRef.current = false;
      setLoading(false);
    }
  }, [busy, confirmPassword, password, router, t, toast, updatePassword]);

  const blocked = busy || !canSubmit;
  const submitButton = (
    <Button
      size="lg"
      variant={loading ? 'secondary' : 'default'}
      className="rounded-full"
      disabled={blocked}
      onPress={() => void handleSubmit()}>
      <Text className={loading ? undefined : 'text-primary-foreground'}>
        {loading
          ? t('auth.updatingPassword', 'Updating password…')
          : t('auth.updatePassword', 'Update password')}
      </Text>
    </Button>
  );

  return (
    <>
      <Stack.Screen options={{ headerShown: false, gestureEnabled: false }} />
      <StatusBar style={colorScheme === 'dark' ? 'light' : 'dark'} />

      <View className="flex-1 bg-background">
        <SettingsHeader
          title={t('auth.resetPassword', 'Reset password')}
          onBack={() => void handleBack()}
        />

        <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }}>
          <ScrollView
            bounces={false}
            overScrollMode="never"
            showsVerticalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={{
              flexGrow: 1,
              paddingHorizontal: 20,
              paddingTop: 12,
              paddingBottom: insets.bottom + 16,
            }}>
            <View>
              <FieldRow>
                <PillInput
                  style={FIELD_ROW_STYLE}
                  value={password}
                  onChangeText={(value) => {
                    setPassword(value);
                    setErrorMessage(null);
                  }}
                  placeholder={t('auth.newPasswordPlaceholder', 'New password (8+ characters)')}
                  accessibilityLabel={t('auth.newPassword', 'New password')}
                  secureTextEntry
                  textContentType="newPassword"
                  autoComplete="new-password"
                  editable={!busy}
                  returnKeyType="next"
                  submitBehavior="submit"
                  onSubmitEditing={() => confirmRef.current?.focus()}
                />
              </FieldRow>

              <FieldRow>
                <PillInput
                  ref={confirmRef}
                  style={FIELD_ROW_STYLE}
                  value={confirmPassword}
                  onChangeText={(value) => {
                    setConfirmPassword(value);
                    setErrorMessage(null);
                  }}
                  placeholder={t('auth.confirmPasswordPlaceholder', 'Confirm your password')}
                  accessibilityLabel={t('auth.confirmPassword', 'Confirm your password')}
                  secureTextEntry
                  textContentType="newPassword"
                  autoComplete="new-password"
                  editable={!busy}
                  returnKeyType="go"
                  onSubmitEditing={() => void handleSubmit()}
                />
              </FieldRow>

              {errorMessage ? (
                <Text variant="muted" className="mt-3 text-destructive" accessibilityRole="alert">
                  {errorMessage}
                </Text>
              ) : null}

              <View className="mt-6">
                {blocked ? (
                  submitButton
                ) : (
                  <GlassButtons tintColor={palette.primary} radius={24}>
                    {submitButton}
                  </GlassButtons>
                )}
              </View>
            </View>
          </ScrollView>
        </KeyboardAvoidingView>
      </View>
    </>
  );
}
