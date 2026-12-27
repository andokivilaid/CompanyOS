/**
 * The upload type policy at the sandbox proxy's two edges (`/v1/p/{sandbox}/{port}/*`
 * and the preview origin). A person, the web app, the mobile app or the CLI
 * (`kortix sessions cp`) puts a file into a session's workspace through the
 * daemon's file routes on a session-data port:
 *
 * - `POST /file/upload`: multipart; each file part is checked with the name
 *   the daemon stores it under (`filename` field, the part's name, or the
 *   field name as a path).
 * - `POST /file/append`: one chunk of a large file. The chunk that starts the
 *   file (`first=true`, `offset=0`, or no offset) gets the content check; a
 *   later chunk gets the name check.
 * - `POST /file/rename`: the name check on the target, so a checked text file
 *   cannot be renamed to `.exe`.
 *
 * The serving half: `GET /file/raw` answers with `X-Content-Type-Options:
 * nosniff`, and an HTML, SVG or XML file with a `sandbox` CSP, so a file read
 * through the API origin never runs as a page there (`hardenDaemonFileRead`).
 *
 * The check runs here and not in `forwardToSandbox`: the API's own internal
 * writes (the prompt file) go through that function with temporary names.
 * A refusal is the policy's 415 with the proxy's CORS headers.
 *
 * A LEAF of the proxy: it imports only the policy and two path helpers.
 */
import {
  checkUploadName,
  checkUploadType,
  UPLOAD_SNIFF_BYTES,
  type UploadTypeVerdict,
} from '../shared/upload-type-policy';
import { canonicalProxyPath } from './proxy-path';
import { jsonProxyError } from './proxy-error';
import { carriesSessionData } from './session-data-ports';

/**
 * A client that replaces a file atomically uploads it under a temporary name and
 * renames it: the SDK's `.{name}.kortix-write-{token}`, the CLI's
 * `.{name}.kortix-cp-{uuid}` (`kortix sessions cp`). Both are checked as `{name}`.
 */
const WRITE_TEMP_NAME = /^\.(.+)\.kortix-(?:write|cp)-[0-9a-z-]+$/i;

function intendedName(filename: string): string {
  const base = filename.split('/').pop() ?? filename;
  return WRITE_TEMP_NAME.exec(base)?.[1] ?? filename;
}

/**
 * The text fields that say where and how the daemon stores a file. It reads a
 * repeated field as absent (`parseBody({ all: true })` makes it a list), so a
 * request that repeats one is refused: the two sides would check and store
 * under different names.
 */
const SINGLE_FIELDS = ['path', 'filename', 'offset', 'first'] as const;

const refused = (verdict: UploadTypeVerdict | null, origin: string): Response | null =>
  verdict && !verdict.ok ? jsonProxyError({ error: verdict.message, message: verdict.message, code: verdict.code }, 415, origin) : null;

async function checkPart(file: File, filename: string): Promise<UploadTypeVerdict> {
  const head = new Uint8Array(await file.slice(0, UPLOAD_SNIFF_BYTES).arrayBuffer());
  return checkUploadType({ surface: 'workspace_file', filename: intendedName(filename), mime: file.type, head });
}

/**
 * The 415 for a daemon file write the upload type policy refuses, or null to
 * forward the request. `path` is the path after `/{sandbox}/{port}`.
 */
export async function refuseDaemonUpload(input: {
  port: number;
  method: string;
  path: string;
  headers: Headers;
  body: ArrayBuffer | undefined;
  origin: string;
}): Promise<Response | null> {
  const { port, method, headers, body, origin } = input;
  if (!carriesSessionData(port) || method.toUpperCase() !== 'POST' || !body) return null;
  // An ambiguous path is refused by the forwarder itself.
  const canonical = canonicalProxyPath(input.path, true);
  if (!canonical) return null;
  const route = canonical.split(/[?#]/)[0]!.replace(/\/+$/, '');

  if (route === '/file/rename') {
    let to: unknown;
    try {
      to = (JSON.parse(new TextDecoder().decode(body)) as { to?: unknown } | null)?.to;
    } catch {
      return null; // The daemon answers 400 to a body that is not JSON.
    }
    return typeof to === 'string' ? refused(checkUploadName({ surface: 'workspace_file', filename: intendedName(to) }), origin) : null;
  }
  if (route !== '/file/upload' && route !== '/file/append') return null;

  const contentType = headers.get('content-type') ?? '';
  if (!/multipart\/form-data|application\/x-www-form-urlencoded/i.test(contentType)) return null;
  let form: FormData;
  try {
    form = await new Response(body, { headers: { 'content-type': contentType } }).formData();
  } catch {
    // Fail closed: a body this edge cannot read is not forwarded unchecked.
    return jsonProxyError({ error: 'Invalid multipart form data', code: 'invalid_multipart' }, 400, origin);
  }
  const repeated = SINGLE_FIELDS.find((name) => form.getAll(name).length > 1);
  if (repeated) return jsonProxyError({ error: `Send the form field "${repeated}" once`, code: 'invalid_multipart' }, 400, origin);
  const field = (name: string): string | undefined => {
    const value = form.get(name);
    return typeof value === 'string' ? value : undefined;
  };

  if (route === '/file/append') {
    const filename = field('filename');
    const part: unknown = form.getAll('file')[0];
    if (!filename || !(part instanceof File)) return null; // The daemon answers 400.
    const offset = field('offset');
    const startsFile = field('first') === 'true' || offset === undefined || Number(offset) === 0;
    return refused(startsFile ? await checkPart(part, filename) : checkUploadName({ surface: 'workspace_file', filename: intendedName(filename), mime: part.type }), origin);
  }

  const targetDir = field('path');
  const filenameHint = field('filename');
  for (const [key, entry] of form.entries()) {
    const value: unknown = entry;
    if (key === 'path' || key === 'filename' || !(value instanceof File)) continue;
    // The name the daemon stores the part under (routes/workspace/files.ts).
    const filename = targetDir || key === 'file' || key === 'file[]' ? value.name || filenameHint || '' : key;
    const verdict = refused(await checkPart(value, filename), origin);
    if (verdict) return verdict;
  }
  return null;
}

/** Types a browser runs as a document: HTML, XHTML, SVG, XML. */
const ACTIVE_CONTENT = /^\s*(?:text\/html|application\/xhtml\+xml|image\/svg\+xml|text\/xml|application\/xml)\b/i;

/**
 * A workspace file read (`GET /file/raw` on a session-data port) with
 * `nosniff`, and with a `sandbox` CSP when the file is a document type, so
 * the bytes never run as a page on the API origin. Any other response is
 * returned as it is.
 */
export function hardenDaemonFileRead(input: { port: number; method: string; path: string; response: Response }): Response {
  const { port, response } = input;
  const verb = input.method.toUpperCase();
  if (!carriesSessionData(port) || (verb !== 'GET' && verb !== 'HEAD')) return response;
  const canonical = canonicalProxyPath(input.path, true);
  if (!canonical || canonical.split(/[?#]/)[0]!.replace(/\/+$/, '') !== '/file/raw') return response;
  const headers = new Headers(response.headers);
  headers.set('X-Content-Type-Options', 'nosniff');
  if (ACTIVE_CONTENT.test(headers.get('content-type') ?? '')) headers.append('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; sandbox");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
