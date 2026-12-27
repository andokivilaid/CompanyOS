import type { Context, TypedResponse } from 'hono';
import { COMPRESSION_MIN_BYTES, negotiateEncoding } from './response-encoding';

/**
 * A large JSON body that is the same bytes for every caller, serialized and
 * compressed once. `middleware/compress.ts` compresses a body on every
 * request, which for a multi-megabyte document is most of the request (4 MB:
 * ~40 ms) for the same bytes each time.
 *
 * Only for a body with no caller data in it. It holds bytes, never a
 * response: status, cookies, cache policy, ETag and CORS stay per request.
 */
export interface EncodedDocument<T = unknown> {
  /** Phantom: the value `body` is the JSON of. */
  readonly value?: T;
  readonly body: string;
  readonly encoded: Map<'gzip' | 'deflate', Promise<Blob>>;
}

export const encodedDocument = <T>(value: T): EncodedDocument<T> => ({ body: JSON.stringify(value), encoded: new Map() });

/** Reserve the UTF-16 string and BOTH lazy compressed copies before caching.
 * zlib's compressBound, with 32 bytes for the larger gzip wrapper. Reserving
 * up front also covers encodings being filled concurrently, without recharging
 * an entry that may already have been replaced or evicted.
 */
export function encodedDocumentSize(document: EncodedDocument): number {
  const bytes = Buffer.byteLength(document.body, 'utf8');
  const compressedBound = bytes + Math.ceil(bytes / 4096) + Math.ceil(bytes / 16384) + Math.ceil(bytes / 33554432) + 32;
  return document.body.length * 2 + compressedBound * 2;
}

/**
 * Documents of objects that are replaced, never edited, when their content
 * changes: one per object, built on first use. A replaced object takes its
 * document with it.
 */
export function documentsOf<S extends object, T>(content: (source: S) => T): (source: S) => EncodedDocument<T> {
  const documents = new WeakMap<S, EncodedDocument<T>>();
  return (source) => {
    let document = documents.get(source);
    if (!document) documents.set(source, (document = encodedDocument(content(source))));
    return document;
  };
}

/** Answer 200 with the document, compressed as the client asked. */
export async function sendDocument<T>(c: Context, document: EncodedDocument<T>): Promise<Response & TypedResponse<T, 200, 'json'>> {
  return (await documentResponse(c, document)) as Response & TypedResponse<T, 200, 'json'>;
}

async function documentResponse(c: Context, { body, encoded }: EncodedDocument): Promise<Response> {
  const encoding = negotiateEncoding(c.req.header('accept-encoding'));
  // HEAD, a small body and the dev pretty-printer keep the normal path.
  if (!encoding || c.req.method !== 'GET' || body.length < COMPRESSION_MIN_BYTES || c.req.query('pretty') !== undefined) {
    return c.body(body, 200, { 'Content-Type': 'application/json' });
  }
  const headers = { 'Content-Type': 'application/json', 'Content-Encoding': encoding };
  const pending = encoded.get(encoding);
  if (!pending) {
    // Stream to the first reader at once; its first byte must not wait until
    // the whole document is compressed.
    const [first, copy] = new Blob([body]).stream().pipeThrough(new CompressionStream(encoding)).tee();
    const fill = new Response(copy).blob();
    encoded.set(encoding, fill);
    void fill.catch(() => encoded.delete(encoding));
    return c.body(first, 200, headers);
  }
  // Bun gives a direct Blob stream a Content-Length; the TransformStream keeps
  // the chunked framing of the compression middleware.
  return c.body((await pending).stream().pipeThrough(new TransformStream()), 200, headers);
}
