import { expect, test } from 'bun:test';
import { prettyJSON } from 'hono/pretty-json';
import { compressResponse } from '../middleware/compress';
import { protectResponseCache } from '../middleware/cache-control';
import { makeOpenApiApp, mountOpenApiDocs } from '../openapi';

const path = '/v1/openapi.json';
function fixture(version: string) {
  const app = makeOpenApiApp();
  app.use('*', protectResponseCache, compressResponse, prettyJSON());
  mountOpenApiDocs(app, version.repeat(2048));
  return app;
}

test('compressed spec readers share neither response state nor bytes across apps', async () => {
  const app = fixture('a');
  const raw = await app.request(path);
  const expected = await raw.text();
  const etag = raw.headers.get('etag')!;
  for (const encoding of ['gzip', 'deflate'] as const) {
    const headers = { 'accept-encoding': encoding };
    await Promise.all([true, false, false].map(async (privateRead) => {
      const res = await app.request(path, { headers: privateRead ? { ...headers, cookie: 'fixture=1' } : headers });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-encoding')).toBe(encoding);
      expect(res.headers.get('vary')).toContain('Accept-Encoding');
      expect(res.headers.get('etag')).toBe(etag);
      expect(res.headers.get('cache-control')).toBe(privateRead ? 'private, no-store' : raw.headers.get('cache-control'));
      expect(await new Response(res.body!.pipeThrough(new DecompressionStream(encoding))).text()).toBe(expected);
    }));
    const unchanged = await app.request(path, { headers: { ...headers, 'if-none-match': `W/${etag}` } });
    expect(unchanged.status).toBe(304);
    expect(unchanged.headers.has('content-encoding')).toBe(false);
    expect(await unchanged.text()).toBe('');
    const other = await fixture('b').request(path, { headers });
    const decoded = await new Response(other.body!.pipeThrough(new DecompressionStream(encoding))).text();
    expect(JSON.parse(decoded).info.version).toBe('b'.repeat(2048));
  }
  const pretty = await app.request(path + '?pretty', { headers: { 'accept-encoding': 'gzip' } });
  expect(await new Response(pretty.body!.pipeThrough(new DecompressionStream('gzip'))).text())
    .toBe(JSON.stringify(JSON.parse(expected), null, 2));
  const head = await app.request(path, { method: 'HEAD', headers: { 'accept-encoding': 'gzip' } });
  expect(head.headers.has('content-encoding')).toBe(false);
  expect(await head.text()).toBe('');
});
