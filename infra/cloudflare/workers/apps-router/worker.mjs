const ENVIRONMENTS = new Set(['dev', 'staging', 'prod', 'preview']);
/**
 * Who may frame an App on its Kortix host: the Kortix web app (its dashboard
 * previews Apps), as exact origins. Never a wildcard such as
 * `https://*.kortix.com`: every tenant's App and sandbox preview is served
 * under kortix.com, and it would let one tenant frame another tenant's App.
 * The same list as the API's appFrameAncestors() for cloud.
 */
const APP_FRAME_ANCESTORS = [
  "frame-ancestors 'self'",
  'https://kortix.com',
  'https://www.kortix.com',
  'https://dev.kortix.com',
  'https://staging.kortix.com',
  'https://kortix.cloud',
  'https://www.kortix.cloud',
  'http://localhost:*',
  'http://127.0.0.1:*',
].join(' ');

function withoutFrameAncestors(value) {
  return value
    .split(';')
    .map((directive) => directive.trim())
    .filter((directive) => directive && !/^frame-ancestors(?:\s|$)/i.test(directive));
}

function embeddableAppHeaders(upstreamHeaders) {
  const headers = new Headers(upstreamHeaders);
  headers.delete('x-frame-options');
  const enforced = withoutFrameAncestors(headers.get('content-security-policy') || '');
  headers.set('content-security-policy', [...enforced, APP_FRAME_ANCESTORS].join('; '));
  const reportOnlyKey = 'content-security-policy-report-only';
  const reportOnly = headers.get(reportOnlyKey);
  if (reportOnly && /frame-ancestors/i.test(reportOnly)) {
    const remaining = withoutFrameAncestors(reportOnly);
    if (remaining.length) headers.set(reportOnlyKey, remaining.join('; '));
    else headers.delete(reportOnlyKey);
  }
  return headers;
}

/**
 * The environment a hostname belongs to. An App host carries it as its first
 * label prefix (`dev-<slug>-<key>.apps.kortix.com`). A custom domain an App's
 * owner connected (`app.acme.com`) carries none: it reaches one of the
 * `kortix-apps-domains-<env>` scripts (wrangler.domains.toml) through its own
 * route, and that script's CUSTOM_DOMAIN_ENVIRONMENT names the environment.
 */
function environmentOf(hostname, env) {
  const base = (env.APPS_BASE_DOMAIN || 'apps.kortix.com').toLowerCase();
  if (hostname.endsWith(`.${base}`)) return { environment: hostname.split('-', 1)[0], customDomain: false };
  if (env.CUSTOM_DOMAIN_ENVIRONMENT) return { environment: env.CUSTOM_DOMAIN_ENVIRONMENT, customDomain: true };
  return null;
}

function backendFor(hostname, env) {
  const found = environmentOf(hostname, env);
  if (!found || !ENVIRONMENTS.has(found.environment)) return null;
  return {
    environment: found.environment,
    customDomain: found.customDomain,
    backend: {
      dev: env.DEV_API_ORIGIN,
      staging: env.STAGING_API_ORIGIN,
      prod: env.PROD_API_ORIGIN,
      preview: env.PREVIEW_API_ORIGIN,
    }[found.environment],
  };
}

function edgeSecretFor(environment, env) {
  return {
    dev: env.DEV_EDGE_SECRET,
    staging: env.STAGING_EDGE_SECRET,
    prod: env.PROD_EDGE_SECRET,
    preview: env.PREVIEW_EDGE_SECRET,
  }[environment] || env.EDGE_SECRET;
}

async function hmac(secret, value) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(value)));
  let binary = '';
  for (const byte of signature) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export async function signAppRequest(request, timestamp, secret) {
  const url = new URL(request.url);
  return hmac(
    secret,
    `${timestamp}\n${url.hostname.toLowerCase()}\n${request.method.toUpperCase()}\n${url.pathname}${url.search}`,
  );
}

// Edge cache for public static App files. The API marks a response shareable
// (EDGE_CACHEABLE) only for a public static App; an App's own headers cannot.
// The Worker stores only marked, immutable, cookie-free 200s, keyed on the App
// host, path, query, and negotiated encoding. The edge TTL bounds how long a
// copy outlives a public-to-private switch or an App deletion: there is no purge.
const EDGE_CACHEABLE = 'x-kortix-edge-cacheable';
const BROWSER_CACHE_CONTROL = 'x-kortix-browser-cache-control';
const EDGE_TTL_SECONDS = 3600;

