/**
 * The site of a Browser account, and the choices a person makes when adding one.
 * Pure: no database, no network.
 */

/** The exit countries Platinum's fingerprint and managed proxy support (browsers-identity.md). */
export const BROWSER_COUNTRIES = [
  'US', 'CA', 'GB', 'IE', 'AU', 'NZ', 'IN', 'SG', 'DE', 'AT', 'CH', 'FR', 'BE', 'NL', 'ES', 'PT', 'IT',
  'PL', 'SE', 'NO', 'DK', 'FI', 'BR', 'MX', 'AR', 'JP', 'KR', 'TW', 'HK', 'ZA', 'AE', 'IL', 'TR',
] as const;
export type BrowserCountry = (typeof BROWSER_COUNTRIES)[number];

/** Countries inside the EU data boundary (EU and EEA, plus Switzerland). */
export const EU_BOUNDARY_COUNTRIES: ReadonlySet<string> = new Set([
  'IE', 'DE', 'AT', 'FR', 'BE', 'NL', 'ES', 'PT', 'IT', 'PL', 'SE', 'DK', 'FI', 'NO', 'CH',
]);

export type SiteResult = { ok: true; origin: string; startUrl: string; host: string } | { ok: false; error: string };

const MAX_URL_LENGTH = 2048;

/**
 * A Browser account's sign-in page from what a person typed: `linkedin.com`,
 * `https://www.linkedin.com/login`. https only, a public host name (no IP
 * literal, no localhost or private suffix), no credentials, the default port.
 * The origin is the account's identity; the full URL is where sign-in starts.
 */
export function parseSiteUrl(raw: unknown): SiteResult {
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, error: 'Enter the address of the site, like https://www.example.com' };
  const text = raw.trim();
  if (text.length > MAX_URL_LENGTH) return { ok: false, error: `The address is longer than ${MAX_URL_LENGTH} characters` };
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return { ok: false, error: 'That is not a web address' };
  }
  if (url.protocol !== 'https:') return { ok: false, error: 'Use an https:// address' };
  if (url.username || url.password) return { ok: false, error: 'Leave the sign-in out of the address' };
  if (url.port) return { ok: false, error: 'Use the site’s standard https address, without a port' };
  const host = url.hostname.toLowerCase();
  if (!host.includes('.') || /^[\d.]+$/.test(host) || host.startsWith('[')) {
    return { ok: false, error: 'Use the site’s public name, not an IP address' };
  }
  if (host === 'localhost' || /\.(localhost|local|internal|home|lan|test|invalid|example)$/.test(host)) {
    return { ok: false, error: 'Use a public site: the browser runs in the cloud and cannot reach a private network' };
  }
  url.hash = '';
  return { ok: true, origin: url.origin, startUrl: url.href, host };
}

export function parseCountry(raw: unknown): BrowserCountry | null {
  if (raw === undefined || raw === null || raw === '') return 'US';
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  return (BROWSER_COUNTRIES as readonly string[]).includes(upper) ? (upper as BrowserCountry) : null;
}

/** The label a new account gets when the person gives none: the site's host without `www.`. */
export function defaultAccountLabel(host: string): string {
  return host.replace(/^www\./, '').slice(0, 255);
}
