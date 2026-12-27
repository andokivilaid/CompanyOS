'use client';

/**
 * Starts PostHog on every page once the browser is idle, links the visitor to
 * the signed-in user (which also decides session replay), and re-applies the
 * per-page masking rule on each navigation. Renders nothing. See
 * lib/analytics/posthog-client.ts.
 */

import { setReplayUser, startPostHog, syncPostHogPage } from '@/lib/analytics/posthog-client';
import { adConsentPersonProperty } from '@/lib/analytics/posthog-config';
import { getBrowserSession, onBrowserAuthChange } from '@/lib/auth/browser-session';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';

type PostHog = NonNullable<Awaited<ReturnType<typeof startPostHog>>>;

function whenIdle(run: () => void): () => void {
  if (typeof window.requestIdleCallback === 'function') {
    const id = window.requestIdleCallback(run, { timeout: 4000 });
    return () => window.cancelIdleCallback(id);
  }
  const id = window.setTimeout(run, 1500);
  return () => window.clearTimeout(id);
}

export function PostHogHost() {
  const pathname = usePathname();
  const [posthog, setPosthog] = useState<PostHog | null>(null);

  // Start after hydration and the first paint, with the user the page loaded
  // with. The auth provider already read the session; this reuses its answer.
  useEffect(() => {
    let cancelled = false;
    const cancelIdle = whenIdle(() => {
      void getBrowserSession()
        .then((session) => {
          const user = session?.user;
          return user ? { id: user.id, createdAt: user.created_at } : null;
        })
        .catch(() => null)
        .then((user) => startPostHog(user))
        .then((client) => {
          if (!cancelled) setPosthog(client);
        });
    });
    return () => {
      cancelled = true;
      cancelIdle();
    };
  }, []);

  useEffect(() => {
    if (!posthog) return;
    // Once per user and page load; token refreshes fire this listener hourly.
    let identified: string | null = null;
    const handle = (event: string, session: { user?: { id: string; created_at: string } } | null) => {
      const user = session?.user;
      if (user) {
        if (identified === user.id) return;
        identified = user.id;
        // The user id only: no email or name goes to PostHog (data minimization).
        posthog.identify(user.id, adConsentPersonProperty(document.cookie), { signed_up_at: user.created_at });
        setReplayUser(posthog, { id: user.id, createdAt: user.created_at });
      } else if (event === 'SIGNED_OUT') {
        identified = null;
        // Before reset: the next session decides, and masks, as anonymous.
        setReplayUser(posthog, null);
        posthog.reset();
      }
    };
    const unsubscribe = onBrowserAuthChange(handle);
    // The session the page loaded with (auth-js used to replay it as INITIAL_SESSION).
    void getBrowserSession()
      .then((session) => handle('INITIAL_SESSION', session))
      .catch(() => {});
    return unsubscribe;
  }, [posthog]);

  useEffect(() => {
    if (posthog) syncPostHogPage(posthog, pathname);
  }, [posthog, pathname]);

  return null;
}
