/**
 * External Apps: an App hosted elsewhere that Kortix lists and frames by URL
 * (`apps.external_url`). Kortix never deploys, wakes or bills it.
 */
import { readCapped } from '../shared/html-link-meta';
import { safeEgressFetch } from '../shared/ssrf-guard';
import { externalIconUrl } from './site-icon';

/** `source` (a CSP host source such as `https://*.kortix.com`) matches `origin`. */
function sourceMatches(source: string, origin: URL): boolean {
  const match = /^(?:(https?):\/\/)?(\*\.)?([^/:]+)(?::(\d+|\*))?/.exec(source);
  if (!match) return false;
  const [, scheme, wildcard, host] = match;
  if (scheme && `${scheme}:` !== origin.protocol) return false;
  return wildcard ? origin.hostname.endsWith(`.${host}`) : origin.hostname === host;
}

/**
 * Do these response headers let `frameOrigin` frame the page? CSP
 * `frame-ancestors` wins over `X-Frame-Options` (a browser ignores XFO when
 * the CSP sets it), and every CSP policy in the header must allow it.
 */
export function allowsFraming(headers: Headers, frameOrigin: string): boolean {
  const origin = new URL(frameOrigin);
  const policies = (headers.get('content-security-policy') ?? '').split(',');
  let ancestorsSet = false;
  for (const policy of policies) {
    const directive = policy.split(';').map((part) => part.trim().split(/\s+/))
      .find(([name]) => name?.toLowerCase() === 'frame-ancestors');
    if (!directive) continue;
    ancestorsSet = true;
    const sources = directive.slice(1).map((source) => source.toLowerCase());
    const allowed = sources.some((source) =>
      source === '*' || source === `${origin.protocol}` || (!source.startsWith("'") && sourceMatches(source, origin)));
    if (!allowed) return false;
  }
  if (ancestorsSet) return true;
  const xfo = headers.get('x-frame-options')?.trim().toLowerCase();
  return xfo !== 'deny' && xfo !== 'sameorigin';
}

/** How much of an external App's page is read for its icon link: the link is in the head. */
const EXTERNAL_PAGE_MAX_BYTES = 256 * 1024;

/**
 * Read whether `frameOrigin` (the web app) may frame `url`, and the page's
 * icon (`externalIconUrl`). One GET, 5 s, through the SSRF guard; at most
 * 256 KB of an HTML body is read. A site the API cannot reach (a private
 * address, a timeout) counts as frameable: the viewer's browser may reach
 * what the API cannot, and the App view keeps an "open in a new tab" control
 * for the frame that stays blank. It then has no icon: an icon URL is kept
 * only on the origin the guard reached.
 */
export async function probeExternalSite(
  url: string,
  frameOrigin: string,
  fetchSafe: typeof safeEgressFetch = safeEgressFetch,
): Promise<{ frameable: boolean; iconUrl: string | null }> {
  // The guard pins the resolved address, so `response.url` names an IP, not
  // the page: the last URL the guard checked is the page (a redirect included).
  let pageUrl = url;
  try {
    const response = await fetchSafe(url, {
      signal: AbortSignal.timeout(5_000),
      headers: { accept: 'text/html' },
      checkUrl: (next) => {
        pageUrl = next.href;
      },
    });
    const frameable = allowsFraming(response.headers, frameOrigin);
    let html: string | null = null;
    if (response.ok && (response.headers.get('content-type') ?? '').toLowerCase().includes('text/html')) {
      html = new TextDecoder().decode(await readCapped(response, EXTERNAL_PAGE_MAX_BYTES).catch(() => new Uint8Array()));
    } else {
      await response.body?.cancel().catch(() => undefined);
    }
    return { frameable, iconUrl: externalIconUrl(html, pageUrl) };
  } catch {
    // The guard refused the address, or the page did not answer: no icon names
    // a host the API did not reach, so the App keeps its glyph.
    return { frameable: true, iconUrl: null };
  }
}

/**
 * Whether a space's `link` tab may embed `url` in the web app (`frameOrigin`).
 * One HEAD through the SSRF guard (`safeEgressFetch`: public addresses only,
 * every redirect re-checked, at most 3), then one GET when the HEAD fails or
 * answers 4xx/5xx (many sites refuse HEAD). 5 s per request. Unlike
 * `probeExternalSite`, a page the API cannot reach (a private address, a timeout,
 * an error status) counts as NOT embeddable: the tab then shows a link card,
 * which works for any page, instead of a frame that may stay blank.
 */
export async function probeLinkEmbeddable(
  url: string,
  frameOrigin: string,
  fetchSafe: typeof safeEgressFetch = safeEgressFetch,
): Promise<boolean> {
  const request = async (method: 'HEAD' | 'GET') => {
    const response = await fetchSafe(url, {
      method,
      maxRedirects: 3,
      signal: AbortSignal.timeout(5_000),
      headers: { accept: 'text/html' },
    });
    await response.body?.cancel().catch(() => undefined);
    return response;
  };
  let response = await request('HEAD').catch(() => null);
  if (!response || response.status >= 400) response = await request('GET').catch(() => null);
  if (!response || response.status >= 400) return false;
  return allowsFraming(response.headers, frameOrigin);
}
