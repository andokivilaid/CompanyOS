/**
 * Upload-batch rules for the Drive explorer.
 *
 * Framework-free on purpose: `drive-explorer.tsx` cannot be rendered in this
 * app's test runner (no jsdom/happy-dom, no `@testing-library/react` — see
 * `members-tab.test.tsx`), so every rule that used to be inlined in the
 * component lives here and is unit-tested directly in `upload-batch.test.ts`.
 *
 * The size guard reuses `@kortix/shared`'s `UPLOAD_LIMITS.MAX_FILE_SIZE_BYTES`
 * (50 MB) rather than inventing a second number. The client checks no file
 * type: the API's upload type policy decides that and answers 415 with a
 * message to show. Extension-less files (`Dockerfile`, `Makefile`, `LICENSE`)
 * pass it as text.
 */

import { UPLOAD_LIMITS, formatFileSize } from '@kortix/shared/constants';

/** Largest file the client will hand to the upload mutation. */
export const MAX_UPLOAD_BYTES = UPLOAD_LIMITS.MAX_FILE_SIZE_BYTES;

/** Human-facing form of {@link MAX_UPLOAD_BYTES}, used in every rejection. */
export const MAX_UPLOAD_LABEL = `${UPLOAD_LIMITS.MAX_FILE_SIZE_MB} MB`;

/** The subset of `File` these rules need — keeps the module DOM-free. */
export interface UploadCandidate {
  readonly name: string;
  readonly size: number;
}

export interface RejectedUpload<T extends UploadCandidate> {
  readonly file: T;
  /** Ready-to-toast sentence: names the file, its size, and the limit. */
  readonly reason: string;
}

export interface UploadBatchPartition<T extends UploadCandidate> {
  readonly accepted: T[];
  readonly rejected: RejectedUpload<T>[];
}

/**
 * Why this file cannot be uploaded, or `null` if it can.
 *
 * Checked before any bytes move. Without it the first thing that stops a user
 * is Bun's 128 MiB body cap, which answers `413` with an EMPTY body — the SDK
 * can only surface "Upload failed (413): Request Entity Too Large", naming
 * neither the file nor a limit.
 */
export function uploadRejectionReason(
  file: UploadCandidate,
  limit: number | null = MAX_UPLOAD_BYTES,
): string | null {
  if (limit === null || file.size <= limit) return null;
  const label = limit === MAX_UPLOAD_BYTES ? MAX_UPLOAD_LABEL : formatFileSize(limit);
  return `${file.name} is ${formatFileSize(file.size)} — the upload limit is ${label}`;
}

/** Split a batch into what will be sent and what is refused up front. `limit` null takes any size. */
export function partitionUploadBatch<T extends UploadCandidate>(
  files: readonly T[],
  limit: number | null = MAX_UPLOAD_BYTES,
  /** The sentence for a refused file, in the reader's language; the English default otherwise. */
  describe?: (file: T, limit: number) => string,
): UploadBatchPartition<T> {
  const accepted: T[] = [];
  const rejected: RejectedUpload<T>[] = [];
  for (const file of files) {
    const english = uploadRejectionReason(file, limit);
    const reason = english && describe && limit !== null ? describe(file, limit) : english;
    if (reason) rejected.push({ file, reason });
    else accepted.push(file);
  }
  return { accepted, rejected };
}

/**
 * Share of the run sent, 0-1, by bytes: a finished file counts whole, a failed
 * one drops out. An all-empty batch falls back to counting files.
 */
export function uploadedFraction(
  uploads: readonly { file: { size: number }; status: string; sent?: number }[],
): number {
  const live = uploads.filter((u) => u.status !== 'error');
  if (live.length === 0) return 0;
  const total = live.reduce((n, u) => n + u.file.size, 0);
  if (total === 0) return live.filter((u) => u.status === 'done').length / live.length;
  const sent = live.reduce(
    (n, u) => n + (u.status === 'done' ? u.file.size : Math.min(u.sent ?? 0, u.file.size)),
    0,
  );
  return sent / total;
}

const TRAY_RANK = { uploading: 0, error: 1, queued: 2, done: 3 } as const;

/**
 * Tray rows in reading order: files going up now, then failures with their
 * Retry (in view, not under a long queue), then files waiting, then finished
 * files. Stable inside each group, so a second batch queues under the first.
 */
export function trayOrder<T extends { status: keyof typeof TRAY_RANK }>(uploads: readonly T[]): T[] {
  return uploads
    .map((u, i) => ({ u, i }))
    .sort((a, b) => TRAY_RANK[a.u.status] - TRAY_RANK[b.u.status] || a.i - b.i)
    .map(({ u }) => u);
}

/** Files sent at once. Enough to fill the pipe, few enough not to starve the listing. */
export const UPLOAD_CONCURRENCY = 4;

/**
 * Run `fn` over `items`, at most `limit` at a time, in order of start. A
 * failure in one call is the caller's to catch: the pool never aborts.
 */
export async function forEachLimit<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]!);
  });
  await Promise.all(lanes);
}

/**
 * Directory an upload lands in.
 *
 * `dropTargetDir` is the folder a file was dropped ONTO. It wins over the
 * folder being viewed: without it, dropping onto a visible folder row silently
 * uploaded into the current directory instead.
 *
 * `undefined` means "the source's default root" — the upload mutation's
 * `targetPath` is optional and root uploads must not send a path.
 */
export function resolveUploadTarget(input: {
  currentPath: string;
  isRootPath: boolean;
  dropTargetDir?: string;
}): string | undefined {
  const dropped = input.dropTargetDir?.trim();
  if (dropped) return dropped;
  return input.isRootPath ? undefined : input.currentPath;
}

/** What a drag hovering a row means. `null` = the row must ignore it. */
export type RowDragIntent = 'move' | 'upload' | null;

/**
 * Classify a row drag from `DataTransfer.types`.
 *
 * An internal move carries the explorer's own MIME type; an external file drag
 * carries `Files`. Rows used to test only the former, so an external drop on a
 * folder fell through to the page handler and landed in the wrong directory.
 */
export function rowDragIntent(
  types: readonly string[],
  options: {
    isDirectory: boolean;
    canMove: boolean;
    canUpload: boolean;
    /** The explorer's internal drag MIME (`DRAG_MIME`). */
    moveMime: string;
  },
): RowDragIntent {
  if (!options.isDirectory) return null;
  if (types.includes(options.moveMime)) return options.canMove ? 'move' : null;
  if (types.includes('Files')) return options.canUpload ? 'upload' : null;
  return null;
}

/**
 * Paths of listing rows the server does not have yet: uploads queued or
 * running, and files still being created (a pending row the server has not
 * confirmed, i.e. without `seen`). The grid shows a spinner on these and
 * defers their live preview: a preview read before the write lands is a 404,
 * and that 404 is what kept a new file on "File not found" (D-08).
 */
export function inFlightPaths(
  uploads: readonly { status: string; targetPath?: string; file: { name: string } }[],
  pending: readonly { node: { path: string; type: 'file' | 'directory' }; seen?: unknown }[],
): Set<string> {
  const paths = new Set<string>();
  for (const u of uploads) {
    if (u.status !== 'queued' && u.status !== 'uploading') continue;
    paths.add(u.targetPath ? `${u.targetPath.replace(/\/+$/, '')}/${u.file.name}` : u.file.name);
  }
  for (const p of pending) {
    if (p.node.type === 'file' && !('seen' in p)) paths.add(p.node.path);
  }
  return paths;
}
