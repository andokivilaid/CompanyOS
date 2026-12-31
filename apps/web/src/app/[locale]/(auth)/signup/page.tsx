'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect } from 'react';

import { Button } from '@kortix/ui/button';
import { AuthLegalFooter } from '@kortix/ui/internal/auth/auth-card-shell';
import { AuthFrameContext } from '@kortix/ui/internal/auth/auth-primitives';
import { useBranding } from '@kortix/ui/internal/branding/branding-provider';
import { KortixLogo } from '@kortix/ui/kortix-logo';

import { needsAuthHandoff, signupAuthHref } from '@/features/auth/signup/signup-handoff';
import { useTranslations } from '@/i18n/use-translations';
import { trackCtaSignup } from '@/lib/analytics/gtm';
import { sanitizeAuthReturnUrl } from '@/lib/auth/return-url';

import { AuthCardForm } from '../auth/auth-card-form';

function SignupPage() {
  const t = useTranslations('signup');
  const searchParams = useSearchParams();
  const router = useRouter();
  const params = new URLSearchParams(searchParams.toString());
  const branded = useBranding() !== null;
  const handoff = branded || needsAuthHandoff(params);
  const authHref = signupAuthHref(params);

  // Branded instances and in-progress auth flows keep the existing /auth handoff.
  useEffect(() => {
    if (handoff) router.replace(authHref);
  }, [handoff, authHref, router]);

  if (handoff) return <div className="bg-background min-h-svh" />;

  const returnUrl = sanitizeAuthReturnUrl(params.get('returnUrl') || params.get('redirect'));

  return (
    <div className="bg-background flex min-h-svh flex-col">
      <header className="flex h-16 shrink-0 items-center justify-between px-4 sm:px-6">
        <Link href="/" aria-label={t('home')} className="hit-area-y-3 inline-flex px-1">
          <KortixLogo variant="icon" size={24} className="text-foreground" />
        </Link>
        <Button asChild variant="ghost" className="hit-area-y-2">
          <Link href={authHref}>{t('signIn')}</Link>
        </Button>
      </header>

      <main className="flex flex-1 flex-col items-center justify-center px-4 pb-16 sm:px-6">
        <div className="w-full max-w-sm">
          <AuthFrameContext.Provider value={{ centered: true, noMark: true }}>
            <AuthCardForm
              title={t('finish.title')}
              description={t('finish.description')}
              returnUrl={returnUrl}
              callbackError={false}
              sessionEnded={false}
              mobileCallbackState={null}
              mobileSsoEmail={null}
              onStart={trackCtaSignup}
              googleFirst
              focusEmail={false}
            />
          </AuthFrameContext.Provider>
        </div>
      </main>

      <AuthLegalFooter centered />
    </div>
  );
}

export default function Page() {
  return (
    <Suspense fallback={<div className="bg-background min-h-svh" />}>
      <SignupPage />
    </Suspense>
  );
}
