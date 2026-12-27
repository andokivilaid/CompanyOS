import { APP_EDGE_HEADERS } from '../shared/edge-signature';
import { isKortixToken } from '../shared/crypto';
import { appAccessCookieName } from './access';
import { resolveAppHost } from './hostnames';
import { APP_AUTHORIZATION_HEADER, type AppViewerHeaders } from './public-proxy-access';
import { appFrameAncestors } from './public-proxy-status';
import { APP_VIEWER_HEADER, APP_VIEWER_TOKEN_HEADER } from './viewer';
import { stripFrameAncestors } from '../sandbox-proxy/preview-response';
const EDGE_HOST_HEADER = APP_EDGE_HEADERS.host;
const EDGE_TIMESTAMP_HEADER = APP_EDGE_HEADERS.timestamp;
const EDGE_SIGNATURE_HEADER = APP_EDGE_HEADERS.signature;

const KORTIX_COOKIE_NAMES = new Set([
  appAccessCookieName(false),
  appAccessCookieName(true),
  '__preview_session',
]);

/** The `Cookie` header without Kortix cookies; null when nothing is left. */
function withoutKortixCookies(cookieHeader: string | null): string | null {
  if (!cookieHeader) return null;
  const kept = cookieHeader
    .split(';')
    .map((pair) => pair.trim())
    .filter((pair) => {
      if (!pair) return false;
      const name = pair.slice(0, pair.indexOf('=') === -1 ? pair.length : pair.indexOf('=')).trim();
      return !KORTIX_COOKIE_NAMES.has(name);
    });
  return kept.length ? kept.join('; ') : null;
}

export function appUpstreamHeaders(
  request: Request,
  providerHeaders: Record<string, string>,
  publicHost: string,
  viewer?: AppViewerHeaders | null,
): Headers {
  const headers = new Headers(request.headers);
  for (const name of [
    'host', 'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
    'te', 'trailer', 'transfer-encoding', 'upgrade',
    // A Kortix credential header, never the App's own.
    'x-kortix-token',
    EDGE_HOST_HEADER, EDGE_TIMESTAMP_HEADER, EDGE_SIGNATURE_HEADER,
    // Deleted unconditionally, THEN set from what the gate resolved: a client
    // must never be able to hand the App an identity of its own choosing.
    APP_VIEWER_HEADER,
    APP_VIEWER_TOKEN_HEADER,
    // The gate's own credential header: consumed here, never forwarded.
    APP_AUTHORIZATION_HEADER,
  ]) headers.delete(name);
  // App code must never receive a Kortix credential. `Authorization` carries
  // one when a CLI, CI job, or agent calls a non-public App with a PAT,
  // session, or service-account token; that header is removed. Any other
  // `Authorization` value belongs to the App (its own API key) and passes.
  const authorization = headers.get('authorization') ?? '';
  if (/^bearer\s/i.test(authorization) && isKortixToken(authorization.slice(7).trim())) {
    headers.delete('authorization');
  }
  if (isKortixToken((headers.get('x-api-key') ?? '').trim())) headers.delete('x-api-key');
  // Kortix cookies are the gate's, not the App's: the App access cookie and the
  // preview session cookie. Every other cookie is the App's own.
  const cookie = withoutKortixCookies(headers.get('cookie'));
  if (cookie === null) headers.delete('cookie');
  else headers.set('cookie', cookie);
  if (viewer) {
    headers.set(APP_VIEWER_HEADER, viewer.context);
    if (viewer.token) headers.set(APP_VIEWER_TOKEN_HEADER, viewer.token);
  }
  headers.set('x-kortix-app-host', publicHost);
  headers.set('x-forwarded-host', publicHost);
  headers.set('x-forwarded-proto', 'https');
  // Bun fetch transparently decodes compressed upstream bodies but preserves
  // the upstream Content-Encoding header. Request identity bytes so the public
  // client never attempts to decode an already-decoded body a second time.
  headers.set('accept-encoding', 'identity');
  for (const [name, value] of Object.entries(providerHeaders)) headers.set(name, value);
  return headers;
}

/**
 * Set by the API, never by an App: this response is the same for every viewer
 * of the App host, so the apps-router Worker may keep it in its edge cache.
 */
export const APP_EDGE_CACHEABLE_HEADER = 'x-kortix-edge-cacheable';

/** Only the App's own origin may frame it: the rule on an owner's domain when the App sets none. */
const OWN_ORIGIN_FRAMING = "frame-ancestors 'self'";

/**
 * Whether a request came in on its owner's own domain: any host that is not
 * one of Kortix's App hosts. There the App's framing policy stands, and the
 * `*.kortix.com` framing rule of Kortix hosts never applies.
 */
export function ownDomainHost(publicHost: string): boolean {
  return resolveAppHost(publicHost) === null;
}

/**
 * Preserve App security policy while allowing the Kortix preview browser to
 * frame it. On the owner's own domain (`ownDomain`) Kortix frames nothing: the
 * App's framing policy stands, and an App that sets none (a static App cannot)
 * can be framed by its own origin only.
 */
export function appPublicResponseHeaders(upstreamHeaders: Headers, options: { ownDomain?: boolean } = {}): Headers {
  const headers = new Headers(upstreamHeaders);
  // An App's own headers never mark a response shareable at the edge.
  headers.delete(APP_EDGE_CACHEABLE_HEADER);
  // The API origin hostnames are Cloudflare-proxied, and Cloudflare keys its
  // cache on the API host and path, not the App host. Only the apps-router
  // Worker decides edge caching, keyed on the App host.
  headers.set('cloudflare-cdn-cache-control', 'no-store');

  if (options.ownDomain) {
    const csp = headers.get('content-security-policy')?.trim().replace(/;$/, '') ?? '';
    if (!headers.has('x-frame-options') && !/frame-ancestors/i.test(csp)) {
      headers.set('content-security-policy', [csp, OWN_ORIGIN_FRAMING].filter(Boolean).join('; '));
    }
    return headers;
  }

  headers.delete('x-frame-options');

  const enforced = stripFrameAncestors(headers.get('content-security-policy') || '');
  headers.set('content-security-policy', [enforced, appFrameAncestors()].filter(Boolean).join('; '));

  const reportOnlyKey = 'content-security-policy-report-only';
  const reportOnly = headers.get(reportOnlyKey);
  if (reportOnly && /frame-ancestors/i.test(reportOnly)) {
    const remaining = stripFrameAncestors(reportOnly);
    if (remaining) headers.set(reportOnlyKey, remaining);
    else headers.delete(reportOnlyKey);
  }
  return headers;
}

/** A Kortix page (the access gate, a status page) on the owner's own domain: framed by that origin only. */
export function kortixPageOnOwnDomain(response: Response): Response {
  const csp = response.headers.get('content-security-policy');
  if (csp) response.headers.set('content-security-policy', [stripFrameAncestors(csp), OWN_ORIGIN_FRAMING].filter(Boolean).join('; '));
  return response;
}
