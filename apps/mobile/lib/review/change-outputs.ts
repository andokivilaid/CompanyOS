/**
 * A change request's outputs, as the review sheet lists and previews them
 * (web parity: `packages/ui/src/workspace/review/review-detail.tsx`
 * `WhatChanged`, `change-output-preview.tsx`). Both read a line with
 * `parseOutcomeLine` from `@kortix/shared/outcome-line`.
 *
 * - "What changed" reads each outcome line `path: description` as a file
 *   row. A line that names no file stays plain text. A change whose agent
 *   reported nothing lists the files the change adds.
 * - A row previews the file as it is on the change's head commit
 *   (`fetchWorkspaceFileRaw`, `preview-sdk-contract.md`). The preview pages
 *   through every file the change leaves at its head, in diff order.
 * - `outputViewerKind` picks the viewer for a file name on a platform.
 *
 * Pure: unit-tested in `change-outputs.test.ts`.
 */
import { parseOutcomeLine, type OutcomeFileLine } from '@kortix/shared/outcome-line';
import type { ReviewChangeDetail } from '@kortix/sdk';

import { ANDROID_PAGE_MAX_BYTES, BINARY_PREVIEW_MAX_BYTES } from '@/lib/files/preview-limits';

/** A diff file, as the sheet reads it: the live diff's list, else the item's own. */
export interface OutputDiffFile {
  path: string;
  status: string;
}

export { parseOutcomeLine, type OutcomeFileLine };

/** One "What changed" file row. */
export interface ChangeOutputRow extends OutcomeFileLine {
  /** The diff path the row previews; null when the diff does not hold the file. */
  target: string | null;
  /** The change deletes the file: there is nothing at the head to open. */
  deleted: boolean;
}

/** The diff file an outcome path names: the same path, or the one it is a tail of. */
export function matchDiffFile(path: string, files: OutputDiffFile[]): string | null {
  const clean = path.replace(/^\.?\//, '');
  const hit =
    files.find((f) => f.path === clean) ??
    files.find((f) => f.path.endsWith(`/${clean}`) || clean.endsWith(`/${f.path}`));
  return hit?.path ?? null;
}

function isDeletedStatus(status: string): boolean {
  return status === 'deleted' || status === 'D';
}

/** Rows shown before the rest fold into "N more files" (web: 8). */
export const OUTPUT_ROWS = 8;

export interface ChangeOutputs {
  /** Lines that name no file: plain text. */
  notes: string[];
  /** The file rows, at most `OUTPUT_ROWS`. */
  rows: ChangeOutputRow[];
  /** Rows past `OUTPUT_ROWS`. */
  more: number;
}

/**
 * The SDK fills `whatChanged` with the API row's summary
 * (`#128 · <head> → main`) when the agent reported nothing. That line names no
 * output: the sheet drops it, as web does.
 */
function reportedLines(detail: ReviewChangeDetail): string[] {
  const rowSummary = `#${detail.number} · ${detail.advanced.headRef} → ${detail.advanced.baseRef}`;
  return (detail.whatChanged ?? []).filter((line) => line !== rowSummary);
}

/** "What changed" as file rows and plain lines (web's `WhatChanged`). */
export function changeOutputs(detail: ReviewChangeDetail, diffFiles: OutputDiffFile[]): ChangeOutputs {
  const lines = reportedLines(detail);
  const parsed = lines.map((line) => ({ line, file: parseOutcomeLine(line) }));
  const notes = parsed.filter((p) => !p.file).map((p) => p.line);
  const files: OutcomeFileLine[] =
    lines.length > 0
      ? parsed.flatMap((p) => (p.file ? [p.file] : []))
      : diffFiles.filter((f) => f.status === 'added' || f.status === 'A').map((f) => ({ path: f.path }));
  const rows = files.slice(0, OUTPUT_ROWS).map((file): ChangeOutputRow => {
    // Before the diff loads every row may open; once it has, only a row whose file is in it.
    const target = diffFiles.length > 0 ? matchDiffFile(file.path, diffFiles) : file.path;
    const deleted = !!target && diffFiles.some((f) => f.path === target && isDeletedStatus(f.status));
    return { ...file, target, deleted };
  });
  return { notes, rows, more: Math.max(0, files.length - rows.length) };
}

/** Every file the change leaves at its head, in diff order: what the preview pages through. */
export function previewableOutputs(diffFiles: OutputDiffFile[]): string[] {
  return diffFiles.filter((f) => !isDeletedStatus(f.status)).map((f) => f.path);
}

/** The pages and the start page when a reviewer opens `path` (web's `openPreview`). */
export function outputPreviewList(diffFiles: OutputDiffFile[], path: string): { paths: string[]; index: number } {
  const outputs = previewableOutputs(diffFiles);
  const paths = outputs.includes(path) ? outputs : [path, ...outputs];
  return { paths, index: paths.indexOf(path) };
}

/**
 * The ref the outputs are read at: the held files the diff shows, the head
 * commit (the diff's, then the item's), the head branch as a last resort.
 * Empty when none is known: a held change's `held:` head ref names no files.
 */
export function changeHeadRef(
  diff: { files_ref?: string; head_sha?: string | null } | undefined,
  detail: Pick<ReviewChangeDetail, 'advanced'>,
): string {
  const { headSha, headRef } = detail.advanced;
  return diff?.files_ref || diff?.head_sha || headSha || (headRef.startsWith('held:') ? '' : headRef);
}

/** "people/plan.docx" → name "plan.docx", folder "people". */
export function splitOutputPath(path: string): { name: string; dir: string } {
  const clean = path.replace(/\/+$/, '');
  const slash = clean.lastIndexOf('/');
  return slash === -1 ? { name: clean, dir: '' } : { name: clean.slice(slash + 1), dir: clean.slice(0, slash) };
}

/**
 * How the preview draws a file:
 * - `native`: iOS WebKit renders the file from a cache file (PDF, Word,
 *   PowerPoint, Excel, Keynote, Pages, Numbers), the system's QuickLook-style
 *   pages
 * - `pdf`: pdf.js pages (Android)
 * - `docx`: mammoth.js (Android)
 * - `sheet`: SheetJS grid (Android Excel)
 * - `csv`: a native grid
 * - `html`: the page in a WebView, JS limited to the document
 * - `markdown`, `text`: the app's text renderers (`FilePreview`)
 * - `image`: pinch-to-zoom image page
 * - `none`: no preview; Share or Download
 */
export type OutputViewerKind =
  | 'native'
  | 'pdf'
  | 'docx'
  | 'sheet'
  | 'csv'
  | 'html'
  | 'markdown'
  | 'text'
  | 'image'
  | 'none';

const IMAGE = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'heic', 'heif', 'avif', 'ico', 'tif', 'tiff']);
/** iOS WebKit renders these from a file URL. */
const IOS_NATIVE = new Set(['pdf', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'key', 'pages', 'numbers', 'rtf']);
const MARKDOWN = new Set(['md', 'markdown', 'mdx']);
const CSV = new Set(['csv', 'tsv']);
const HTML = new Set(['html', 'htm']);
const TEXT = new Set([
  'txt', 'log', 'json', 'jsonc', 'yaml', 'yml', 'toml', 'ini', 'xml', 'svg', 'mmd', 'mermaid',
  'js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'swift', 'c', 'h', 'cpp',
  'cs', 'php', 'sh', 'bash', 'zsh', 'sql', 'css', 'scss', 'less', 'vue', 'svelte', 'env', 'conf', 'cfg',
  'graphql', 'proto', 'dockerfile', 'makefile', 'tex', 'rst', 'org',
]);
const TEXT_NAMES = new Set(['dockerfile', 'makefile', 'license', 'readme', '.gitignore', '.env.example']);

