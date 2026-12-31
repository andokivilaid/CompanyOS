/**
 * Email auth screen — sign in or create an account with email.
 *
 * Pushed from the welcome screen's "Continue with email". The app's header
 * (system glass Go back, centred title), the fields as plain rows on the page
 * colour with a hairline under each, one filled button. Everything else is
 * a quiet text button: the other sign-in method and "Forgot password?" under
 * the button, the account switch at the bottom.
 * Google and Apple live only on the welcome screen.
 *
 * Email methods come from env (lib/auth/auth-config): an emailed sign-in link
 * and/or a password. The email carries the link only, never a code: the link
 * opens the app signed in (`kortix://auth/callback`, handled by app/_layout).
 * The "check your email" step replaces the form in place; back returns to it.
 *
 * `?method=sso` (the welcome screen's "Continue with SSO", self-hosted instances):
 * the email alone, then the domain's identity provider in the browser.
 *
 * SSO required (KRTX-1716, lib/auth/sso-required): before a password, link,
 * sign-up or password-reset attempt the screen asks the API whether the
 * email's domain requires single sign-on. If it does, GoTrue is not called:
 * the SSO form replaces the form, the email kept, with the reason above it.
 * `?reason=sso_required&email=` opens the screen that way after the root
 * layout signs out a session the API refused with 403 `sso_required`. The SSO
 * form holds for that address only: an edited email gets the form back.
 */

import * as React from 'react';
import { BackHandler, ScrollView, StyleSheet, View, type TextInputInstance } from 'react-native';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useColorScheme } from 'nativewind';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import * as Haptics from 'expo-haptics';
import { checkAccessEmail } from '@kortix/sdk';

import { GlassButtons } from '@/components/kortix/liquid-glass';
import { PillInput } from '@/components/kortix/pill-input';
import { SettingsHeader } from '@/components/kortix/settings-list';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { API_URL } from '@/api/config';
import { useAuthContext, useLanguage } from '@/contexts';
import { magicLinkEnabled, passwordEnabled, type AuthMethod } from '@/lib/auth/auth-config';
import { mfaChallengeRequired } from '@/lib/auth/mfa';
import { emailRequiresSso } from '@/lib/auth/sso-required';
import { log } from '@/lib/logger';
import { useThemePalette } from '@/lib/utils/use-theme-palette';

/** A field is a plain row: no fill, no radius, its text on the page margin. */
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

const MIN_PASSWORD_LENGTH = 8;

const friendlySignInError = (msg?: string): string => {
  if (!msg) return 'Could not sign in.';
  if (msg.includes('Invalid login credentials')) return 'Incorrect email or password.';
  if (msg.includes('Email not confirmed')) return 'Confirm your email before signing in.';
  return msg;
};

const friendlySsoError = (email: string, msg?: string): string | null => {
  if (msg && /cancel/i.test(msg)) return null;
  if (!msg || /not found|no sso provider|sso_provider_not_found|saml/i.test(msg)) {
    return `Single sign-on is not set up for ${email.split('@')[1] ?? 'this domain'}.`;
  }
  return msg;
};

const friendlyLinkError = (msg?: string): string => {
  if (!msg) return 'Could not send the link.';
  if (/signups? not allowed|not allowed for otp|user not found|no user/i.test(msg)) {
    return 'No account uses this email. Create an account first.';
  }
  return msg;
};

/** The web form's pre-check: true when the email's domain requires single sign-on. */
const requiresSso = (email: string) =>
  emailRequiresSso(email, (address) => checkAccessEmail(address, { backendUrl: API_URL }));

