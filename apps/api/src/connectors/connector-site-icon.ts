/**
 * The icon a public site publishes for itself, for a connector the catalogue
 * cannot place (a custom MCP URL such as `https://mcp.snaps.design/mcp`).
 *
 * The API reads the home page of the site that owns the connector's host
 * (`mcp.snaps.design` → `https://snaps.design/`) and takes the icon the page
 * links. The request goes to that site only, through the SSRF guard: a host
 * that resolves to a private address gets no icon, and the hostname is never
 * sent to a third-party icon service (`connector-icon.ts`).
 *
 * Results are cached per site for the whole process: a found icon for a day,
 * a miss for an hour. A cold read is capped by the caller.
 */
import { safeEgressFetch } from '../shared/ssrf-guard';

const HIT_TTL_MS = 24 * 60 * 60_000;
const MISS_TTL_MS = 60 * 60_000;
const CACHE_MAX = 500;
const FETCH_TIMEOUT_MS = 4000;
const MAX_HTML_BYTES = 256 * 1024;
/** At most this many `<link>` tags are read per page. */
const MAX_LINK_TAGS = 200;

/** Second-level labels under a two-letter country code (`example.co.uk`). */
const COUNTRY_SLDS = new Set(['co', 'com', 'net', 'org', 'ac', 'gov', 'edu', 'or', 'ne', 'go']);

/**
 * Platforms that give each customer a subdomain. There the customer's own
 * name is the site: `my-mcp.vercel.app` is not Vercel. Public Suffix List
 * private entries, the ones MCP servers are commonly deployed on.
 */
const SHARED_HOSTING_SUFFIXES = [
  'vercel.app',
  'netlify.app',
  'workers.dev',
  'pages.dev',
  'github.io',
  'gitlab.io',
  'herokuapp.com',
  'onrender.com',
  'fly.dev',
  'up.railway.app',
  'railway.app',
  'deno.dev',
  'deno.net',
  'replit.app',
  'repl.co',
  'modal.run',
  'run.app',
  'appspot.com',
  'cloudfunctions.net',
  'azurewebsites.net',
  'azurecontainerapps.io',
  'amazonaws.com',
  'on.aws',
  'supabase.co',
  'ngrok.app',
  'ngrok-free.app',
  'ngrok.io',
  'trycloudflare.com',
  'smithery.ai',
  'glitch.me',
  'web.app',
  'firebaseapp.com',
  'koyeb.app',
  'northflank.app',
];

/** Names that never resolve on the public internet. */
const LOCAL_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home.arpa', '.intranet', '.corp'];

/**
 * The site that owns `host`: its registrable domain, best effort
 * (`api.mobbin.com` → `mobbin.com`, `mcp.example.co.uk` → `example.co.uk`,
 * `mcp.acme.vercel.app` → `acme.vercel.app`).
 * `null` for an IP address, a single-label name, or a local-only name.
 */
export function siteDomainForHost(host: string): string | null {
  const name = host.trim().toLowerCase().replace(/\.$/, '');
  if (!name || name.includes(':') || /^[\d.]+$/.test(name)) return null;
  if (name === 'localhost' || LOCAL_SUFFIXES.some((suffix) => name.endsWith(suffix))) return null;
  const labels = name.split('.');
  if (labels.length < 2 || labels.some((label) => !/^[a-z0-9-]+$/.test(label))) return null;
  const shared = SHARED_HOSTING_SUFFIXES.find((suffix) => name.endsWith(`.${suffix}`));
  if (shared) {
    // The customer's label plus the platform suffix, never the platform itself.
    const keep = shared.split('.').length + 1;
    return labels.slice(-keep).join('.');
  }
  const tld = labels[labels.length - 1]!;
  const sld = labels[labels.length - 2]!;
  const keep = tld.length === 2 && COUNTRY_SLDS.has(sld) && labels.length >= 3 ? 3 : 2;
  return labels.slice(-keep).join('.');
}

interface IconLink {
  href: string;
  rank: number;
  size: number;
}

function attribute(tag: string, name: string): string | null {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(tag);
  return match ? (match[1] ?? match[2] ?? match[3] ?? '').trim() : null;
}

function largestSize(sizes: string | null): number {
  if (!sizes) return 0;
  if (/\bany\b/i.test(sizes)) return 512;
  return Math.max(0, ...[...sizes.matchAll(/(\d+)x\d+/gi)].map((m) => Number(m[1])));
}

const ENTITIES: Record<string, string> = { amp: '&', quot: '"', apos: "'", '#39': "'", '#x2f': '/', '#47': '/' };

