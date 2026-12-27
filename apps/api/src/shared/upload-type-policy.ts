/**
 * The API's side of the upload type policy (`@kortix/shared/upload-types`, the
 * decision and the allowlists; `.agents/skills/compliance/references/upload-type-policy.md`,
 * the surfaces). Every route that takes file bytes calls `assertUploadType` or
 * `checkUploadType` with its surface before it stores or forwards them.
 *
 * A refusal answers 415 with a stable `code` (`upload_type_blocked`,
 * `upload_content_mismatch`, `upload_type_not_allowed`) and is logged with
 * the surface and the reason, never the file name.
 */
import {
  type UploadAccepted,
  type UploadCandidate,
  type UploadRejected,
  type UploadSurface,
  type UploadTypeVerdict,
  UPLOAD_SNIFF_BYTES,
  checkUploadName as decideName,
  checkUploadType as decideType,
} from '@kortix/shared/upload-types';
import { HTTPException } from 'hono/http-exception';
import { logger } from '../lib/logger';

export { UPLOAD_SNIFF_BYTES, readUploadHead } from '@kortix/shared/upload-types';
export type { UploadFormat, UploadRejected, UploadRejectionCode, UploadSurface, UploadTypeVerdict } from '@kortix/shared/upload-types';

function logged<T extends UploadTypeVerdict | null>(surface: UploadSurface, verdict: T): T {
  if (verdict && !verdict.ok) logger.info('[upload] refused by type', { surface, code: verdict.code, reason: verdict.reason });
  return verdict;
}

/** The decision for one file on one surface. */
export const checkUploadType = (input: UploadCandidate): UploadTypeVerdict => logged(input.surface, decideType(input));

/** The refusal the name or declared type alone earns, before any byte arrives. */
export const checkUploadName = (input: Omit<UploadCandidate, 'head'>): UploadRejected | null => logged(input.surface, decideName(input));

/** The 415 of a refused upload, as every upload route sends it. */
export function uploadTypeErrorResponse(refused: UploadRejected): Response {
  return Response.json({ error: refused.message, message: refused.message, code: refused.code }, { status: 415 });
}

/** The 415 of a refused upload, to throw. */
export const uploadTypeError = (refused: UploadRejected): HTTPException =>
  new HTTPException(415, { message: refused.message, res: uploadTypeErrorResponse(refused) });

/** Throws the 415 of a refused upload; returns the accepted type. */
export function assertUploadType(input: UploadCandidate): UploadAccepted {
  const verdict = checkUploadType(input);
  if (!verdict.ok) throw uploadTypeError(verdict);
  return verdict;
}

/** Throws the 415 when the name or declared type alone refuses the upload. */
export function assertUploadName(input: Omit<UploadCandidate, 'head'>): void {
  const refused = checkUploadName(input);
  if (refused) throw uploadTypeError(refused);
}

/** The first `UPLOAD_SNIFF_BYTES` of base64 content, decoding only that much. */
export function base64UploadHead(base64: string): Uint8Array {
  return new Uint8Array(Buffer.from(base64.slice(0, Math.ceil(UPLOAD_SNIFF_BYTES / 3) * 4), 'base64'));
}
