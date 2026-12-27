/**
 * Website visitor identification: which marketing visits may load RB2B
 * (decision 2026-12-11; the United States) and Leadfeeder (Dealfront; the
 * EU). Pure functions; `components/analytics/visitor-identification.tsx`
 * applies them, the unit test pins them.
 *
 * RB2B names the company behind a visit, and for a US visitor the person's
 * business profile, and posts it to the team's Slack channel. Leadfeeder names
 * only the company behind a visit, from its IP address, never the person.
 * Both scripts send the page URL and title and the referrer to their vendor.
 * So both load only:
 *
 * 1. on kortix.com, never on dev, staging, a preview, a self-hosted install
 *    or a white-label domain. A local run opts in with
 *    NEXT_PUBLIC_VISITOR_ID_LOCAL=true to test the loaders; RB2B counts only
 *    hosts that contain kortix.com, and Leadfeeder only the hosts of its
 *    hostname rules, so a local visit reaches neither account;
 * 2. outside the desktop app;
 * 3. on marketing pages: the loaders mount in `ConsentGate`, so they run only
 *    where the CookieYes banner shows. Never on a signed-in page or /auth;
 * 4. after the CookieYes banner grants the `advertisement` category. Google
 *    consent mode in GTM grants it by default in the US and denies it
 *    everywhere else until the visitor accepts.
 */

import { readAdConsent } from './posthog-config';

/** The account key from the RB2B dashboard (Script). Public: every visitor's browser receives it. */
export const RB2B_ACCOUNT_KEY = 'Q6J2RHJXX76D';

/** The script RB2B serves for the account. Its host and LiveIntent's are in the CSP `script-src`. */
export const RB2B_SCRIPT_URL = `https://ddwl4m2hdecbv.cloudfront.net/b/${RB2B_ACCOUNT_KEY}/${RB2B_ACCOUNT_KEY}.js.gz`;

/** The id of the RB2B script element, so a route change can replace it. */
export const RB2B_SCRIPT_ID = 'rb2b-script';

/**
 * The tracker id of the Leadfeeder account: the argument at the end of its
 * tracker snippet (Install script, or Settings > Website Tracker). Public:
 * every visitor's browser receives it. null turns Leadfeeder off.
 */
export const LEADFEEDER_TRACKER_ID: string | null = 'lYNOR8xRkAe4WQJZ';

/** The id of the Leadfeeder script element: it loads once per page load. */
export const LEADFEEDER_SCRIPT_ID = 'leadfeeder-script';

/** The script of the tracker snippet. Its host is in the CSP `script-src`. */
export function leadfeederScriptUrl(trackerId: string): string {
  return `https://sc.lfeeder.com/lftracker_v1_${trackerId}.js`;
}

const HOSTS = new Set(['kortix.com', 'www.kortix.com']);

function isLocalHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname.endsWith('.localhost');
}

export interface VisitorIdentificationContext {
  hostname: string;
  /** The desktop app's user agent (`isDesktop()`). */
  desktop: boolean;
  /** `document.cookie`, read for the CookieYes answer. */
  cookie: string;
  /** NEXT_PUBLIC_VISITOR_ID_LOCAL === 'true'. */
  localOptIn: boolean;
}

/** Whether this page may load the visitor identification scripts now. */
export function visitorIdentificationMayLoad({ hostname, desktop, cookie, localOptIn }: VisitorIdentificationContext): boolean {
  if (desktop) return false;
  const host = HOSTS.has(hostname) || (localOptIn && isLocalHost(hostname));
  if (!host) return false;
  return readAdConsent(cookie) === 'granted';
}

/**
 * What the loaded Leadfeeder script must do now. Once loaded it counts every
 * URL change of the page by itself, so the only off switch is its `optOut()`:
 * it sets the `ldfdr_opt_out=1` cookie and sends nothing while that cookie is
 * there, also on a later page load. `wanted` is false when the visitor leaves
 * the marketing pages or withdraws consent.
 *
 * - `opt-out`: call `optOut()`.
 * - `resume`: a visit opted out before: call `optIn()`, then `pageview()`,
 *   because the opted-out script counted nothing for this page.
 * - `none`: the script counts this page itself.
 */
export function leadfeederStep({ wanted, cookie }: { wanted: boolean; cookie: string }): 'opt-out' | 'resume' | 'none' {
  if (!wanted) return 'opt-out';
  // ponytail: reads only the cookie copy of the opt-out (the script also keeps one in localStorage); a visit whose cookie alone was cleared stays opted out and sends nothing. Read localStorage too if that ever matters.
  return /(?:^|;\s*)ldfdr_opt_out=1(?:;|$)/.test(cookie) ? 'resume' : 'none';
}
