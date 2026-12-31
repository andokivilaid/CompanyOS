import { Redirect, Stack, useSegments, type Href } from 'expo-router';
import { useColorScheme } from 'nativewind';
import { useAuthContext } from '@/contexts';
import { authRedirect } from '@/lib/auth/mfa';
import { log } from '@/lib/logger';
import { useStackMotion } from '@/lib/ui/reduce-motion';
import { THEME } from '@/lib/utils/theme';

/**
 * Auth Layout
 *
 * Stack navigation for authentication screens.
 * CRITICAL: Authenticated users should NEVER see auth screens.
 * This layout immediately redirects authenticated users to the start screen.
 * A session that owes a TOTP code sees only `mfa` (lib/auth/mfa authRedirect).
 *
 * No loader of its own (KRTX-244): at launch the native splash covers the
 * auth check, and later `isLoading` only flips during a sign-in or sign-up,
 * where the screen's own disabled button shows progress. A full-screen loader
 * here unmounted the form mid-sign-in and stacked a second loader on the
 * start screen's.
 */
export default function AuthLayout() {
  const { colorScheme } = useColorScheme();
  const stackMotion = useStackMotion();
  const { isAuthenticated, mfaRequired, passwordRecoveryRequired } = useAuthContext();
  const segments = useSegments();

  // CRITICAL: Authenticated users should NEVER be on auth screens. Redirect
  // them at once: to home, to `mfa` while the session owes a code, or to
  // `reset-password` while a recovery session has not set a new password.
  const to = authRedirect({ isAuthenticated, mfaRequired, passwordRecoveryRequired, segments });
  if (to) {
    log.log(`🚫 Auth layout: redirecting to ${to}`);
    return <Redirect href={to as Href} />;
  }

  return (
    <Stack
      screenOptions={{
        ...stackMotion,
        headerShown: false,
        contentStyle: {
          backgroundColor: colorScheme === 'dark' ? THEME.dark.background : THEME.light.background,
        },
      }}
    >
      <Stack.Screen name="index" />
      <Stack.Screen name="email" />
      <Stack.Screen name="mfa" />
      <Stack.Screen name="reset-password" />
    </Stack>
  );
}

