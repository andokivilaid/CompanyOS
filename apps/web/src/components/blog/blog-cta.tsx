'use client';

import { Button } from '@/components/ui/marketing/button';
import { useRequestDemo } from '@/features/contact/request-demo-provider';
import { useWorkingSessionCopy } from '@/features/contact/working-session-copy';
import { useAuth } from '@/features/providers/auth-provider';
import { useTranslations } from '@/i18n/use-translations';
import { trackCtaSignup } from '@/lib/analytics/gtm';
import { HoverPrefetchLink } from '@kortix/ui/internal/components/hover-prefetch-link';
import { latestProjectPath } from '@kortix/ui/internal/lib/onboarding/last-project-cookie';
import { ArrowRightIcon as HiArrowRight } from '@phosphor-icons/react';
import { useSyncExternalStore } from 'react';

const noSubscription = () => () => {};

/** The standard marketing CTA pair, reused inside blog posts. */
export function BlogCta() {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const { user } = useAuth();
  const openDemo = useRequestDemo();
  const working = useWorkingSessionCopy();

  // `latestProjectPath` reads document.cookie, which the server pass cannot
  // see. Seeding with `/signup` keeps both passes identical and lets this be a
  // real anchor: hydration adopts the remembered project afterwards. The CTA at
  // the foot of every post therefore supports middle-click, cmd-click and "copy
  // link address", which a button does not.
  //
  // `HoverPrefetchLink` avoids prefetching an authenticated route as an
  // anonymous reader scrolls past.
  const startHref = useSyncExternalStore(
    noSubscription,
    () => (user ? latestProjectPath(user.id) : '/signup'),
    () => '/signup',
  );
  const hydrated = useSyncExternalStore(
    noSubscription,
    () => true,
    () => false,
  );

  return (
    <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
      <Button size="lg" asChild>
        <HoverPrefetchLink href={startHref} prefetch onClick={trackCtaSignup}>
          {tI18nComplete.raw('text61e8d44ad423')}
          <HiArrowRight className="size-4" />
        </HoverPrefetchLink>
      </Button>
      <Button
        size="lg"
        variant="secondary"
        disabled={!hydrated}
        onClick={() => openDemo({ source: 'blog-cta' })}
      >
        {working('cta')}
      </Button>
    </div>
  );
}
