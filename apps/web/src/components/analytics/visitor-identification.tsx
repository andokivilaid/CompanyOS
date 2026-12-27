'use client';

import { isDesktop } from '@kortix/ui/internal/lib/desktop';
import { usePathname } from 'next/navigation';
import { useEffect, useLayoutEffect, useState } from 'react';

import {
  LEADFEEDER_SCRIPT_ID,
  LEADFEEDER_TRACKER_ID,
  leadfeederScriptUrl,
  leadfeederStep,
  RB2B_SCRIPT_ID,
  RB2B_SCRIPT_URL,
  visitorIdentificationMayLoad,
} from '@/lib/analytics/visitor-identification';

declare global {
  interface Window {
    /** Set by the RB2B script: cancels its pending timers, so a visit it has not sent yet is never sent. */
    _rb2bCleanup?: () => void;
    /**
     * The Leadfeeder snippet's command queue. The loader defines it before the
     * script: the script starts only on it (without it, it throws and tracks
     * nothing) and then adds its methods to it.
     */
    ldfdr?: ((...args: unknown[]) => void) & {
      _q?: unknown[][];
      optIn?: () => void;
      optOut?: () => void;
      pageview?: () => void;
    };
  }
}

/**
 * Whether Leadfeeder may send now: a marketing page is mounted and the gate
 * allows it. Module state, because the script that reads it on load outlives
 * the component that injected it.
 */
let leadfeederWanted = false;

function syncLeadfeeder() {
  const step = leadfeederStep({ wanted: leadfeederWanted, cookie: document.cookie });
  if (step === 'opt-out') window.ldfdr?.optOut?.();
  if (step === 'resume') {
    window.ldfdr?.optIn?.();
    window.ldfdr?.pageview?.();
  }
}

/** The gate for this page now; false while rendering on the server. */
function mayLoadHere(): boolean {
  if (typeof window === 'undefined') return false;
  return visitorIdentificationMayLoad({
    hostname: window.location.hostname,
    desktop: isDesktop(),
    cookie: document.cookie,
    localOptIn: process.env.NEXT_PUBLIC_VISITOR_ID_LOCAL === 'true',
  });
}

/**
 * Loads the visitor identification scripts on a marketing page, once the
 * visitor's CookieYes answer allows it (`visitorIdentificationMayLoad`):
 * RB2B (the US) and Leadfeeder (the EU; only once `LEADFEEDER_TRACKER_ID` is
 * set). `ConsentGate` mounts it, so it never runs on a signed-in page.
 *
 * One run of the RB2B script sends one page view, about 3 s after it loads.
 * A client-side route change therefore replaces its script element, as
 * RB2B's Next.js guide does. Leaving the marketing pages cancels an RB2B send
 * the script has not made yet.
 *
 * Leadfeeder loads once and counts every URL change by itself, in a timer
 * after the `pushState` of the navigation. Leaving the marketing pages opts it
 * out in a microtask after the commit that unmounts this, so before that timer:
 * the URL of the next page (/auth, a workspace) never reaches it. A marketing
 * page that mounts in the same commit (another layout) keeps it on, so the
 * visitor keeps its Leadfeeder id.
 */
export function VisitorIdentification() {
  const pathname = usePathname();
  const [allowed, setAllowed] = useState(mayLoadHere);

  useEffect(() => {
    const decide = () => setAllowed(mayLoadHere());
    decide();
    // CookieYes (loaded by GTM) writes its cookie when the banner loads (the
    // region default) and again when the visitor answers.
    document.addEventListener('cookieyes_banner_load', decide);
    document.addEventListener('cookieyes_consent_update', decide);
    return () => {
      document.removeEventListener('cookieyes_banner_load', decide);
      document.removeEventListener('cookieyes_consent_update', decide);
    };
  }, []);

  useEffect(() => {
    if (!allowed) return;
    document.getElementById(RB2B_SCRIPT_ID)?.remove();
    const script = document.createElement('script');
    script.id = RB2B_SCRIPT_ID;
    script.async = true;
    script.src = RB2B_SCRIPT_URL;
    document.head.appendChild(script);
  }, [allowed, pathname]);

  useEffect(
    () => () => {
      window._rb2bCleanup?.();
      document.getElementById(RB2B_SCRIPT_ID)?.remove();
    },
    [],
  );

  useLayoutEffect(() => {
    if (!LEADFEEDER_TRACKER_ID) return;
    leadfeederWanted = allowed;
    if (document.getElementById(LEADFEEDER_SCRIPT_ID)) {
      syncLeadfeeder();
      return;
    }
    if (!allowed) return;
    if (!window.ldfdr) {
      const queue: NonNullable<Window['ldfdr']> = (...args: unknown[]) => {
        (queue._q ??= []).push(args);
      };
      window.ldfdr = queue;
    }
    const script = document.createElement('script');
    script.id = LEADFEEDER_SCRIPT_ID;
    script.async = true;
    script.src = leadfeederScriptUrl(LEADFEEDER_TRACKER_ID);
    script.onload = syncLeadfeeder;
    document.head.appendChild(script);
  }, [allowed]);

  useLayoutEffect(
    () => () => {
      leadfeederWanted = false;
      queueMicrotask(syncLeadfeeder);
    },
    [],
  );

  return null;
}
