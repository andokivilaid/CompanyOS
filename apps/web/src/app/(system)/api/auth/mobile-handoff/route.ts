import { NextRequest, NextResponse } from 'next/server';

import { createMobileHandoffUrl } from '@/lib/auth/mobile-handoff-server';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

// ---------------------------------------------------------------------------
// GET /api/auth/mobile-handoff?state=<app state> — hand the web session this
// browser already has to the Kortix mobile app.
//
// The session cookie is HttpOnly, so the /auth page cannot read the tokens.
// The page navigates here instead and this answers a 303 to the hand-off URL
// (`mobile-handoff.ts`): the API seals the session behind a one-time,
// PKCE-bound handoff code, and the URL carries that code, never a session
// token (KRTX-6025). Only a top-level document navigation gets the redirect:
// a `fetch` or a frame (`Sec-Fetch-Dest` other than `document`) is refused.
// ---------------------------------------------------------------------------

const NO_STORE = {
  'Cache-Control': 'no-store, private',
  'Referrer-Policy': 'no-referrer',
} as const;

function authPage(request: NextRequest, error: string): NextResponse {
  const url = new URL('/auth', request.nextUrl.origin);
  url.searchParams.set('error', error);
  return NextResponse.redirect(url, { status: 303, headers: NO_STORE });
}

export async function GET(request: NextRequest) {
  const dest = request.headers.get('sec-fetch-dest');
  if (dest && dest !== 'document') {
    return new NextResponse(null, { status: 403, headers: NO_STORE });
  }
  const state = request.nextUrl.searchParams.get('state');
  if (!state) return authPage(request, 'invalid_mobile_callback');

  const supabase = await createClient();
  const { data } = await supabase.auth.getSession();
  const handoffUrl = data.session
    ? await createMobileHandoffUrl({
        origin: request.nextUrl.origin,
        state,
        accessToken: data.session.access_token,
        refreshToken: data.session.refresh_token,
        forwardedFor: request.headers.get('x-forwarded-for') || request.headers.get('x-real-ip'),
      })
    : null;
  if (!handoffUrl) return authPage(request, data.session ? 'mobile_handoff_unavailable' : 'no_session');

  return NextResponse.redirect(handoffUrl, { status: 303, headers: NO_STORE });
}
