import { expect, test } from 'bun:test';
import { openSessionAttachmentMedia, sessionAttachmentMediaResponse } from './session-attachment-media';

const ranged = () => new Response('2345', {
  status: 206,
  headers: {
    'content-type': 'video/mp4', 'content-length': '4', 'content-range': 'bytes 2-5/10',
    'set-cookie': 'storage=private', 'cache-control': 'public, max-age=86400',
  },
});

test('partial video is streamed with exact MIME, range and private response headers', async () => {
  const upstream = ranged();
  const response = sessionAttachmentMediaResponse(upstream);
  expect(response.status).toBe(206);
  expect(response.body).toBe(upstream.body);
  expect(response.headers.get('content-type')).toBe('video/mp4');
  expect(response.headers.get('content-range')).toBe('bytes 2-5/10');
  expect(response.headers.get('content-length')).toBe('4');
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  expect(response.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
  expect(response.headers.has('set-cookie')).toBe(false);
  expect(await response.text()).toBe('2345');
});

test('out-of-bounds sends a bare 416 with only the representation size', () => {
  const response = sessionAttachmentMediaResponse(new Response('storage error', {
    status: 416, headers: { 'content-range': 'bytes */10', 'content-length': '13' },
  }));
  expect(response.status).toBe(416);
  expect(response.headers.get('content-range')).toBe('bytes */10');
  expect(response.headers.get('content-length')).toBeNull();
  expect(response.body).toBeNull();
});

test('the playback surface never serves HTML or an encoded representation', () => {
  for (const headers of [new Headers({ 'content-type': 'text/html' }), new Headers({ 'content-type': 'video/mp4', 'content-encoding': 'gzip' })]) {
    expect(sessionAttachmentMediaResponse(new Response('not playable', { headers })).status).toBe(415);
  }
});

const scope = {
  projectId: '11111111-1111-4111-8111-111111111111',
  sessionId: '22222222-2222-4222-8222-222222222222',
  attachmentId: '33333333-3333-4333-8333-333333333333',
};

test('provider request normalizes suffixes and never reads an unsatisfiable range', async () => {
  const original = globalThis.fetch;
  const requests: { method: string; range: string | null }[] = [];
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    expect(new URL(request.url).pathname).toBe(`/storage/v1/object/authenticated/session-attachments/${scope.projectId}/${scope.sessionId}/${scope.attachmentId}`);
    requests.push({ method: request.method, range: request.headers.get('range') });
    if (request.method === 'HEAD') return new Response(null, { headers: { 'content-length': '10' } });
    return new Response('89', { status: 206, headers: { 'content-range': 'bytes 8-9/10', 'content-type': 'audio/mpeg' } });
  }, { preconnect: original.preconnect });
  try {
    const abort = new AbortController();
    const partial = await openSessionAttachmentMedia(scope, 'bytes=-2', abort.signal);
    expect(await partial?.text()).toBe('89');
    const outside = await openSessionAttachmentMedia(scope, 'bytes=10-', abort.signal);
    expect(outside?.status).toBe(416);
    expect(outside?.headers.get('content-range')).toBe('bytes */10');
    expect(requests).toEqual([
      { method: 'HEAD', range: null }, { method: 'GET', range: 'bytes=8-9' }, { method: 'HEAD', range: null },
    ]);
  } finally {
    globalThis.fetch = original;
  }
});

test('a missing object is still missing when a range starts with HEAD', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.method === 'HEAD') return new Response(null, { status: 400 });
    expect(request.headers.get('range')).toBe('bytes=0-0');
    return Response.json({ statusCode: '404', message: 'Object not found' }, { status: 400 });
  }, { preconnect: original.preconnect });
  try {
    expect(await openSessionAttachmentMedia(scope, 'bytes=100-199', new AbortController().signal)).toBeNull();
  } finally {
    globalThis.fetch = original;
  }
});
