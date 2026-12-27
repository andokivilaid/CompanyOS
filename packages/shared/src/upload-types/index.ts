/**
 * The upload type policy (CASA ASVS 5.2.1): the one decision every route that
 * takes file bytes asks for before it stores or forwards them.
 *
 * `checkUploadType` reads the surface, the name, the declared MIME type and
 * the first 64 KiB of the bytes. In order:
 *
 * 1. Programs and installers are refused on every surface: by extension, by
 *    declared MIME type and by content (`detectProgram`: an ELF named
 *    photo.png, a JAR named notes.zip).
 * 2. A surface with its own formats (an avatar, a recording, an App archive)
 *    accepts only bytes that carry the signature of one of them.
 * 3. A surface that takes the catalogue finds the entry of the extension (or,
 *    without one, of the declared MIME type) and accepts only the content that
 *    entry lists: a signature, or UTF-8 text for text-like files. A raster
 *    image, audio or video file whose bytes are another accepted format of the
 *    same kind (a JPEG named .png) is accepted as the format its bytes are.
 * 4. An extension the catalogue does not list is accepted only as UTF-8 text
 *    (Dockerfile, a source file in any language) or with a strong signature.
 *
 * The accepted `mime` comes from the catalogue, never from the client.
 *
 * Scripts (.sh, .ps1, .bat, .py) and HTML are text and are accepted on the
 * catalogue surfaces: they are documents to read in an agent workspace, the
 * API never executes them, and a route that serves stored bytes back keeps
 * them from running on a Kortix origin.
 */
import { BLOCKED_EXTENSIONS, BLOCKED_MIME_TYPES, BY_EXTENSION, BY_MIME, type UploadType } from './catalogue';
import { UPLOAD_SURFACES, type UploadAllowlist, type UploadSurface } from './surfaces';
import { type Signature, type SignatureId, SIGNATURES, type UploadCategory, UPLOAD_SNIFF_BYTES, detectProgram, isSvg, isTextContent, sniff } from './signatures';

export { UPLOAD_SNIFF_BYTES, type UploadCategory } from './signatures';
export { BLOCKED_EXTENSIONS, BLOCKED_MIME_TYPES, UPLOAD_TYPES, type UploadType } from './catalogue';
export { UPLOAD_SURFACES, type UploadAllowlist, type UploadSurface } from './surfaces';

export type UploadRejectionCode = 'upload_type_blocked' | 'upload_content_mismatch' | 'upload_type_not_allowed';

/** The content an accepted file has: a signature, text, SVG, or nothing. */
export type UploadFormat = SignatureId | 'svg' | 'text' | 'empty';

export type UploadAccepted = { ok: true; mime: string; category: UploadCategory; format: UploadFormat };
/** `message` is for the person; `reason` is for logs and never holds the file name. */
export type UploadRejected = { ok: false; code: UploadRejectionCode; message: string; reason: string };
export type UploadTypeVerdict = UploadAccepted | UploadRejected;

export interface UploadCandidate {
  surface: UploadSurface;
  filename: string;
  /** The client's declared Content-Type: refuses a program type, and names the expected type of a file without an extension. */
  mime?: string | null;
  /** The file's first `UPLOAD_SNIFF_BYTES` bytes, or all of it when shorter. */
  head: Uint8Array;
}

/**
 * The extension a download would be saved with: lowercase, after the last
 * dot of the base name, ignoring the trailing dots and spaces Windows strips.
 * A dotfile (`.env`) has none.
 */
