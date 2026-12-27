/**
 * One import, start to finish, in the browser: read the source (a file, or a Google link through
 * its public download or the project's Google Drive connection), convert it to the artifact the
 * right editor opens, and return the publish input. The caller publishes it with the artifacts
 * create mutation, so storage, sharing, history and limits stay those of every artifact.
 *
 * | Source                                  | Artifact                                  |
 * |-----------------------------------------|-------------------------------------------|
 * | Google Slides, .pptx                    | a slides deck: `index.html` + `assets/`   |
 * | Google Docs, .docx, .md, .txt, .html,   | a doc: `index.md` + `media/`              |
 * | .odt, .rtf                              |                                           |
 * | Google Sheets, .xlsx, .csv, .tsv        | a sheet: the workbook file as it is       |
 * | .ppt                                    | the file as it is; Make editable converts |
 * | .doc, .xls, .ods, .odp                  | refused: save it as .docx/.xlsx/.pptx     |
 */
import type { PublishArtifactInput } from '@kortix/sdk';

import { assetPath, sha8, slugName } from '../deck/deck-assets';
import { cleanTitle, type DocImport } from './doc-import-shared';
import {
  KIND_OF_FORMAT,
  dispositionName,
  formatOfFile,
  googleConnectorFormat,
  googleExportUrl,
  isLegacy,
  kindOfGoogleLink,
  parseGoogleLink,
  sniffFormat,
  type GoogleLink,
  type ImportFormat,
  type ImportKind,
  type LegacyFormat,
} from './import-source';

/** The most an import reads: the API stores at most 16 MB per file and 32 MB per publish. */
export const MAX_IMPORT_BYTES = 100 * 1024 * 1024;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_PUBLISH_BYTES = 30 * 1024 * 1024;

export type ImportErrorCode =
  /** The Google file is not shared with "Anyone with the link", and no Google connection reads it. */
  | 'private'
  /** Not a format an import reads. */
  | 'unsupported'
  /** The file is damaged or not what its name says. */
  | 'invalid'
  | 'too_large'
  | 'empty'
  /** An old binary format the browser cannot read: `detail` names the format to save it as. */
  | 'legacy'
  /** The browser is offline. */
  | 'network';

export class ImportError extends Error {
  constructor(
    readonly code: ImportErrorCode,
    /** With `legacy`: the extension to save the file as (`.docx`). */
    readonly detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
  }
}

export type ImportSource = { type: 'file'; file: File } | { type: 'google'; url: string };

export type ImportStep = 'download' | 'convert' | 'save';

/** What an import publishes, plus what the dialog says about it. */
export interface PreparedImport {
  kind: ImportKind;
  title: string;
  input: PublishArtifactInput;
  /** A legacy file stored as it is: Kortix converts it once it opens. */
  needsConversion: boolean;
  /** Slides in a deck, for the success line. */
  slides?: number;
  skipped: Record<string, number>;
}

/** Reads a private Google file through the project's Google Drive connection; null when there is none. */
export type GoogleConnectorRead = (
  link: GoogleLink,
  format: string | null,
) => Promise<{ bytes: Uint8Array; name: string | null } | null>;

export interface Downloaded {
  bytes: Uint8Array;
  name: string;
  format: ImportFormat | LegacyFormat;
}

// ── Read ────────────────────────────────────────────────────────────────────

export function isGoogleLink(text: string): boolean {
  return parseGoogleLink(text) !== null;
}

async function readFile(file: File): Promise<Downloaded> {
  const format = formatOfFile(file.name, file.type);
  if (!format) throw new ImportError('unsupported');
  if (file.size === 0) throw new ImportError('empty');
  if (file.size > MAX_IMPORT_BYTES) throw new ImportError('too_large');
  return { bytes: new Uint8Array(await file.arrayBuffer()), name: file.name, format };
}

/**
 * A Google file's bytes. A file shared with "Anyone with the link" downloads straight from Google
 * in the browser (Google allows it cross-origin); Kortix's servers never fetch the link. A private
 * one reads through the project's Google Drive connection when there is one.
 */
