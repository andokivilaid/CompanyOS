/**
 * Silent auth callback handoff route (`/auth/callback`).
 *
 * Exists so incoming `kortix://auth/callback`, `https://.../auth/callback?...`,
 * and `kortix://auth/reset-password` deep links never land on `+not-found.tsx`
 * or race the root deep-link handler (`app/_layout.tsx`).
 */

import * as React from 'react';
import { View } from 'react-native';
import { Stack, useRouter } from 'expo-router';

import { KortixLoader } from '@/components/kortix/kortix-loader';
import { isAuthCallbackExchanging, waitForAuthCallbackExchange } from '@/lib/auth/oauth-callback-sync';

const FALLBACK_REDIRECT_MS = 4000;
const POST_EXCHANGE_GRACE_MS = 300;

export default function AuthCallbackRoute() {
  const router = useRouter();

  // Safety net: if this route is reached without an active deep-link redirect,
  // hand back to the start screen so the user is never stranded here. Wait for
  // any in-flight code/token exchange so slow networks never race it.
  React.useEffect(() => {
    let cancelled = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      if (cancelled) return;
      if (!isAuthCallbackExchanging()) {
        router.replace('/');
        return;
      }
      void waitForAuthCallbackExchange().then(() => {
        if (cancelled) return;
        graceTimer = setTimeout(() => {
          if (!cancelled) router.replace('/');
        }, POST_EXCHANGE_GRACE_MS);
      });
    }, FALLBACK_REDIRECT_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
    };
  }, [router]);

  return (
    <>
      <Stack.Screen options={{ headerShown: false, gestureEnabled: false }} />
      <View className="flex-1 items-center justify-center bg-background">
        <KortixLoader />
      </View>
    </>
  );
}