export function outputExtension(name: string): string {
  const base = (name.split('/').pop() ?? name).toLowerCase();
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1) : '';
}

export function outputViewerKind(name: string, os: 'ios' | 'android' | string): OutputViewerKind {
  const ext = outputExtension(name);
  if (IMAGE.has(ext)) return 'image';
  if (os === 'ios' && IOS_NATIVE.has(ext)) return 'native';
  if (ext === 'pdf') return 'pdf';
  if (ext === 'docx') return 'docx';
  if (ext === 'xlsx' || ext === 'xls') return 'sheet';
  if (CSV.has(ext)) return 'csv';
  if (HTML.has(ext)) return 'html';
  if (MARKDOWN.has(ext)) return 'markdown';
  if (TEXT.has(ext) || TEXT_NAMES.has((name.split('/').pop() ?? name).toLowerCase())) return 'text';
  return 'none';
}

/** The bytes a viewer reads: the file text, a base64 data URL, or the cache file alone. */
export function outputViewerInput(kind: OutputViewerKind): 'text' | 'data-url' | 'file' {
  switch (kind) {
    case 'csv':
    case 'html':
    case 'markdown':
    case 'text':
      return 'text';
    case 'pdf':
    case 'docx':
    case 'sheet':
    case 'image':
      return 'data-url';
    default:
      return 'file';
  }
}

/** Largest file the preview draws: over it the sheet offers Share and Download only. */
export function outputPreviewMaxBytes(input: 'text' | 'data-url' | 'file', os: string): number {
  if (input === 'text') return 5 * 1024 * 1024;
  if (input === 'file') return 64 * 1024 * 1024;
  // Every data URL is drawn by a WebView page that carries it.
  return os === 'android' ? ANDROID_PAGE_MAX_BYTES : BINARY_PREVIEW_MAX_BYTES;
}

/** Rows and columns the CSV grid draws. */
export const CSV_GRID_MAX_ROWS = 500;
export const CSV_GRID_MAX_COLUMNS = 50;

/**
 * Parses CSV (RFC 4180: quoted fields, doubled quotes, commas and line breaks
 * inside quotes) into rows of cells. `.tsv` passes a tab. Stops after
 * `maxRows` rows and keeps `maxColumns` cells a row; `truncated` says it cut.
 */
export function parseCsv(
  text: string,
  { delimiter = ',', maxRows = CSV_GRID_MAX_ROWS, maxColumns = CSV_GRID_MAX_COLUMNS } = {},
): { rows: string[][]; truncated: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let truncated = false;
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const endRow = () => {
    row.push(cell);
    cell = '';
    // A blank line is no row.
    if (!(row.length === 1 && row[0] === '')) {
      if (row.length > maxColumns) truncated = true;
      rows.push(row.slice(0, maxColumns));
    }
    row = [];
  };
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (quoted) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"' && cell === '') quoted = true;
    else if (ch === delimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && source[i + 1] === '\n') i += 1;
      endRow();
      if (rows.length >= maxRows) {
        truncated = truncated || source.slice(i + 1).trim().length > 0;
        return { rows, truncated };
      }
    } else cell += ch;
  }
  if (cell !== '' || row.length > 0) endRow();
  return { rows, truncated };
}
