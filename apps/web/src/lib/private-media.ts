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
const mediaTypes = new Map(UPLOAD_TYPES.flatMap(({ mime, extensions }) =>
  /^(audio|video)\//.test(mime) ? extensions.map((extension) => [extension, mime] as const) : [],
));

/** A row id, safe as one segment of an API path. */
export const isUuid = (id: string) => /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id);

/** The MIME type of a video or audio path, by its extension; undefined for any other file. */
export const mediaMime = (path: string) => mediaTypes.get(uploadExtension(path));

/** An empty private answer. */
export const refuseMedia = (status: number) => new Response(null, { status, headers: PRIVATE });

/** Media elements cannot add a bearer. Forward the web cookie's access token and the Range to `apiPath`, which
 * checks access on every range. Never another header, and never a redirect. */
export async function forwardPrivateMedia(request: NextRequest, mime: string, apiPath: string): Promise<Response> {
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin') return refuseMedia(403);
  const session = readUnverifiedSession(request.cookies.getAll(), KORTIX_SUPABASE_AUTH_COOKIE);
  if (typeof session?.access_token !== 'string' || !session.access_token) return refuseMedia(401);

  const headers = new Headers();
  const range = request.headers.get('range');
  if (range) headers.set('range', range);
  const upstream = await forwardKortixRequest({
    request: new Request(request.url, { headers, signal: request.signal }),
    upstreamUrl: `${getEnv().BACKEND_URL.replace(/\/$/, '')}${apiPath}`,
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
