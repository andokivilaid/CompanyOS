import { NextRequest, NextResponse } from 'next/server';

import { sameOriginRequest } from '@/lib/auth/submit-auth';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

// ---------------------------------------------------------------------------
// POST /api/auth/authorize-url — start a Google or SAML SSO sign-in on the
// server and answer the identity provider's URL for the browser to open.
//
// The PKCE code verifier is written HERE, as an HttpOnly cookie on this
// response, so `/auth/callback` (or the desktop window that loads it) can
// exchange the code without any page script holding the verifier.
//
//   { kind: 'oauth', provider: 'google', redirectTo }
//   { kind: 'sso', domain | providerId, redirectTo }
//   → { url } | { error: { message, code } }
// ---------------------------------------------------------------------------

const NO_STORE = { 'Cache-Control': 'no-store, private' } as const;
const OAUTH_PROVIDERS = new Set(['google']);

type Body = {
  kind?: unknown;
  provider?: unknown;
  domain?: unknown;
  providerId?: unknown;
  redirectTo?: unknown;
};

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

/** The callback must be on this app's own origin; GoTrue's allow list is the second check. */
function sameOriginRedirect(raw: string | null, origin: string | null): string | null {
  if (!raw || !origin) return null;
  try {
    const url = new URL(raw);
    return url.origin === new URL(origin).origin ? url.toString() : null;
  } catch {
    return null;
  }
}

const refuse = (message: string, status = 400) =>
  NextResponse.json({ error: { message, code: null } }, { status, headers: NO_STORE });

export async function POST(request: NextRequest) {
  if (!sameOriginRequest(request)) return refuse('Cross-site request refused', 403);
  let body: Body;
  try {
    body = (await request.json()) as Body;
  } catch {
    return refuse('Invalid request');
  }
  const redirectTo = sameOriginRedirect(text(body.redirectTo), request.headers.get('origin'));
  if (!redirectTo) return refuse('Invalid redirect');

  const supabase = await createClient();
  let result: { data: { url?: string | null } | null; error: { message: string; code?: string } | null };
  if (body.kind === 'oauth') {
    const provider = text(body.provider);
    if (!provider || !OAUTH_PROVIDERS.has(provider)) return refuse('Unsupported provider');
    result = await supabase.auth.signInWithOAuth({
      provider: provider as 'google',
      options: { redirectTo, skipBrowserRedirect: true },
    });
  } else if (body.kind === 'sso') {
    const domain = text(body.domain);
    const providerId = text(body.providerId);
    if (providerId) {
      result = await supabase.auth.signInWithSSO({ providerId, options: { redirectTo, skipBrowserRedirect: true } });
    } else if (domain) {
      result = await supabase.auth.signInWithSSO({ domain, options: { redirectTo, skipBrowserRedirect: true } });
    } else {
      return refuse('Invalid request');
    }
  } else {
    return refuse('Invalid request');
  }

  if (result.error || !result.data?.url) {
    return NextResponse.json(
      { error: { message: result.error?.message ?? 'No sign-in URL', code: result.error?.code ?? null } },
      { status: 400, headers: NO_STORE },
    );
  }
  return NextResponse.json({ url: result.data.url }, { headers: NO_STORE });
}
