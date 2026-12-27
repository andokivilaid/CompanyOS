import { forwardKortixRequest } from '@kortix/sdk/server';
import { parseSessionAttachmentRef } from '@kortix/shared';
import type { NextRequest } from 'next/server';
import { getEnv } from '@/lib/env-config';
import { KORTIX_SUPABASE_AUTH_COOKIE } from '@/lib/supabase/constants';
import { readUnverifiedSession } from '@/lib/supabase/session-cookie';

const PRIVATE = { 'Cache-Control': 'private, no-store', Vary: 'Cookie' };

type Params = { projectId: string; sessionId: string; attachmentId: string };

/** Media elements cannot attach a bearer. The web session already has a
 * cookie; use it here, and let the API verify the token and all access checks
 * on every range. Never refresh the token on a media request. */
export async function GET(request: NextRequest, { params }: { params: Promise<Params> }) {
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin') return new Response(null, { status: 403, headers: PRIVATE });
  const { projectId, sessionId, attachmentId } = await params;
  if (!parseSessionAttachmentRef(`kortix-attachment://${projectId}/${sessionId}/${attachmentId}`))
    return new Response(null, { status: 404, headers: PRIVATE });
  const session = readUnverifiedSession(request.cookies.getAll(), KORTIX_SUPABASE_AUTH_COOKIE);
  if (typeof session?.access_token !== 'string' || !session.access_token)
    return new Response(null, { status: 401, headers: PRIVATE });

  const base = getEnv().BACKEND_URL.replace(/\/$/, '');
  const headers = new Headers();
  const range = request.headers.get('range');
  if (range) headers.set('range', range);
  const upstream = await forwardKortixRequest({
    request: new Request(request.url, { headers, signal: request.signal }),
    upstreamUrl: `${base}/workspaces/${projectId}/sessions/${sessionId}/attachments/${attachmentId}?media=1`,
    token: session.access_token,
    preserveContentLength: true,
    fetch: (url, init) => fetch(url, { ...init, cache: 'no-store', redirect: 'error' }),
  });
  const responseHeaders = new Headers(PRIVATE);
  for (const name of ['accept-ranges', 'content-length', 'content-range', 'content-type', 'content-disposition', 'content-security-policy', 'x-content-type-options']) {
    const value = upstream.headers.get(name);
    if (value !== null) responseHeaders.set(name, value);
  }
  return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
}