export async function downloadGoogle(
  url: string,
  options: { connector?: GoogleConnectorRead; signal?: AbortSignal } = {},
): Promise<Downloaded> {
  const { connector, signal } = options;
  const link = parseGoogleLink(url);
  if (!link) throw new ImportError('unsupported');
  let bytes: Uint8Array | null = null;
  let name: string | null = null;
  try {
    const res = await fetch(googleExportUrl(link), {
      credentials: 'omit',
      redirect: 'follow',
      signal,
    });
    const type = res.headers.get('content-type') ?? '';
    // A private file answers with Google's sign-in page (HTML), a 401/403/404, or no CORS at all.
    if (res.ok && !type.startsWith('text/html')) {
      const length = Number(res.headers.get('content-length') ?? NaN);
      if (Number.isFinite(length) && length > MAX_IMPORT_BYTES) throw new ImportError('too_large');
      bytes = new Uint8Array(await res.arrayBuffer());
      name = dispositionName(res.headers.get('content-disposition'));
    }
  } catch (error) {
    if (error instanceof ImportError) throw error;
    if ((error as Error)?.name === 'AbortError') throw error;
    if (typeof navigator !== 'undefined' && navigator.onLine === false)
      throw new ImportError('network');
    // A CORS refusal is how a sign-in redirect looks from a page: treat it as private.
  }
  if (!bytes && connector) {
    const viaConnection = await connector(link, googleConnectorFormat(link)).catch(() => null);
    if (viaConnection) ({ bytes, name } = viaConnection);
  }
  if (!bytes) throw new ImportError('private');
  if (bytes.byteLength === 0) throw new ImportError('empty');
  if (bytes.byteLength > MAX_IMPORT_BYTES) throw new ImportError('too_large');
  const expected = kindOfGoogleLink(link);
  const sniffed = sniffFormat(bytes);
  const fromName = name ? formatOfFile(name) : null;
  const format =
    sniffed ??
    fromName ??
    (expected === 'slides'
      ? 'pptx'
      : expected === 'sheet'
        ? 'xlsx'
        : expected === 'doc'
          ? 'docx'
          : null);
  if (!format) throw new ImportError('unsupported');
  const fallbackName = `${link.app === 'presentation' ? 'Slides' : link.app === 'spreadsheets' ? 'Sheet' : 'Document'}.${format}`;
  return { bytes, name: name ?? fallbackName, format };
}

// ── Convert ─────────────────────────────────────────────────────────────────

/** The format to save an old file as before it imports. */
const SAVE_AS: Record<Exclude<LegacyFormat, 'ppt'>, string> = {
  doc: '.docx',
  xls: '.xlsx',
  ods: '.xlsx',
  odp: '.pptx',
};

export async function prepareImport(
  source: ImportSource,
  options: {
    connector?: GoogleConnectorRead;
    onStep?: (step: ImportStep) => void;
    signal?: AbortSignal;
  } = {},
): Promise<PreparedImport> {
  options.onStep?.('download');
  const read =
    source.type === 'file'
      ? await readFile(source.file)
      : await downloadGoogle(source.url, options);
  options.onStep?.('convert');
  const prepared = await convert(read);
  assertFits(prepared.input);
  return prepared;
}

async function convert({ bytes, name, format }: Downloaded): Promise<PreparedImport> {
  const title = cleanTitle(name) || 'Imported';
  if (isLegacy(format) && format !== 'ppt') throw new ImportError('legacy', SAVE_AS[format]);
  if (format === 'ppt') {
    return {
      kind: KIND_OF_FORMAT[format],
      title,
      needsConversion: true,
      skipped: {},
      input: { title, files: { [fileName(title, format)]: { content_base64: toBase64(bytes) } } },
    };
  }
  switch (format) {
    case 'pptx':
      return convertDeck(bytes, title);
    case 'xlsx':
    case 'csv':
    case 'tsv':
      return {
        kind: 'sheet',
        title,
        needsConversion: false,
        skipped: {},
        input: { title, files: { [fileName(title, format)]: { content_base64: toBase64(bytes) } } },
      };
    default:
      return convertDoc(bytes, format, title);
  }
}

async function convertDeck(bytes: Uint8Array, title: string): Promise<PreparedImport> {
  const { pptxToDeck, NotAPresentationError } = await import('./pptx-to-deck');
  let deck;
  try {
    deck = await pptxToDeck(bytes, { title });
  } catch (error) {
    if (error instanceof NotAPresentationError) throw new ImportError('invalid');
    throw error;
  }
  if (!deck.slideCount) throw new ImportError('empty');
  // A Google Slides export has no title of its own: its file name is the deck's name.
  const name = deck.title === 'Imported deck' ? title : deck.title;
  const { html, assets } = await shrinkAssets(deck.html, deck.assets);
  const files: PublishArtifactInput['files'] = {
    'index.html': {
      content:
        name === deck.title
          ? html
          : html.replace(/<title>[^<]*<\/title>/, () => `<title>${escapeHtml(name)}</title>`),
    },
  };
  for (const [path, data] of Object.entries(assets))
    files[path] = { content_base64: toBase64(data) };
  return {
    kind: 'slides',
    title: name,
    needsConversion: false,
    slides: deck.slideCount,
    skipped: deck.skipped,
    input: { title: name, kind: 'slides', entry: 'index.html', files },
  };
}

