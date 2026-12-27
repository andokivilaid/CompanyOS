import { forwardKortixRequest } from '@kortix/sdk/server';
import { UPLOAD_TYPES, uploadExtension } from '@kortix/shared/upload-types';
import type { NextRequest } from 'next/server';
import { getEnv } from '@/lib/env-config';
import { KORTIX_SUPABASE_AUTH_COOKIE } from '@/lib/supabase/constants';
import { readUnverifiedSession } from '@/lib/supabase/session-cookie';

const PRIVATE = {
  'Cache-Control': 'private, no-store',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
  Vary: 'Cookie',
};
const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const mediaTypes = new Map(UPLOAD_TYPES.flatMap(({ mime, extensions }) =>
  /^(audio|video)\//.test(mime) ? extensions.map((extension) => [extension, mime] as const) : [],
));

type Params = { projectId: string; sessionId: string };

/** Media elements cannot add a bearer. Forward the web cookie's access token to
 * the volume route, which checks session visibility and volume freshness for every range. */
export async function GET(request: NextRequest, { params }: { params: Promise<Params> }) {
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin') return new Response(null, { status: 403, headers: PRIVATE });
  const { projectId, sessionId } = await params;
  const path = request.nextUrl.searchParams.get('path') ?? '';
  const mime = mediaTypes.get(uploadExtension(path));
  if (!UUID.test(projectId) || !UUID.test(sessionId) || !mime || !path.startsWith('/workspace/') ||
    path.slice('/workspace/'.length).split('/').some((part) => !part || part === '.' || part === '..') || /[\\\u0000]/.test(path)) {
    return new Response(null, { status: 404, headers: PRIVATE });
  }
  const session = readUnverifiedSession(request.cookies.getAll(), KORTIX_SUPABASE_AUTH_COOKIE);
  if (typeof session?.access_token !== 'string' || !session.access_token)
    return new Response(null, { status: 401, headers: PRIVATE });

  const base = getEnv().BACKEND_URL.replace(/\/$/, '');
  const headers = new Headers();
  const range = request.headers.get('range');
  if (range) headers.set('range', range);
  const query = new URLSearchParams({ path });
  const upstream = await forwardKortixRequest({
    request: new Request(request.url, { headers, signal: request.signal }),
    upstreamUrl: `${base}/workspaces/${projectId}/sessions/${sessionId}/workspace-volume/files/content?${query}`,
    token: session.access_token,
    preserveContentLength: true,
    fetch: (url, init) => fetch(url, { ...init, cache: 'no-store', redirect: 'error' }),
  });
  const responseHeaders = new Headers(PRIVATE);
  for (const name of ['accept-ranges', 'content-length', 'content-range', 'etag', 'retry-after']) {
    const value = upstream.headers.get(name);
    if (value !== null) responseHeaders.set(name, value);
  }
  // The backend deliberately serves inert octet-stream. Only recognised media
  // extensions become inline here, never a caller- or storage-supplied MIME type.
  responseHeaders.set('content-type', upstream.ok ? mime : upstream.headers.get('content-type') ?? 'application/octet-stream');
  return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
}
