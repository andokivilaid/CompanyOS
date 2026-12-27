'use client';

import { Button } from '@kortix/ui/button';
import Loading from '@kortix/ui/loading';
import { errorToast } from '@kortix/ui/toast';
import { NewGoogle } from '@/features/icon/icons/new-google';
import { authRedirectUrl } from '@kortix/ui/internal/lib/desktop';
import { carriedSignupSource } from '@/lib/analytics/signup-source';
import { authorizeUrl } from '@/lib/auth/session-api';
import { SIGNUP_SOURCE_KEY } from '@kortix/shared/signup-source';
import { useTranslations } from '@/i18n/use-translations';
import { useState } from 'react';

interface GoogleSignInProps {
  returnUrl?: string;
  referralCode?: string;
  mobileCallbackState?: string;
  /** Runs when the person starts the Google sign-in, before the redirect. */
  onStart?: () => void;
}

export default function GoogleSignIn({
  returnUrl,
  referralCode,
  mobileCallbackState,
  onStart,
}: GoogleSignInProps) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const [isLoading, setIsLoading] = useState(false);
  const t = useTranslations('auth');

  const handleGoogleSignIn = async () => {
    try {
      setIsLoading(true);
      onStart?.();

      if (referralCode) {
        document.cookie = `pending-referral-code=${referralCode.trim().toUpperCase()}; path=/; max-age=600; SameSite=Lax`;
      }

      const callbackParams = new URLSearchParams();
      if (returnUrl) callbackParams.set('returnUrl', returnUrl);
      if (mobileCallbackState) {
        callbackParams.set('mobile_callback', '1');
        callbackParams.set('state', mobileCallbackState);
      } else {
        const source = carriedSignupSource();
        if (source) callbackParams.set(SIGNUP_SOURCE_KEY, source);
      }
      const callbackPath = `${mobileCallbackState ? '/auth/mobile/callback' : '/auth/callback'}${callbackParams.size ? `?${callbackParams.toString()}` : ''}`;
      // The server starts the flow and writes the PKCE verifier as an
      // HttpOnly cookie; this page only opens the URL it answers.
      const url = await authorizeUrl({
        kind: 'oauth',
        provider: 'google',
        // Desktop: bounce back via the kortix:// scheme so the OS hands
        // the callback to the desktop app. The OAuth navigation itself is
        // intercepted by the desktop shell and opened in the system browser
        // (Google rejects embedded webviews with `disallowed_useragent`).
        redirectTo: authRedirectUrl(callbackPath),
      });
      window.location.assign(url);
    } catch (error: any) {
      console.error('Google sign-in error:', error);
      errorToast(error.message || tI18nComplete.raw('textfcbc94634f1f'));
      setIsLoading(false);
    }
  };

  return (
    <Button
      onClick={handleGoogleSignIn}
      disabled={isLoading}
      variant="secondary"
      size="lg"
      className="w-full"
      type="button"
    >
      {/* Loading defaults to `text-background` inside a button — correct on the
          primary (dark) button, invisible on this secondary one. */}
      {isLoading ? (
        <Loading className="text-foreground! size-4 shrink-0" />
      ) : (
        <NewGoogle className="h-4 w-4" />
      )}
      <span>{isLoading ? t('signingIn') : t('continueWithGoogle')}</span>
    </Button>
  );
}