/** The encoding the API will choose for this client, by the API's own rule. */
function edgeEncoding(acceptEncoding) {
  const accepted = (acceptEncoding || '').toLowerCase();
  if (/\bbr\b/.test(accepted)) return 'br';
  if (/\bgzip\b/.test(accepted)) return 'gzip';
  return 'identity';
}

/** The cache entry for a cacheable request, or null for one the edge never answers. */
function edgeCacheEntry(request, url) {
  if (typeof caches === 'undefined' || request.method !== 'GET') return null;
  if (request.headers.has('range') || request.headers.has('upgrade')) return null;
  const encoding = edgeEncoding(request.headers.get('accept-encoding'));
  const key = `${url.origin}${url.pathname}${url.search}${url.search ? '&' : '?'}__kortix_enc=${encoding}`;
  return { encoding, key: new Request(key) };
}

function edgeStorable(response) {
  const headers = response.headers;
  const cacheControl = (headers.get('cache-control') || '').toLowerCase().split(',').map((part) => part.trim());
  const vary = (headers.get('vary') || '').toLowerCase().split(',').map((part) => part.trim()).filter(Boolean);
  return response.status === 200
    && headers.get(EDGE_CACHEABLE) === 'public'
    && cacheControl.includes('public')
    && cacheControl.includes('immutable')
    && !headers.has('set-cookie')
    && vary.every((name) => name === 'accept-encoding');
}

function fromEdge(hit) {
  const output = new Response(hit.body, hit);
  output.headers.set('cache-control', output.headers.get(BROWSER_CACHE_CONTROL) || 'public, max-age=0, must-revalidate');
  output.headers.delete(BROWSER_CACHE_CONTROL);
  output.headers.set('x-kortix-edge-cache', 'HIT');
  return output;
}

function edgeCopy(response) {
  const copy = new Response(response.clone().body, response);
  copy.headers.set(BROWSER_CACHE_CONTROL, response.headers.get('cache-control'));
  copy.headers.set('cache-control', `public, max-age=${EDGE_TTL_SECONDS}`);
  copy.headers.delete('x-kortix-edge-cache');
  copy.headers.delete(EDGE_CACHEABLE);
  return copy;
}

// A browser page load asks for many files at once (Documenso: about 200). Part
// of such a burst is refused for a moment by the platform, not by the App:
// the API's App proxy answers `app_starting` (202, or 503 to a browser
// sub-resource) even while the machine runs, and Platinum answers 503 with a
// transient `x-pt-edge-verdict` (its per-request token revocation lookup times
// out under the burst, or its transport cap is full). A browser does not retry
// a failed module script, so the page stays broken. The Worker retries an
// idempotent GET that got such an answer, with jittered backoff so the retries
// of one burst spread out, for about 6 s of waiting before it gives up and
// returns that answer. A navigation keeps the API's HTML starting page, which
// refreshes itself.
const DEFAULT_STARTING_RETRY_DELAYS_MS = [200, 400, 800, 1200, 1600, 2000];
let startingRetryDelaysMs = DEFAULT_STARTING_RETRY_DELAYS_MS;

/** Test hook: the retry delays (no jitter). `null` restores the defaults. */
export function setStartingRetryDelaysForTests(delays) {
  startingRetryDelaysMs = delays ?? DEFAULT_STARTING_RETRY_DELAYS_MS;
}

function retriesWhileStarting(request) {
  return request.method === 'GET' && !request.headers.has('upgrade');
}

/** Platinum verdicts that mean "refused for now", never "this sandbox or token is gone". */
const TRANSIENT_PLATINUM_VERDICTS = new Set(['revocation-unavailable', 'edge-transport-overloaded']);

/**
 * True for a platform refusal worth retrying: the API's JSON `app_starting`, or
 * Platinum's 503 with a transient verdict. Never for an App's own response.
 */
