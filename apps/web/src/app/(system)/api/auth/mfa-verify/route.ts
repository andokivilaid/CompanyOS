import { getTranslations } from '@/i18n/get-translations';
import { NextRequest, NextResponse } from 'next/server';

import { markSessionCookiesHttpOnly, toPublicSession } from '@/lib/auth/server-session';
import { sameOriginRequest } from '@/lib/auth/submit-auth';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

// ---------------------------------------------------------------------------
// POST /api/auth/mfa-verify — verify a TOTP or SMS code and upgrade THIS
// browser's session to aal2. GoTrue answers a new session; it lands in the
// HttpOnly cookie on this response and the browser gets the public part.
//
//   { factorId, code }               challenge and verify in one step
//   { factorId, challengeId, code }  verify an existing challenge
// ---------------------------------------------------------------------------

const NO_STORE = { 'Cache-Control': 'no-store, private' } as const;

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

export async function POST(request: NextRequest) {
  const t = await getTranslations('auth.routeErrors');
  if (!sameOriginRequest(request)) {
    return NextResponse.json({ error: { message: t('crossSite') } }, { status: 403, headers: NO_STORE });
  }
  let body: { factorId?: unknown; challengeId?: unknown; code?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: { message: t('invalidRequest') } }, { status: 400, headers: NO_STORE });
  }
  const factorId = text(body.factorId);
  const code = text(body.code);
  const challengeId = text(body.challengeId);
  if (!factorId || !code) {
    return NextResponse.json({ error: { message: t('invalidRequest') } }, { status: 400, headers: NO_STORE });
  }

  const supabase = await createClient();
  const result = challengeId
    ? await supabase.auth.mfa.verify({ factorId, challengeId, code })
    : await supabase.auth.mfa.challengeAndVerify({ factorId, code });
  if (result.error) {
    return NextResponse.json(
      { error: { message: result.error.message, code: result.error.code ?? null } },
      { status: (result.error as { status?: number }).status === 422 ? 422 : 400, headers: NO_STORE },
    );
  }

  const { data } = await supabase.auth.getSession();
  if (!data.session) {
    return NextResponse.json({ error: { message: t('missingSession') } }, { status: 401, headers: NO_STORE });
  }
  await markSessionCookiesHttpOnly();
  return NextResponse.json({ session: toPublicSession(data.session) }, { headers: NO_STORE });
}
