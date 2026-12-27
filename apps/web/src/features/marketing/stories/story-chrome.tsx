'use client';

import Link from '@/components/site-link';
import { useRequestDemo } from '@/features/contact/request-demo-provider';
import { useWorkingSessionCopy } from '@/features/contact/working-session-copy';
import { MarketingButton } from '@/features/marketing/kit/marketing-button';
import { useAuth } from '@/features/providers/auth-provider';
import { trackCtaSignupFrom } from '@/lib/analytics/gtm';
import { cn } from '@kortix/ui';
import { HoverPrefetchLink } from '@kortix/ui/internal/components/hover-prefetch-link';
import { latestProjectPath } from '@kortix/ui/internal/lib/onboarding/last-project-cookie';
import { KortixLogo } from '@kortix/ui/kortix-logo';
import { ArrowRightIcon } from '@phosphor-icons/react';
import { useSyncExternalStore } from 'react';

import { storyActions } from './registry';

const noSubscription = () => () => {};

/**
 * Where "Sign up" goes: `/auth`, or the visitor's last project once
 * signed in. The server renders `/auth` (the cookie is browser-only); the
 * browser adopts the remembered project after hydration.
 */
function useStartHref() {
  const { user } = useAuth();
  return useSyncExternalStore(
    noSubscription,
    () => (user ? latestProjectPath(user.id) : '/auth'),
    () => '/auth',
  );
}

/** Which action a story leads with: "Sign up" (the default) or booking. */
export type StoryLead = 'start' | 'call';

/**
 * The two actions every story ends on. "Sign up" is a real anchor
 * (middle-click, copy link) and fires `cta_signup_clicked`. The booking CTA
 * opens the shared working-session modal (`demo_opened`), and the lead it stores keeps
 * the same source. Both name the button as `<source>-<place>`
 * (`story-go-home-end`, `stories-bar`), so each story and each spot on it can
 * be compared in PostHog ("Kortix · Stories").
 *
 * The `lead` action is the filled button: first in the last frame, rightmost
 * in the bar, and the only action in a phone's bar.
 */
export function StoryActions({
  source,
  place,
  lead = 'start',
  size = 'md',
  className,
}: {
  /** `story-<slug>` on a story, `stories` on the index. */
  source: string;
  place: 'bar' | 'end';
  lead?: StoryLead;
  size?: 'sm' | 'md' | 'lg';
  className?: string;
}) {
  const openDemo = useRequestDemo();
  const working = useWorkingSessionCopy();
  const hydrated = useSyncExternalStore(
    noSubscription,
    () => true,
    () => false,
  );
  const href = useStartHref();
  const inBar = place === 'bar';
  const variant = (action: StoryLead) => (action === lead ? 'primary' : 'secondary');
  const classes = (action: StoryLead) =>
    cn(
      inBar ? 'hit-area-y-3' : 'hit-area-y-1 min-w-36',
      action !== lead && inBar && 'hidden sm:inline-flex',
    );
  const arrow = (action: StoryLead) => (!inBar && action === lead ? <ArrowRightIcon /> : null);
  const call = (
    <MarketingButton
      variant={variant('call')}
      size={size}
      className={classes('call')}
      disabled={!hydrated}
      onClick={() => openDemo({ source: `${source}-${place}` })}
    >
      {working('cta')}
      {arrow('call')}
    </MarketingButton>
  );
  const start = (
    <MarketingButton variant={variant('start')} size={size} className={classes('start')} asChild>
      <HoverPrefetchLink
        href={href}
        prefetch
        onClick={() => trackCtaSignupFrom(`${source}-${place}`)}
      >
        {storyActions.start}
        {arrow('start')}
      </HoverPrefetchLink>
    </MarketingButton>
  );
  // DOM order is visual order, so Tab moves left to right: the lead goes
  // last in the bar and first in the last frame.
  const [first, second] = (lead === 'start') === inBar ? [call, start] : [start, call];
  return (
    <div className={cn('flex items-center gap-2', className)}>
      {first}
      {second}
    </div>
  );
}

/**
 * The top row of a story: the logo home, and the two actions. It sits inside
 * the pinned stage, so it stays for the whole story. The index puts it at the
 * top of the page.
 */
export function StoryBar({ source, lead }: { source: string; lead?: StoryLead }) {
  return (
    <header
      className="absolute inset-x-0 top-0 z-50 flex items-center justify-between gap-3 px-4 py-3 sm:px-6"
      data-kx-titlebar-owner=""
    >
      <Link
        href="/"
        aria-label="Kortix home"
        className="text-foreground duration-slower transition-colors"
      >
        <KortixLogo size={15} variant="brandmark" />
      </Link>
      <StoryActions source={source} place="bar" lead={lead} size="sm" />
    </header>
  );
}