export default function EmailAuthScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { colorScheme } = useColorScheme();
  const palette = useThemePalette();
  const { t } = useLanguage();
  const { signIn, signUp, signInWithMagicLink, signInWithSSO, resetPassword } = useAuthContext();
  const params = useLocalSearchParams<{ method?: string; reason?: string; email?: string }>();
  // The address the API said must use single sign-on, else null.
  const [ssoRequiredFor, setSsoRequiredFor] = React.useState<string | null>(
    params.reason === 'sso_required' ? (params.email ?? '').trim().toLowerCase() : null
  );

  const [mode, setMode] = React.useState<'signin' | 'signup'>('signin');
  // Password first, like web (#9103): typing a password costs no auth email,
  // and the email link stays one tap away ("Use email link").
  const [method, setMethod] = React.useState<AuthMethod>(passwordEnabled ? 'password' : 'magic');
  const [email, setEmail] = React.useState(params.email ?? '');
  const [password, setPassword] = React.useState('');
  const ssoRequired = ssoRequiredFor !== null && email.trim().toLowerCase() === ssoRequiredFor;
  const ssoOnly = params.method === 'sso' || ssoRequired;
  const [loading, setLoading] = React.useState(false);
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);
  const [info, setInfo] = React.useState<string | null>(null);
  const [sentEmail, setSentEmail] = React.useState<string | null>(null);

  const passwordRef = React.useRef<TextInputInstance>(null);
  // Synchronous guard against double-taps before React renders `disabled={busy}`.
  const submittingRef = React.useRef(false);
  // Set when the user switches to a password, so the new field takes focus.
  const focusPasswordOnMount = React.useRef(false);

  const isSignup = !ssoOnly && mode === 'signup';
  // Creating an account always takes a password; signing in may use a link.
  const showPasswordField = !ssoOnly && (isSignup || method === 'password');
  const canSwitchMethod = !ssoOnly && !isSignup && magicLinkEnabled && passwordEnabled;
  const awaitingLink = !isSignup && method === 'magic' && !!sentEmail;
  const busy = loading;

  const emailValid = /\S+@\S+\.\S+/.test(email.trim());
  const canSubmit = showPasswordField
    ? emailValid && password.length >= MIN_PASSWORD_LENGTH
    : emailValid;

  const clearMessages = React.useCallback(() => {
    setErrorMessage(null);
    setInfo(null);
  }, []);

  const resetToForm = React.useCallback(() => {
    setSentEmail(null);
    clearMessages();
  }, [clearMessages]);

  // The domain requires single sign-on: the SSO form replaces this one.
  const switchToSso = React.useCallback(
    (address: string) => {
      setPassword('');
      resetToForm();
      setSsoRequiredFor(address);
    },
    [resetToForm]
  );

  // ── Every email door: validate, then one loading pass with fresh messages ──
  // `invalid`: why the input cannot be sent, else null. `checkSso`: ask the API
  // whether the domain requires single sign-on first (every door but SSO's).
  const submitEmail = React.useCallback(
    async (invalid: string | null, run: (trimmedEmail: string) => Promise<void>, checkSso = true) => {
      if (submittingRef.current) return;
      if (invalid) {
        setErrorMessage(invalid);
        return;
      }
      submittingRef.current = true;
      setLoading(true);
      clearMessages();
      try {
        const trimmedEmail = email.trim().toLowerCase();
        if (checkSso && (await requiresSso(trimmedEmail))) {
          switchToSso(trimmedEmail);
          return;
        }
        await run(trimmedEmail);
      } catch (err: any) {
        log.error('Email auth exception:', err);
        setErrorMessage(err?.message || 'Could not complete your request. Try again.');
      } finally {
        submittingRef.current = false;
        setLoading(false);
      }
    },
    [email, clearMessages, switchToSso]
  );

  // ── Sign in: send a link, or check the password ───────────────────────────
  const handleSignIn = React.useCallback(() => {
    const resending = !!sentEmail;
    return submitEmail(emailValid ? null : 'Enter a valid email address.', async (trimmedEmail) => {
      try {
        if (method === 'magic') {
          const res = await signInWithMagicLink({ email: trimmedEmail });
          if (!res?.success) {
            setErrorMessage(friendlyLinkError(res?.error?.message));
            return;
          }
          setSentEmail(trimmedEmail);
          if (resending) setInfo('New link sent.');
          return;
        }
        const res = await signIn({ email: trimmedEmail, password });
        if (!res?.success) {
          setErrorMessage(friendlySignInError(res?.error?.message));
          return;
        }
        router.replace(mfaChallengeRequired(res.data?.session ?? null) ? '/auth/mfa' : '/');
      } catch (err: any) {
        log.error('Email sign-in exception:', err);
        setErrorMessage(err?.message || 'Could not sign in.');
      }
    });
  }, [emailValid, sentEmail, method, password, signIn, signInWithMagicLink, submitEmail, router]);

  // ── Create account ────────────────────────────────────────────────────────
  const handleSignUp = React.useCallback(() => {
    const invalid = !emailValid
      ? 'Enter a valid email address.'
      : password.length < MIN_PASSWORD_LENGTH
        ? `Use at least ${MIN_PASSWORD_LENGTH} characters for your password.`
        : null;
    return submitEmail(invalid, async (trimmedEmail) => {
      try {
        const res = await signUp({ email: trimmedEmail, password });
        if (!res?.success) {
          setErrorMessage(res?.error?.message || 'Could not create your account.');
          return;
        }
        if (res.requiresEmailConfirmation) {
          setInfo('Check your email to confirm your account, then sign in.');
          return;
        }
        router.replace(mfaChallengeRequired(res.data?.session ?? null) ? '/auth/mfa' : '/');
      } catch (err: any) {
        log.error('Sign-up exception:', err);
        setErrorMessage(err?.message || 'Could not create your account.');
      }
    });
  }, [emailValid, password, signUp, submitEmail, router]);

  // ── SSO: the email's domain → its identity provider in the browser ───────
  const handleSso = React.useCallback(
    () =>
      submitEmail(
        emailValid ? null : 'Enter your work email address.',
        async (trimmedEmail) => {
          const res = await signInWithSSO(trimmedEmail);
          // Success is routed away by the auth layout.
          if (!res?.success) setErrorMessage(friendlySsoError(trimmedEmail, res?.error?.message));
        },
        false
      ),
    [emailValid, signInWithSSO, submitEmail]
  );

  const submit = ssoOnly ? handleSso : isSignup ? handleSignUp : handleSignIn;

  // ── Forgot password ───────────────────────────────────────────────────────
  // A recovery link would sign in the password identity the org closed.
  const handleForgotPassword = React.useCallback(
    () =>
      submitEmail(emailValid ? null : 'Enter your email address first.', async (trimmedEmail) => {
        const res = await resetPassword({ email: trimmedEmail });
        if (!res?.success) {
          setErrorMessage(res?.error?.message || 'Could not send the reset email.');
          return;
        }
        setInfo('Check your email for a link to reset your password.');
      }),
    [emailValid, resetPassword, submitEmail]
  );

  const toggleMode = React.useCallback(() => {
    void Haptics.selectionAsync();
    setMode((m) => (m === 'signin' ? 'signup' : 'signin'));
    resetToForm();
  }, [resetToForm]);

  const toggleMethod = React.useCallback(() => {
    void Haptics.selectionAsync();
    // Never carry a typed password across a method switch.
    setPassword('');
    focusPasswordOnMount.current = method === 'magic';
    setMethod((m) => (m === 'magic' ? 'password' : 'magic'));
    resetToForm();
  }, [method, resetToForm]);

  React.useEffect(() => {
    if (method !== 'password' || !focusPasswordOnMount.current) return;
    focusPasswordOnMount.current = false;
    passwordRef.current?.focus();
  }, [method]);

  // ── Back: the link step returns to the form; the form leaves the screen ──
  const handleBack = React.useCallback(() => {
    if (awaitingLink) {
      resetToForm();
      return;
    }
    if (router.canGoBack()) router.back();
    else router.replace('/auth');
  }, [awaitingLink, resetToForm, router]);

  React.useEffect(() => {
    if (!awaitingLink) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      resetToForm();
      return true;
    });
    return () => sub.remove();
  }, [awaitingLink, resetToForm]);

  const title = awaitingLink
    ? 'Check your email'
    : ssoOnly
      ? 'Sign in with SSO'
      : isSignup
      ? 'Create your account'
      : 'Sign in';

  const primaryLabel = ssoOnly
    ? loading
      ? 'Opening sign-in…'
      : 'Continue with SSO'
    : isSignup
    ? loading
      ? 'Creating account…'
      : 'Create account'
    : method === 'magic'
      ? loading
        ? 'Sending link…'
        : 'Continue'
      : loading
        ? 'Signing in…'
        : 'Sign in';

  const messageText = errorMessage ? (
    <Text variant="muted" className="mt-3 text-destructive" accessibilityRole="alert">
      {errorMessage}
    </Text>
  ) : info ? (
    <Text variant="muted" className="mt-3">
      {info}
    </Text>
  ) : null;

  // Glass only while it can be pressed: the disabled button is see-through, and
  // UIKit does not draw glass inside a see-through view.
  const blocked = busy || !canSubmit;
  const submitButton = (
    <Button
      size="lg"
      variant={loading ? 'secondary' : 'default'}
      className="rounded-full"
      disabled={blocked}
      onPress={() => void submit()}>
      <Text className={loading ? undefined : 'text-primary-foreground'}>{primaryLabel}</Text>
    </Button>
  );

  // On the link step, switching to a password returns to the form, keeps the
  // email and focuses the password field.
  const methodSwitch = canSwitchMethod ? (
    <Button variant="ghost" size="sm" disabled={busy} onPress={toggleMethod}>
      <Text className="text-muted-foreground">
        {method === 'magic' ? 'Use password' : 'Use email link'}
      </Text>
    </Button>
  ) : null;

  return (
    <>
      {/* During the link step, swipe-back would skip the form; the header
          back button and Android back return to it instead. */}
      <Stack.Screen options={{ headerShown: false, gestureEnabled: !awaitingLink }} />
      <StatusBar style={colorScheme === 'dark' ? 'light' : 'dark'} />

      <View className="flex-1 bg-background">
        <SettingsHeader title={title} onBack={handleBack} />

        {/* The form fits above the keyboard, so nothing scrolls. The scroll
            view is for text too large to fit, and closes the keyboard on a tap
            outside a field. */}
        <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }}>
          <ScrollView
            bounces={false}
            overScrollMode="never"
            showsVerticalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={{
              // flexGrow lets the spacer below pin the account switch to the
              // bottom of the screen when the form is short.
              flexGrow: 1,
              paddingHorizontal: 20,
              paddingTop: 12,
              paddingBottom: insets.bottom + 16,
            }}>
            {awaitingLink ? (
              /* ── Link step: the email holds a link, never a code ── */
              <View>
                <Text variant="muted">
                  We sent a sign-in link to <Text variant="muted" className="text-foreground">{sentEmail}</Text>.
                  Open it on this phone.
                </Text>

                {messageText}

                <View className="-ml-3 mt-4 flex-row items-center">
                  <Button variant="ghost" size="sm" disabled={busy} onPress={() => void handleSignIn()}>
                    <Text>Resend link</Text>
                  </Button>
                  {methodSwitch}
                </View>
              </View>
            ) : (
              /* ── Sign in / Create account ── */
              <View>
                {ssoRequired && (
                  <Text variant="muted" className="mb-3">
                    {t(
                      'auth.ssoRequired',
                      'Your organization requires single sign-on. Continue with SSO instead.'
                    )}
                  </Text>
                )}
                <FieldRow>
                  <PillInput
                    style={FIELD_ROW_STYLE}
                    value={email}
                    onChangeText={(value) => {
                      setEmail(value);
                      clearMessages();
                    }}
                    placeholder={ssoOnly ? 'Work email' : 'Email address'}
                    accessibilityLabel="Email address"
                    keyboardType="email-address"
                    // `username`, not `emailAddress`/`email`: iOS AutoFill and
                    // Android password managers pair a saved password with the
                    // field marked as the account name, even when it is an email.
                    textContentType="username"
                    autoComplete="username"
                    autoCapitalize="none"
                    autoCorrect={false}
                    editable={!busy}
                    returnKeyType={showPasswordField ? 'next' : 'go'}
                    submitBehavior={showPasswordField ? 'submit' : 'blurAndSubmit'}
                    onSubmitEditing={() => {
                      if (showPasswordField) passwordRef.current?.focus();
                      else void submit();
                    }}
                  />
                </FieldRow>

                {showPasswordField && (
                  <FieldRow>
                    <PillInput
                      ref={passwordRef}
                      style={FIELD_ROW_STYLE}
                      value={password}
                      onChangeText={(value) => {
                        setPassword(value);
                        clearMessages();
                      }}
                      placeholder={
                        isSignup ? `Password (${MIN_PASSWORD_LENGTH}+ characters)` : 'Password'
                      }
                      accessibilityLabel="Password"
                      secureTextEntry
                      textContentType={isSignup ? 'newPassword' : 'password'}
                      autoComplete={isSignup ? 'new-password' : 'password'}
                      editable={!busy}
                      returnKeyType="go"
                      onSubmitEditing={() => void submit()}
                    />
                  </FieldRow>
                )}

                {messageText}

                <View className="mt-6">
                  {blocked ? (
                    submitButton
                  ) : (
                    <GlassButtons tintColor={palette.primary} radius={24}>
                      {submitButton}
                    </GlassButtons>
                  )}
                </View>

                {!ssoOnly && !isSignup && (
                  <View className="mt-2 flex-row items-center justify-center">
                    {methodSwitch}
                    {method === 'password' && (
                      <Button variant="ghost" size="sm" disabled={busy} onPress={() => void handleForgotPassword()}>
                        <Text className="text-muted-foreground">Forgot password?</Text>
                      </Button>
                    )}
                  </View>
                )}
              </View>
            )}

            {/* Pinned to the bottom: the account switch. */}
            <View className="flex-1" />
            {!awaitingLink && !ssoOnly && (
              <View className="flex-row items-center justify-center pt-8">
                <Text variant="muted">{isSignup ? 'Already have an account?' : 'New to Kortix?'}</Text>
                <Button variant="ghost" size="sm" disabled={busy} onPress={toggleMode}>
                  <Text>{isSignup ? 'Sign in' : 'Create account'}</Text>
                </Button>
              </View>
            )}
          </ScrollView>
        </KeyboardAvoidingView>
      </View>
    </>
  );
}