export function uploadExtension(filename: string): string {
  // A loop, not `/[.\s]+$/`: the uploader picks the name, and that pattern is quadratic on a run of spaces.
  let end = filename.length;
  while (end > 0 && /[.\s]/.test(filename[end - 1]!)) end -= 1;
  const base = filename.slice(0, end).split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

const normalizeMime = (mime: string | null | undefined): string => (mime ?? '').split(';')[0]!.trim().toLowerCase();

const label = (filename: string): string => {
  const base = filename.split(/[\\/]/).pop()?.trim() || 'this file';
  return base.length > 80 ? `${base.slice(0, 77)}...` : base;
};

const reject = (code: UploadRejectionCode, filename: string, why: string, reason: string): UploadRejected => ({
  ok: false,
  code,
  message: `Could not upload ${label(filename)}. ${why}`,
  reason,
});

const PROGRAM = 'Kortix does not accept programs or installers.';
const MISMATCH = 'Its contents do not match its file type.';
const NOT_TEXT = 'It is not UTF-8 text. Save it with UTF-8 encoding and upload it again.';

/**
 * Refusals that need no bytes: a blocked extension or declared MIME type.
 * Routes that receive the bytes later (a signed upload URL, a block upload)
 * call this first, then `checkUploadType` once the bytes arrive.
 */
export function checkUploadName(input: { filename: string; mime?: string | null }): UploadRejected | null {
  const ext = uploadExtension(input.filename);
  if (BLOCKED_EXTENSIONS.has(ext)) return reject('upload_type_blocked', input.filename, PROGRAM, `extension:.${ext}`);
  const mime = normalizeMime(input.mime);
  if (BLOCKED_MIME_TYPES.has(mime)) return reject('upload_type_blocked', input.filename, PROGRAM, `mime:${mime}`);
  return null;
}

const signature = (id: SignatureId): Signature => SIGNATURES[id];

const matches = (kind: SignatureId | 'text' | 'svg', head: Uint8Array): boolean =>
  kind === 'text' ? sniff(head) === null && isTextContent(head) : kind === 'svg' ? isSvg(head) : signature(kind).test(head);

function accepted(entry: UploadType, head: Uint8Array): UploadAccepted | null {
  for (const item of entry.accept) {
    const [kind, mime] = typeof item === 'string' ? [item, entry.mime] : item;
    if (matches(kind, head)) return { ok: true, mime, category: entry.category, format: kind };
  }
  return null;
}

/** A surface with its own formats: the bytes alone decide. */
function checkFormats(allowlist: UploadAllowlist, formats: readonly (SignatureId | 'svg')[], { filename, head }: UploadCandidate): UploadTypeVerdict {
  const format = formats.find((kind) => matches(kind, head));
  if (!format) return reject('upload_type_not_allowed', filename, `Upload ${allowlist.expects}.`, `got:${describe(head)}`);
  if (format === 'svg') return { ok: true, mime: 'image/svg+xml', category: 'image', format };
  return { ok: true, mime: signature(format).mime, category: signature(format).category, format };
}

const describe = (head: Uint8Array): string => sniff(head) ?? (head.byteLength === 0 ? 'empty' : isTextContent(head) ? 'text' : 'binary');

/** The upload type decision for one file on one surface. */
export function checkUploadType(input: UploadCandidate): UploadTypeVerdict {
  const named = checkUploadName(input);
  if (named) return named;
  const { filename, head } = input;
  const program = detectProgram(head);
  if (program) return reject('upload_type_blocked', filename, PROGRAM, `content:${program}`);
  const allowlist: UploadAllowlist = UPLOAD_SURFACES[input.surface];
  if (allowlist.formats !== 'catalogue') return checkFormats(allowlist, allowlist.formats, input);

  const ext = uploadExtension(filename);
  const entry = ext ? BY_EXTENSION.get(ext) : BY_MIME.get(normalizeMime(input.mime));
  // An empty file runs nothing and contradicts nothing.
  if (head.byteLength === 0) return { ok: true, mime: entry?.mime ?? 'text/plain', category: entry?.category ?? 'text', format: 'empty' };
  const sniffed = sniff(head);
  if (entry) {
    const match = accepted(entry, head);
    if (match) return match;
    // A raster image, audio or video file saved under another format's name
    // (a JPEG named .png) is kept as the format its bytes are.
    if (sniffed && signature(sniffed).category === entry.category && ['image', 'audio', 'video'].includes(entry.category)) {
      return { ok: true, mime: signature(sniffed).mime, category: entry.category, format: sniffed };
    }
    const wantsText = entry.accept.some((item) => (typeof item === 'string' ? item : item[0]) === 'text');
    const why = wantsText && sniffed === null ? NOT_TEXT : MISMATCH;
    return reject('upload_content_mismatch', filename, why, `expected:${ext || normalizeMime(input.mime)} got:${describe(head)}`);
  }
  if (sniffed) return { ok: true, mime: signature(sniffed).mime, category: signature(sniffed).category, format: sniffed };
  if (isTextContent(head)) return { ok: true, mime: 'text/plain', category: 'text', format: 'text' };
  return reject('upload_type_not_allowed', filename, `Kortix does not accept this file type. Upload ${allowlist.expects}.`, `unknown-binary${/^[a-z0-9]{1,12}$/.test(ext) ? `:.${ext}` : ''}`);
}

/** The first `UPLOAD_SNIFF_BYTES` of a stream, read without consuming more than needed. */
export async function readUploadHead(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < UPLOAD_SNIFF_BYTES) {
      const next = await reader.read();
      if (next.done) break;
      chunks.push(next.value);
      size += next.value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const head = new Uint8Array(Math.min(size, UPLOAD_SNIFF_BYTES));
  let at = 0;
  for (const chunk of chunks) {
    const take = Math.min(chunk.byteLength, head.length - at);
    head.set(chunk.subarray(0, take), at);
    at += take;
    if (at >= head.length) break;
  }
  return head;
}
