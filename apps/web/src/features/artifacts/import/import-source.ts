/**
 * What an import starts from: a Google Docs, Sheets, Slides or Drive link, or a file. Pure: no
 * network, no DOM.
 */

/** The editor an import opens in. */
export type ImportKind = 'doc' | 'sheet' | 'slides';

/** Which Google app a link points at. `drive`: a file stored in Drive (its type comes from its bytes). */
export type GoogleApp = 'document' | 'spreadsheets' | 'presentation' | 'drive';

export interface GoogleLink {
  app: GoogleApp;
  id: string;
  /** The sheet tab a Sheets link points at (`#gid=…`). */
  gid: string | null;
}

/** The formats an import reads. */
export type ImportFormat =
  'pptx' | 'docx' | 'xlsx' | 'csv' | 'tsv' | 'md' | 'txt' | 'html' | 'odt' | 'rtf';

/** Formats an import names but cannot read in the browser: Kortix converts them in a session. */
export type LegacyFormat = 'ppt' | 'doc' | 'xls' | 'ods' | 'odp';

export const KIND_OF_FORMAT: Record<ImportFormat | LegacyFormat, ImportKind> = {
  pptx: 'slides',
  ppt: 'slides',
  odp: 'slides',
  docx: 'doc',
  doc: 'doc',
  odt: 'doc',
  rtf: 'doc',
  md: 'doc',
  txt: 'doc',
  html: 'doc',
  xlsx: 'sheet',
  xls: 'sheet',
  ods: 'sheet',
  csv: 'sheet',
  tsv: 'sheet',
};

const EXTENSIONS: Record<string, ImportFormat | LegacyFormat> = {
  pptx: 'pptx',
  docx: 'docx',
  xlsx: 'xlsx',
  xlsm: 'xlsx',
  csv: 'csv',
  tsv: 'tsv',
  md: 'md',
  markdown: 'md',
  mdx: 'md',
  txt: 'txt',
  text: 'txt',
  html: 'html',
  htm: 'html',
  odt: 'odt',
  rtf: 'rtf',
  ppt: 'ppt',
  doc: 'doc',
  xls: 'xls',
  ods: 'ods',
  odp: 'odp',
};

/** The file picker's `accept`: every format an import reads or converts. */
export const IMPORT_ACCEPT = Object.keys(EXTENSIONS)
  .map((ext) => `.${ext}`)
  .join(',');

export const LEGACY_FORMATS = new Set<string>(['ppt', 'doc', 'xls', 'ods', 'odp']);

export function isLegacy(format: ImportFormat | LegacyFormat): format is LegacyFormat {
  return LEGACY_FORMATS.has(format);
}

/** A file's format from its name (and, without an extension, its MIME type). Null: not importable. */
export function formatOfFile(name: string, mime = ''): ImportFormat | LegacyFormat | null {
  const ext = /\.([a-z0-9]+)$/i.exec(name.trim())?.[1]?.toLowerCase();
  if (ext && Object.hasOwn(EXTENSIONS, ext)) return EXTENSIONS[ext];
  const type = mime.toLowerCase();
  if (type.includes('presentationml')) return 'pptx';
  if (type.includes('wordprocessingml')) return 'docx';
  if (type.includes('spreadsheetml')) return 'xlsx';
  if (type === 'text/csv') return 'csv';
  if (type === 'text/tab-separated-values') return 'tsv';
  if (type === 'text/markdown' || type === 'text/x-markdown') return 'md';
  if (type === 'text/html') return 'html';
  if (type === 'text/plain') return 'txt';
  return null;
}

/**
 * The format of a downloaded file from its first bytes: an Office or OpenDocument package (ZIP),
 * a legacy Office file (OLE), or null for anything else.
 */
export function sniffFormat(bytes: Uint8Array): ImportFormat | LegacyFormat | null {
  if (bytes.length < 8) return null;
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) return null;
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) return null;
  // The ZIP's file names are in plain ASCII: find the part that names the format.
  const head = new TextDecoder('latin1').decode(
    bytes.subarray(0, Math.min(bytes.length, 64 * 1024)),
  );
  if (head.includes('ppt/')) return 'pptx';
  if (head.includes('word/')) return 'docx';
  if (head.includes('xl/')) return 'xlsx';
  const odf = /mimetypeapplication\/vnd\.oasis\.opendocument\.(text|spreadsheet|presentation)/.exec(
    head,
  )?.[1];
  if (odf === 'text') return 'odt';
  if (odf === 'spreadsheet') return 'ods';
  if (odf === 'presentation') return 'odp';
  return null;
}

