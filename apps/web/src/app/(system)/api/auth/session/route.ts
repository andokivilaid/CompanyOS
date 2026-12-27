import { getTranslations } from '@/i18n/get-translations';
import { NextRequest, NextResponse } from 'next/server';

import {
  endServerSession,
  markSessionCookiesHttpOnly,
  readServerSession,
  upgradeLegacySessionCookies,
} from '@/lib/auth/server-session';
import { sameOriginRequest } from '@/lib/auth/submit-auth';

export const dynamic = 'force-dynamic';

// ---------------------------------------------------------------------------
// /api/auth/session — the browser's only window onto the HttpOnly session
// cookie (CASA ASVS 2.3.2; `lib/auth/server-session.ts`).
//
// GET    → { session: { access_token, token_type, expires_in, expires_at, user } | null }
//          `min_ttl=<s>` refreshes server-side when the access token has less
//          left; `refresh=1` refreshes unconditionally. Never the refresh token.
// DELETE → { error } ; `scope=global|local|none`. Revokes at GoTrue (unless
//          `none`) and always expires the cookie.
// ---------------------------------------------------------------------------

const NO_STORE = { 'Cache-Control': 'no-store, private', Vary: 'Cookie' } as const;

/** Longest `min_ttl` a caller may ask for: a token lives 3600 s. */
const MAX_MIN_TTL_SECONDS = 600;

/**
 * A page's own `fetch` says `Sec-Fetch-Site: same-origin`. A cross-site page
 * cannot read this response (no CORS), and with this check it cannot trigger
 * a refresh by navigation either. Clients that send no fetch metadata (curl)
 * pass: the cookie is still the credential.
 */
function sameOriginFetch(request: NextRequest): boolean {
  const site = request.headers.get('sec-fetch-site');
  return !site || site === 'same-origin';
}

export async function GET(request: NextRequest) {
  const t = await getTranslations('auth.routeErrors');
  if (!sameOriginFetch(request)) {
    return NextResponse.json({ message: t('crossSite') }, { status: 403, headers: NO_STORE });
  }
  const params = request.nextUrl.searchParams;
  const minTtl = Number(params.get('min_ttl'));
  const read = await readServerSession({
    minTtlSeconds: Number.isFinite(minTtl) ? Math.min(Math.max(minTtl, 0), MAX_MIN_TTL_SECONDS) : 0,
    forceRefresh: params.get('refresh') === '1',
  });

  if (read.status === 'unavailable') {
    return NextResponse.json({ message: read.message }, { status: 503, headers: NO_STORE });
  }

  if (read.session) {
    // A refresh already wrote the cookie with HttpOnly; otherwise rewrite the
    // cookie this browser signed in with before the change, once.
    if (read.refreshed) await markSessionCookiesHttpOnly();
    else await upgradeLegacySessionCookies();
  }

  return NextResponse.json({ session: read.session }, { headers: NO_STORE });
}

export async function DELETE(request: NextRequest) {
  const t = await getTranslations('auth.routeErrors');
  if (!sameOriginRequest(request)) {
    return NextResponse.json({ message: t('crossSite') }, { status: 403, headers: NO_STORE });
  }
  const raw = request.nextUrl.searchParams.get('scope');
  const scope = raw === 'local' || raw === 'none' ? raw : 'global';
  const error = await endServerSession(scope);
  return NextResponse.json({ error }, { headers: NO_STORE });
}