async function convertDoc(
  bytes: Uint8Array,
  format: ImportFormat,
  title: string,
): Promise<PreparedImport> {
  const { htmlToMarkdown } = await import('@kortix/ui/markdown/doc-editor/markdown');
  const options = { title, htmlToMarkdown };
  const text = () => new TextDecoder('utf-8').decode(bytes);
  let doc: DocImport;
  try {
    switch (format) {
      case 'docx': {
        const { docxToDoc } = await import('./docx-to-doc');
        doc = await docxToDoc(bytes, options);
        break;
      }
      case 'odt': {
        const { odtToDoc } = await import('./doc-formats');
        doc = await odtToDoc(bytes, options);
        break;
      }
      case 'rtf': {
        const { rtfToDoc } = await import('./doc-formats');
        doc = rtfToDoc(new TextDecoder('latin1').decode(bytes), options);
        break;
      }
      case 'html': {
        const { htmlToDoc } = await import('./doc-formats');
        doc = htmlToDoc(text(), options);
        break;
      }
      case 'md': {
        const { markdownToDoc } = await import('./doc-formats');
        doc = markdownToDoc(text(), { title });
        break;
      }
      default: {
        const { textToDoc } = await import('./doc-formats');
        doc = textToDoc(text(), options);
      }
    }
  } catch (error) {
    if (error instanceof ImportError) throw error;
    throw new ImportError('invalid');
  }
  const files: PublishArtifactInput['files'] = { 'index.md': { content: doc.markdown } };
  for (const [path, data] of Object.entries(doc.media))
    files[path] = { content_base64: toBase64(data) };
  return {
    kind: 'doc',
    title: doc.title,
    needsConversion: false,
    skipped: doc.skipped,
    input: { title: doc.title, files },
  };
}

// ── Pictures ────────────────────────────────────────────────────────────────

/** Pictures above this size or width are re-encoded smaller: a deck opens fast and fits a publish. */
const SHRINK_BYTES = 1_200_000;
const MAX_SIDE = 2560;

/**
 * Large deck pictures re-encoded at most 2560 px wide: JPEG for opaque ones, PNG for ones with
 * transparency. A picture that does not get smaller stays as it is. Runs only where the browser
 * can decode and draw images (`createImageBitmap` and a canvas).
 */
async function shrinkAssets(
  html: string,
  assets: Record<string, Uint8Array>,
): Promise<{ html: string; assets: Record<string, Uint8Array> }> {
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined')
    return { html, assets };
  const out: Record<string, Uint8Array> = {};
  let next = html;
  for (const [path, bytes] of Object.entries(assets)) {
    const ext = path.split('.').pop()?.toLowerCase() ?? '';
    if (bytes.byteLength <= SHRINK_BYTES || !['png', 'jpg', 'jpeg', 'webp'].includes(ext)) {
      out[path] = bytes;
      continue;
    }
    try {
      const smaller = await reencode(bytes, ext);
      if (!smaller || smaller.bytes.byteLength >= bytes.byteLength) {
        out[path] = bytes;
        continue;
      }
      const base = path.replace(/^assets\/[0-9a-f]{8}-/, '').replace(/\.[^.]+$/, '');
      const newPath = assetPath(await sha8(smaller.bytes), slugName(base) || 'image', smaller.ext);
      out[newPath] = smaller.bytes;
      next = next.split(`"${path}"`).join(`"${newPath}"`);
    } catch {
      out[path] = bytes;
    }
  }
  return { html: next, assets: out };
}

async function reencode(
  bytes: Uint8Array,
  ext: string,
): Promise<{ bytes: Uint8Array; ext: string } | null> {
  const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
  const bitmap = await createImageBitmap(new Blob([bytes.slice().buffer], { type: mime }));
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const g = canvas.getContext('2d');
  if (!g) return null;
  g.drawImage(bitmap, 0, 0, w, h);
  bitmap.close();
  const opaque = ext !== 'png' || isOpaque(g, w, h);
  const type = opaque ? 'image/jpeg' : 'image/png';
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, 0.86));
  if (!blob) return null;
  return { bytes: new Uint8Array(await blob.arrayBuffer()), ext: opaque ? 'jpg' : 'png' };
}

/** True when no sampled pixel is transparent. */
function isOpaque(g: CanvasRenderingContext2D, w: number, h: number): boolean {
  const data = g.getImageData(0, 0, w, h).data;
  const step = Math.max(4, Math.floor(data.length / 4 / 20000) * 4);
  for (let i = 3; i < data.length; i += step) if (data[i] < 250) return false;
  return true;
}

// ── Publish input ───────────────────────────────────────────────────────────

function assertFits(input: PublishArtifactInput) {
  let total = 0;
  for (const file of Object.values(input.files)) {
    const size =
      'content' in file && typeof file.content === 'string'
        ? file.content.length
        : Math.floor(((file as { content_base64: string }).content_base64.length * 3) / 4);
    if (size > MAX_FILE_BYTES) throw new ImportError('too_large');
    total += size;
  }
  if (total > MAX_PUBLISH_BYTES) throw new ImportError('too_large');
}

/** The stored file's name: the title made safe for a path, with the format's extension. */
function fileName(title: string, ext: string): string {
  const safe =
    title
      .replace(/[\\/:*?"<>|#%\u0000-\u001f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120) || 'Imported';
  return `${safe}.${ext}`;
}

export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
