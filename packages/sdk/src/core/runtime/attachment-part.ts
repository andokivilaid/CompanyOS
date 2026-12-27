import { authenticatedFetch } from '../http/auth';
import { getActiveRuntimeUrl } from '../session/server-store/active';

/**
 * An attachment whose BYTES live behind the sandbox daemon's part endpoint.
 *
 * The transcript list no longer inlines file bytes: the daemon (and the API
 * proxy, for sandboxes on an older daemon) swaps every oversized `data:` url
 * in a file part for `/kortix/part/:sessionID/:messageID/:partID`, so a session
 * with hundreds of image reads lists in kilobytes instead of tens of megabytes.
 * Measured before the change (sampleco, 2026-08-24): 20 messages = 7-19 MB,
 * reads dying on the 30 s fetch deadline, a retry re-issuing the whole thing.
 *
 * The bytes are fetched here, per part, when a row is on screen — through the
 * same authenticated runtime fetch every other sandbox read uses, against the
 * same runtime base. The endpoint answers `immutable` with a strong ETag, so
 * the browser asks once per part, ever.
 */
export const ATTACHMENT_PART_REF_PREFIX = '/kortix/part/';

export function isAttachmentPartRef(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith(ATTACHMENT_PART_REF_PREFIX);
}

/** Where {@link fetchAttachmentPart} reads a part from, and how to cancel it. */
export interface FetchAttachmentPartOptions {
  /**
   * The runtime base of the session that owns the part, such as
   * `${backendUrl}/p/<external_id>/8000`. Default: the active runtime. Pass it
   * for a part of any other session, for example a sub-agent in a side panel.
   */
  baseUrl?: string;
  /** Cancels the read. */
  signal?: AbortSignal;
}

/**
 * The bytes of one attachment part, as a Blob carrying the part's mime type.
 *
 * Throws when the reference is not a part path or leaves the part endpoint,
 * when no runtime is bound yet and no `baseUrl` is given (the caller shows its
 * loading state and retries on the next render, the way every sandbox read
 * does), or when the daemon answers anything but 200.
 */
export async function fetchAttachmentPart(ref: string, options: FetchAttachmentPartOptions = {}): Promise<Blob> {
  if (!isAttachmentPartRef(ref)) {
    throw new Error(`not an attachment part reference: ${ref}`);
  }
  const raw = options.baseUrl ?? getActiveRuntimeUrl() ?? '';
  // Trailing slashes off, in one pass (a regex here backtracks on a long run of them).
  let end = raw.length;
  while (end > 0 && raw[end - 1] === '/') end--;
  const base = raw.slice(0, end);
  if (!base) throw new Error('runtime url not bound');
  // A `..` segment would leave the part endpoint once the URL is resolved.
  const url = new URL(`${base}${ref}`);
  if (!url.href.startsWith(`${base}${ATTACHMENT_PART_REF_PREFIX}`)) {
    throw new Error(`not an attachment part reference: ${ref}`);
  }
  const res = await authenticatedFetch(url.href, { signal: options.signal });
  if (!res.ok) throw new Error(`attachment part fetch failed: ${res.status}`);
  return res.blob();
}
