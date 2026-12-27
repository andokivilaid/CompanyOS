/**
 * Carries where a visitor came from over the sign-in, so a sign-up is not
 * reported as "came from accounts.google.com".
 *
 * Until a visitor accepts analytics cookies, PostHog keeps their first page in
 * memory only, and the trip through Google loads a new document that starts
 * with nothing. This module stores nothing either: the sign-in page reads the
 * source from the document it runs in and puts it on the request that starts
 * the sign-in. Google and SSO carry it in the callback URL, an email sign-up in
 * the form. The server writes it to the new user once
 * (`@kortix/shared/signup-source`).
 *
 * A visitor who rejected analytics sends nothing, and neither does a host with
 * no PostHog project (self-hosted, white-label, preview) or the desktop app.
 * Click ids are never carried: an ad click without tags becomes
 * `utm_source=google, utm_medium=cpc`.
 */
import { cleanSignupSource, encodeSignupSource, SIGNUP_UTM_KEYS, type SignupSource } from '@kortix/shared/signup-source';
import { isDesktop } from '@kortix/ui/internal/lib/desktop';

import { firstVisit } from './posthog-client';
import { posthogProjectForHost, readAnalyticsConsent, sanitizePath } from './posthog-config';

/** Hosts of the sign-in and payment trip, and our own. They never sent anyone to us. */
const PASS_THROUGH =
  /(^|\.)kortix\.com$|^accounts\.google\.|^accounts\.youtube\.com$|^appleid\.apple\.com$|(^|\.)stripe\.com$/;
/** Click ids an ad platform adds by itself, and the platform they prove. */
const AD_CLICKS = [
  ['gclid', 'google'],
  ['gbraid', 'google'],
  ['wbraid', 'google'],
  ['msclkid', 'bing'],
] as const;

/** One page load: the page that sent the visitor, and the URL it opened. */
export interface Visit {
  /** `document.referrer`: empty for none. */
  referrer: string;
  url: string;
}

function parse(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/** The source one page load of `ownHost` proves, or null when it proves none. */
export function signupSourceOf(visit: Visit, ownHost: string): SignupSource | null {
  const url = parse(visit.url);
  if (!url) return null;
  const referrer = parse(visit.referrer);
  // A full load from another page of ours: that page's own tags are still in its URL.
  const page = referrer?.host === ownHost && !url.searchParams.has('utm_source') ? referrer : url;

  const source: Record<string, string> = { landing_path: sanitizePath(page.pathname) };
  for (const key of SIGNUP_UTM_KEYS) {
    const value = page.searchParams.get(key);
    if (value) source[key] = value;
  }
  const ad = AD_CLICKS.find(([key]) => page.searchParams.has(key));
  if (ad && !source.utm_source) Object.assign(source, { utm_source: ad[1], utm_medium: 'cpc' });
  if (!visit.referrer) source.referrer = 'direct';
  else if (referrer && referrer.host !== ownHost && !PASS_THROUGH.test(referrer.hostname)) {
    source.referrer = referrer.hostname;
  }
  return cleanSignupSource(source);
}

/** The document as it was opened: in-app navigation changes `location`, never this. */
function documentVisit(): Visit {
  const [navigation] = performance.getEntriesByType('navigation');
  return {
    referrer: document.referrer,
    url: navigation && parse(navigation.name) ? navigation.name : window.location.href,
  };
}

/** What this browser knows about where the visitor came from, encoded to send, or null. */
export function carriedSignupSource(): string | null {
  try {
    const { host, hostname } = window.location;
    if (isDesktop() || !posthogProjectForHost(hostname, process.env.NEXT_PUBLIC_POSTHOG_KEY)) return null;
    const consent = readAnalyticsConsent(document.cookie);
    if (consent === 'denied') return null;
    // With consent PostHog remembers the first visit, which can be days old.
    const visits = [consent === 'granted' ? firstVisit() : null, documentVisit()];
    const sources = visits.flatMap((visit) => (visit && signupSourceOf(visit, host)) || []);
    // The first visit that names a site or a campaign, before one that was typed in.
    const source = sources.find((s) => s.utm_source || s.referrer !== 'direct') ?? sources[0];
    return source ? encodeSignupSource(source) : null;
  } catch {
    // Telemetry never stops a sign-in.
    return null;
  }
}
