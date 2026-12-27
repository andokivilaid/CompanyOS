import { GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import type { SessionAttachmentScope } from '@kortix/shared';
import { config } from '../../config';
import { isMissing, s3StoreFor, storageBackend } from '../../object-store/bucket-storage';
import { parseRange } from '../../shared/byte-range';
import { sessionAttachmentKey, SESSION_ATTACHMENT_BUCKET } from './session-attachments';

/** Read only the requested bytes. Neither provider uses the Blob download adapter. */
export async function openSessionAttachmentMedia(
  scope: SessionAttachmentScope,
  range: string | undefined,
  signal: AbortSignal,
): Promise<Response | null> {
  const key = sessionAttachmentKey(scope);
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
  const store = storageBackend() === 's3' ? s3StoreFor(SESSION_ATTACHMENT_BUCKET) : null;
  const supabase = async (method: 'GET' | 'HEAD', rangeHeader?: string) => {
    const response = await fetch(`${config.SUPABASE_URL}/storage/v1/object/authenticated/${SESSION_ATTACHMENT_BUCKET}/${key}`, {
      method,
      headers: {
        apikey: config.SUPABASE_SERVICE_ROLE_KEY,
        authorization: `Bearer ${config.SUPABASE_SERVICE_ROLE_KEY}`,
        ...(rangeHeader ? { range: rangeHeader } : {}),
      },
      redirect: 'error',
      signal: bounded,
    });
    if (response.status === 404) {
      void response.body?.cancel().catch(() => undefined);
      return null;
    }
    if (response.status === 400 && method === 'HEAD') {
      // HEAD has no error envelope; repeat a one-byte read to distinguish
      // a missing object from an upstream failure without downloading it.
      const probe = await supabase('GET', 'bytes=0-0');
      if (!probe) return null;
      void probe.body?.cancel().catch(() => undefined);
      throw new Error('Attachment storage refused the metadata read');
    }
    if (response.status === 400) {
      const failure: unknown = await response.json();
      if (failure && typeof failure === 'object' && 'message' in failure && typeof failure.message === 'string'
        && isMissing({ message: failure.message, statusCode: 'statusCode' in failure ? String(failure.statusCode) : undefined })) return null;
      throw new Error('Attachment storage refused the read');
    }
    return response;
  };
  const options = { abortSignal: bounded };
  const objectKey = store ? { Bucket: store.bucket, Key: key } : null;
  try {
    let rangeHeader: string | undefined;
    if (range) {
      // Supabase's file adapter does not handle suffix or past-end ranges
      // consistently. Normalize against metadata before either backend reads.
      let size: number;
      if (store && objectKey) {
        const head = await store.client().send(new HeadObjectCommand(objectKey), options);
        size = head.ContentLength ?? NaN;
      } else {
        const head = await supabase('HEAD');
        if (!head) return null;
        const length = head.headers.get('content-length');
        size = head.ok && length !== null ? Number(length) : NaN;
      }
      if (!Number.isSafeInteger(size) || size < 0) throw new Error('Attachment storage did not provide its size');
      const normalized = parseRange(range, size);
      if (!normalized || normalized === 'invalid') {
        return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
      }
      rangeHeader = `bytes=${normalized.start}-${normalized.end}`;
    }
    if (!store || !objectKey) return supabase('GET', rangeHeader);
    const object = await store.client().send(new GetObjectCommand({ ...objectKey, Range: rangeHeader }), options);
    const headers = new Headers();
    if (object.ContentType) headers.set('content-type', object.ContentType);
    if (object.ContentLength !== undefined) headers.set('content-length', String(object.ContentLength));
    if (object.ContentRange) headers.set('content-range', object.ContentRange);
    if (object.ContentEncoding) headers.set('content-encoding', object.ContentEncoding);
    return new Response(object.Body?.transformToWebStream(), { status: object.$metadata.httpStatusCode, headers });
  } catch (error) {
    if (error instanceof Error && (error.name === 'NoSuchKey' || error.name === 'NotFound')) return null;
    throw error;
  }
}

export function sessionAttachmentMediaResponse(upstream: Response, rangeRequested = false): Response {
  const headers = new Headers({
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    'content-disposition': 'attachment',
    'accept-ranges': 'bytes',
  });
  const refuse = (status: number) => {
    void upstream.body?.cancel().catch(() => undefined);
    return new Response(null, { status, headers });
  };
  const contentRange = upstream.headers.get('content-range');
  if (upstream.status === 416) {
    if (contentRange) headers.set('content-range', contentRange);
    return refuse(416);
  }
  if (!upstream.body || (upstream.status !== 200 && upstream.status !== 206)
    || (rangeRequested && upstream.status !== 206) || (upstream.status === 206 && !contentRange)) return refuse(503);
  const type = upstream.headers.get('content-type');
  if (!type || !/^(?:video|audio)\/[\w.+-]+(?:;|$)/i.test(type) || upstream.headers.has('content-encoding')) return refuse(415);
  headers.set('content-type', type);
  const length = upstream.headers.get('content-length');
  if (length !== null) headers.set('content-length', length);
  if (contentRange) headers.set('content-range', contentRange);
  return new Response(upstream.body, { status: upstream.status, headers });
}