const GOOGLE_HOSTS = new Set(['docs.google.com', 'drive.google.com']);
const ID = /^[A-Za-z0-9_-]{10,}$/;

/**
 * A Google Docs, Sheets, Slides or Drive file link, or null. Accepts links with `/u/1/`,
 * `/edit`, `/view`, `?usp=sharing`, `open?id=` and Drive `file/d/<id>`. A published link
 * (`/d/e/…`) is not a file link: null.
 */
export function parseGoogleLink(text: string): GoogleLink | null {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || !GOOGLE_HOSTS.has(url.hostname)) return null;
  // `/u/1/` picks a signed-in account (`/spreadsheets/u/1/d/…`, `/u/0/open`): not part of the path.
  const segments = url.pathname.split('/').filter(Boolean);
  const account = segments.findIndex(
    (seg, i) => seg === 'u' && /^\d+$/.test(segments[i + 1] ?? ''),
  );
  if (account >= 0 && account <= 1) segments.splice(account, 2);
  const gid = /(?:^|[#&?])gid=(\d+)/.exec(`${url.hash}&${url.search}`)?.[1] ?? null;
  if (url.hostname === 'docs.google.com') {
    const app = segments[0];
    if (app !== 'document' && app !== 'spreadsheets' && app !== 'presentation') return null;
    if (segments[1] !== 'd' || !ID.test(segments[2] ?? '')) return null;
    return { app, id: segments[2], gid: app === 'spreadsheets' ? gid : null };
  }
  // drive.google.com/file/d/<id>/view, drive.google.com/open?id=<id>, uc?id=<id>
  if (segments[0] === 'file' && segments[1] === 'd' && ID.test(segments[2] ?? ''))
    return { app: 'drive', id: segments[2], gid: null };
  const qid = url.searchParams.get('id');
  if ((segments[0] === 'open' || segments[0] === 'uc') && qid && ID.test(qid))
    return { app: 'drive', id: qid, gid: null };
  return null;
}

/** The kind a Google link imports as; a Drive file's kind comes from its bytes (null). */
export function kindOfGoogleLink(link: GoogleLink): ImportKind | null {
  if (link.app === 'document') return 'doc';
  if (link.app === 'spreadsheets') return 'sheet';
  if (link.app === 'presentation') return 'slides';
  return null;
}

/**
 * The public download of a Google file, for a file shared with "Anyone with the link". Docs come
 * as .docx, Sheets as .xlsx (every tab), Slides as .pptx, Drive files as they are stored.
 */
export function googleExportUrl(link: GoogleLink): string {
  const id = encodeURIComponent(link.id);
  switch (link.app) {
    case 'document':
      return `https://docs.google.com/document/d/${id}/export?format=docx`;
    case 'spreadsheets':
      return `https://docs.google.com/spreadsheets/d/${id}/export?format=xlsx`;
    case 'presentation':
      return `https://docs.google.com/presentation/d/${id}/export/pptx`;
    case 'drive':
      return `https://drive.usercontent.google.com/download?id=${id}&export=download`;
  }
}

/** The export format of a Google file through a Drive connection (`google_drive.download_file`). */
export function googleConnectorFormat(link: GoogleLink): string | null {
  if (link.app === 'document') return 'docx';
  if (link.app === 'spreadsheets') return 'xlsx';
  if (link.app === 'presentation') return 'pptx';
  return null;
}

/** A file name from a `Content-Disposition` header: `filename*` (UTF-8) first, then `filename`. */
export function dispositionName(header: string | null): string | null {
  if (!header) return null;
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(header)?.[1];
  if (star) {
    try {
      return decodeURIComponent(star.trim().replace(/^"|"$/g, ''));
    } catch {
      // fall through to the plain name
    }
  }
  const plain = /filename\s*=\s*"([^"]*)"|filename\s*=\s*([^;]+)/.exec(header);
  const name = (plain?.[1] ?? plain?.[2] ?? '').trim();
  return name || null;
}
