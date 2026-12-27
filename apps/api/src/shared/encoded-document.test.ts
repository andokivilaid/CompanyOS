import { afterEach, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { compressResponse } from '../middleware/compress';
import { documentsOf, encodedDocument, encodedDocumentSize, sendDocument } from './encoded-document';
import { ByteLru } from './byte-lru';

const gunzip = (res: Response) => new Response(res.body!.pipeThrough(new DecompressionStream('gzip'))).text();

test('the byte budget reserves UTF-16 and both encodings before either is requested', async () => {
  // Incompressible multibyte content exposes both the UTF-8/UTF-16 difference
  // and the second retained encoding.
  const text = Array.from({ length: 30000 }, () => String.fromCharCode(0x4e00 + Math.floor(Math.random() * 20000))).join('');
  const document = encodedDocument({ text });
  const reserved = encodedDocumentSize(document);
  const cache = new ByteLru<typeof document>(reserved);
  cache.set('first', document, reserved);
  const app = new Hono();
  app.get('/', (c) => sendDocument(c, document));
  const encodings: CompressionFormat[] = ['gzip', 'deflate'];
  for (const encoding of encodings) {
    const response = await app.request('/', { headers: { 'accept-encoding': encoding } });
    const decoded = await new Response(response.body!.pipeThrough(new DecompressionStream(encoding))).text();
    expect(decoded).toBe(document.body);
  }
  const blobs = await Promise.all(document.encoded.values());
  expect(blobs).toHaveLength(2);
  const retained = document.body.length * 2 + blobs.reduce((sum, blob) => sum + blob.size, 0);
  expect(cache.bytes).toBeGreaterThanOrEqual(retained);
  expect(cache.bytes).toBeLessThanOrEqual(cache.budget);
  cache.set('second', encodedDocument({ text }), reserved);
  expect(cache.get('first')).toBeUndefined();
  expect(cache.get('second')).toBeDefined();
  const tooSmall = new ByteLru<typeof document>(reserved - 1);
  tooSmall.set('large', document, reserved);
  expect(tooSmall.get('large')).toBeUndefined();
});

const RealCompressionStream = globalThis.CompressionStream;
afterEach(() => { globalThis.CompressionStream = RealCompressionStream; });

test('a document is serialized and compressed once, and goes away with its source', async () => {
  let catalog = { models: 'a'.repeat(4096) };
  let serialized = 0;
  const document = documentsOf((source: typeof catalog) => (serialized++, source));
  const app = new Hono();
  app.use('*', compressResponse);
  app.get('/catalog', (c) => {
    c.header('Cache-Control', `private, max-age=${c.req.query('age')}`);
    return sendDocument(c, document(catalog));
  });
  let compressed = 0;
  globalThis.CompressionStream = class extends RealCompressionStream {
    constructor(format: CompressionFormat) {
      super(format);
      compressed++;
    }
  };
  const get = (age: number, headers: Record<string, string> = { 'accept-encoding': 'gzip' }) =>
    app.request(`/catalog?age=${age}`, { headers });

  const first = await Promise.all([get(1), get(2), get(3)]);
  for (const [i, res] of first.entries()) {
    // Bytes are shared; headers are the request's own.
    expect(res.headers.get('cache-control')).toBe(`private, max-age=${i + 1}`);
    expect(res.headers.get('content-encoding')).toBe('gzip');
    expect(res.headers.get('vary')).toContain('Accept-Encoding');
    expect(await gunzip(res)).toBe(JSON.stringify(catalog));
  }
  expect([serialized, compressed]).toEqual([1, 1]);

  const plain = await get(1, {});
  expect(plain.headers.has('content-encoding')).toBe(false);
  expect(await plain.json()).toEqual(catalog);

  catalog = { models: 'b'.repeat(4096) };
  expect(await gunzip(await get(1))).toBe(JSON.stringify(catalog));
  expect([serialized, compressed]).toEqual([2, 2]);
});

test('a document under the compression floor keeps the normal path', async () => {
  const document = documentsOf((source: { ok: boolean }) => source)({ ok: true });
  const app = new Hono();
  app.get('/', (c) => sendDocument(c, document));
  const res = await app.request('/', { headers: { 'accept-encoding': 'gzip' } });
  expect(res.headers.has('content-encoding')).toBe(false);
  expect(await res.text()).toBe('{"ok":true}');
});
