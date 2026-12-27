'use client';

import { AuthMethod, trackLogin, trackSignUp } from '@/lib/analytics/gtm';
import { getPostHog } from '@/lib/analytics/posthog-client';
import { track } from '@/lib/track';
import { usePathname, useSearchParams } from 'next/navigation';
import { useEffect } from 'react';

/** The event this document reported. A sign-in always ends in a new document. */
let reported: string | null = null;

function stripAuthParams(): void {
  // The URL of this moment: the landing door may have navigated meanwhile.
  const { pathname, search, hash } = window.location;
  const params = new URLSearchParams(search);
  if (!params.has('auth_event') && !params.has('auth_method')) return;
  params.delete('auth_event');
  params.delete('auth_method');
  const rest = params.toString();
  // Keep Next's own history state. Next reads a `replaceState` without it as a
  // navigation and drops the one in flight: a new sign-up then stayed on the
  // loader of the page it was leaving.
  window.history.replaceState(window.history.state, '', `${pathname}${rest ? `?${rest}` : ''}${hash}`);
}

/**
 * Tracks auth events (sign_up, login) from URL parameters
 * after OAuth/magic link redirects. The parameters stay in the URL until
 * PostHog has the event: it starts up to 4 s after the page, and a document
 * load in between (the landing door, a reload) would lose an event that only
 * this document's memory held.
 */
export function AuthEventTracker() {
  const searchParams = useSearchParams();
  const pathname = usePathname();

  useEffect(() => {
    // The live URL, not the hook's snapshot.
    const live = new URLSearchParams(window.location.search);
    const authEvent = live.get('auth_event');
    const authMethod = live.get('auth_method');

    // A second run of this effect (the door's navigation, React's dev double
    // mount) still finds the params and reports nothing twice.
    if (authEvent && authMethod && reported !== `${authEvent}:${authMethod}`) {
      reported = `${authEvent}:${authMethod}`;
      // Map provider to AuthMethod format
      const method: AuthMethod =
        authMethod === 'google'
          ? 'Google'
          : authMethod === 'apple'
            ? 'Apple'
            : authMethod === 'github'
              ? 'GitHub'
              : 'Email';

      if (authEvent === 'signup') {
        trackSignUp(method);
      } else if (authEvent === 'login') {
        trackLogin(method);
      }
      if (authEvent === 'signup' || authEvent === 'login') {
        track('auth_completed', { kind: authEvent, method: method.toLowerCase() });
      }

      // `track` queued its capture on the same promise first, so the event is
      // in PostHog's queue before the params go. Null (a host that does not
      // report) strips them too.
      void getPostHog().then(stripAuthParams);
    }
  }, [searchParams, pathname]);

  return null;
}