async function platformRefusedForNow(response) {
  if (response.status === 503 && TRANSIENT_PLATINUM_VERDICTS.has(response.headers.get('x-pt-edge-verdict'))) return true;
  // The API's 502 `app_upstream_unavailable`: it could not reach a warm App
  // in a burst (API v0.17.0). Cloudflare swaps an origin 502 for its own
  // "Host Error" page, so the Worker may see either. A 502 the App sent itself
  // carries Platinum's `x-pt-edge-served` and passes through.
  if (response.status === 502 && !response.headers.has('x-pt-edge-served')) return true;
  if (response.status !== 202 && response.status !== 503) return false;
  if (!(response.headers.get('content-type') || '').toLowerCase().includes('application/json')) return false;
  const body = await response.clone().json().catch(() => null);
  return body?.code === 'app_starting';
}

function startingRetryDelay(attempt) {
  const base = startingRetryDelaysMs[attempt];
  if (startingRetryDelaysMs !== DEFAULT_STARTING_RETRY_DELAYS_MS) return base;
  return Math.round(base * (0.5 + Math.random()));
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const selected = backendFor(url.hostname.toLowerCase(), env);
    if (!selected?.backend) {
      return Response.json({ error: 'Invalid Kortix App environment' }, { status: 404 });
    }
    const edgeSecret = edgeSecretFor(selected.environment, env);
    if (!edgeSecret) {
      return Response.json({ error: 'Kortix Apps edge is not configured' }, { status: 503 });
    }
    // A URL parser reads `//host/...` as a new host. No App path starts so.
    if (/^\/[\/\\]/.test(url.pathname)) {
      return Response.json({ error: 'Invalid App path' }, { status: 400 });
    }
    const edge = edgeCacheEntry(request, url);
    if (edge) {
      const hit = await caches.default.match(edge.key).catch(() => undefined);
      if (hit) return fromEdge(hit);
    }
    // Copy the path onto the API origin; resolving it could change the host.
    const target = new URL(selected.backend);
    target.pathname = url.pathname;
    target.search = url.search;
    // Each attempt gets its own timestamp and signature.
    const forward = async () => {
      const timestamp = String(Date.now());
      const headers = new Headers(request.headers);
      headers.delete('x-kortix-app-host');
      headers.delete('x-kortix-app-timestamp');
      headers.delete('x-kortix-app-signature');
      headers.set('x-kortix-app-host', url.hostname);
      headers.set('x-kortix-app-timestamp', timestamp);
      headers.set('x-kortix-app-signature', await signAppRequest(request, timestamp, edgeSecret));
      headers.set('x-forwarded-host', url.host);
      headers.set('x-forwarded-proto', 'https');
      // The API zone refuses a request with no User-Agent (403). Node's `ws`
      // client sends none, so server-side clients need one.
      if (!headers.get('user-agent')) headers.set('user-agent', 'kortix-apps-router');
      // One stored variant per encoding: ask the API for exactly that encoding.
      if (edge) headers.set('accept-encoding', edge.encoding);
      return fetch(new Request(target, {
        method: request.method,
        headers,
        body: request.body,
        redirect: 'manual',
      }));
    };

    let response;
    let retries = 0;
    try {
      response = await forward();
      if (retriesWhileStarting(request)) {
        while (retries < startingRetryDelaysMs.length && await platformRefusedForNow(response)) {
          await new Promise((resolve) => setTimeout(resolve, startingRetryDelay(retries)));
          retries += 1;
          await response.body?.cancel().catch(() => {});
          response = await forward();
        }
      }
    } catch {
      return Response.json(
        { error: 'Kortix App control plane is unavailable' },
        { status: 503, headers: { 'retry-after': '5' } },
      );
    }
    // Cloudflare attaches the accepted socket to this non-standard property.
    // Constructing a new Response would drop it and break WebSocket upgrades.
    if (response.status === 101 || response.webSocket) return response;
    // Kortix frames an App on its Kortix host only. On the owner's own domain
    // the App's framing headers stand as the App sent them.
    const output = new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: selected.customDomain ? new Headers(response.headers) : embeddableAppHeaders(response.headers),
    });
    output.headers.set('x-kortix-app-environment', selected.environment);
    if (retries) output.headers.set('x-kortix-edge-retries', String(retries));
    output.headers.delete('cloudflare-cdn-cache-control');
    if (edge) {
      output.headers.set('x-kortix-edge-cache', 'MISS');
      if (edgeStorable(output)) {
        const stored = caches.default.put(edge.key, edgeCopy(output)).catch(() => {});
        if (ctx?.waitUntil) ctx.waitUntil(stored);
      }
    }
    output.headers.delete(EDGE_CACHEABLE);
    return output;
  },
};