/** One pass, so a decoded `&` never starts a second entity (`&amp;quot;` is `&quot;`). */
function decodeEntities(value: string): string {
  return value.replace(/&(amp|quot|apos|#0*39|#x2f|#0*47);/gi, (entity, name: string) =>
    ENTITIES[name.toLowerCase().replace(/^#0+/, '#')] ?? entity);
}

/**
 * Every icon a page links, best first, as absolute http(s) URLs: an
 * `apple-touch-icon` (a 180 px square tile), then SVG, then the largest
 * `icon`.
 */
export function siteIconCandidates(html: string, pageUrl: string): string[] {
  const links: IconLink[] = [];
  // `[^<>]{0,2048}` stops a tag at the next `<` or after 2 KB, so a hostile
  // page of unclosed `<link` tokens costs linear time, not quadratic.
  let seen = 0;
  for (const [tag] of html.matchAll(/<link\b[^<>]{0,2048}>/gi)) {
    if (++seen > MAX_LINK_TAGS) break;
    const rel = attribute(tag, 'rel')?.toLowerCase().split(/\s+/) ?? [];
    const raw = attribute(tag, 'href');
    if (!raw || raw.startsWith('data:')) continue;
    const href = decodeEntities(raw);
    const touch = rel.includes('apple-touch-icon') || rel.includes('apple-touch-icon-precomposed');
    if (!touch && !rel.includes('icon')) continue;
    const svg = /\.svg(?:$|[?#])/i.test(href) || attribute(tag, 'type') === 'image/svg+xml';
    links.push({
      href,
      rank: touch ? 2 : svg ? 1 : 0,
      size: touch ? 180 : svg ? 512 : largestSize(attribute(tag, 'sizes')),
    });
  }
  links.sort((a, b) => b.rank - a.rank || b.size - a.size);
  const urls: string[] = [];
  for (const link of links) {
    try {
      const url = new URL(link.href, pageUrl);
      // https only: a viewer's browser loads this URL, and an http icon on an
      // https page is blocked anyway.
      if (url.protocol === 'https:' && !urls.includes(url.href)) urls.push(url.href);
    } catch {
      // A malformed href: skip it.
    }
  }
  return urls;
}

/** The best icon a page links, or `null`. */
export function pickSiteIcon(html: string, pageUrl: string): string | null {
  return siteIconCandidates(html, pageUrl)[0] ?? null;
}

async function readCapped(res: Response): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < MAX_HTML_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  await reader.cancel().catch(() => undefined);
  return new TextDecoder().decode(Buffer.concat(chunks).subarray(0, MAX_HTML_BYTES));
}

export type SiteFetch = (
  url: string,
  init: RequestInit & { checkUrl?: (url: URL, from: URL | null) => void },
) => Promise<Response>;

/**
 * Many sites refuse a request that does not look like a browser, and the icon
 * is loaded by the viewer's browser in the end. The token names Kortix.
 */
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Kortix-Connector-Icon/1.0';

/** At most this many candidates are checked per site. */
const MAX_CANDIDATES = 5;

async function readPage(domain: string, fetchImpl: SiteFetch): Promise<{ html: string; url: string }> {
  // The guard pins the resolved address, so `res.url` is not the page's URL:
  // the last URL it checked is (a redirect to `www.` included).
  let url = `https://${domain}/`;
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { accept: 'text/html', 'user-agent': USER_AGENT },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      checkUrl: (next) => {
        url = next.href;
      },
    });
    const type = res.headers.get('content-type') ?? '';
    if (res.ok && type.includes('html')) return { html: await readCapped(res), url };
    await res.body?.cancel().catch(() => undefined);
  } catch {
    // Unreachable or refused: the favicon guesses below may still answer.
  }
  return { html: '', url };
}

/**
 * True when `url` answers 200 with an image, so a viewer sees a logo, not a
 * broken one. The fetch goes through the SSRF guard, so an icon URL on a
 * private or local address is refused here and never reaches a viewer's
 * browser.
 */
async function isImage(url: string, fetchImpl: SiteFetch): Promise<boolean> {
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { accept: 'image/*', 'user-agent': USER_AGENT },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const type = (res.headers.get('content-type') ?? '').toLowerCase();
    await res.body?.cancel().catch(() => undefined);
    // Some servers send an `.ico` as a generic binary.
    return res.ok && (type.startsWith('image/') || (/\.ico(?:$|\?)/i.test(url) && type.includes('octet-stream')));
  } catch {
    return false;
  }
}

async function loadSiteIcon(domain: string, fetchImpl: SiteFetch): Promise<string | null> {
  const page = await readPage(domain, fetchImpl);
  const candidates = [
    ...siteIconCandidates(page.html, page.url),
    // A site that links no icon, or that refused the page, still serves the browser default.
    new URL('/favicon.ico', page.url).href,
    `https://${domain}/favicon.ico`,
  ].filter((url, index, all) => all.indexOf(url) === index);
  for (const url of candidates.slice(0, MAX_CANDIDATES)) {
    if (await isImage(url, fetchImpl)) return url;
  }
  return null;
}

// replica-local: a per-process cache of public site icons; a cold replica refetches.
const cache = new Map<string, { at: number; ttl: number; value: Promise<string | null> }>();

/**
 * The icon of the site that owns `host`, or `null`. Never rejects. Concurrent
 * reads of one site share a request.
 */
export function siteIconForHost(host: string, fetchImpl: SiteFetch = safeEgressFetch): Promise<string | null> {
  const domain = siteDomainForHost(host);
  if (!domain) return Promise.resolve(null);
  const now = Date.now();
  const hit = cache.get(domain);
  if (hit && now - hit.at < hit.ttl) return hit.value;
  const entry = { at: now, ttl: HIT_TTL_MS, value: Promise.resolve<string | null>(null) };
  entry.value = loadSiteIcon(domain, fetchImpl)
    .catch(() => null)
    .then((icon) => {
      if (!icon) entry.ttl = MISS_TTL_MS;
      return icon;
    });
  cache.delete(domain);
  cache.set(domain, entry);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  return entry.value;
}

/** Test seam: forget every cached site icon. */
export function clearSiteIconCacheForTest(): void {
  cache.clear();
}
