/**
 * Shape predicates for "which renderer does this file get": kept in a leaf
 * module so callers that only need the decision (the session panel's width
 * rule, the viewer) do not pull the renderers themselves.
 */

import { type FileCategory, getFileCategory } from './preview-policy';

function extensionOf(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  return dot >= 0 ? fileName.slice(dot + 1).toLowerCase() : '';
}

/**
 * SVG classifies as an *image* everywhere else in the app (`getFileCategory`),
 * which is true of how it looks and wrong about what it is: the daemon
 * deliberately keeps `.svg` out of its binary-extension set ("svg is XML text",
 * `file-mime.ts`), so the bytes that arrive here are readable markup.
 * `FilePreview` uses this to route SVG down the text path instead of the image
 * one, which is the only reason a source view is possible at all.
 *
 * Paired with `reportsIntrinsicSize` below — that predicate depends on this
 * one to keep `.svg` out, so the two must be read together.
 */
export function isSvg(fileName: string): boolean {
  return extensionOf(fileName) === 'svg';
}

/**
 * Formats with a real renderer of their own — a spreadsheet is a grid, a PDF is
 * pages, a deck is slides, an archive is a file list. `FileViewer` only knows
 * how to show text (markdown, HTML, source), so without this a CSV or an .xlsx
 * or a PDF — exactly what a non-technical user asks for — would hit "this file
 * can't be previewed here" despite the app already shipping a renderer for
 * every one of them.
 */
const RICH_CATEGORIES = new Set<FileCategory>([
  'pdf',
  'docx',
  'pptx',
  'xlsx',
  'csv',
  'sqlite',
  'video',
  'audio',
  'image',
  // An archive is a folder the viewer declined to open, not a document that
  // failed to render. `ZipRenderer` browses it; the text path could only ever
  // show its bytes as mojibake.
  'zip',
]);

/**
 * Exported for tests: which path a file takes decides whether its source is
 * ever fetched, and that is worth pinning without mounting the whole preview.
 */
export function isRich(fileName: string): boolean {
  return RICH_CATEGORIES.has(getFileCategory(fileName)) && !isSvg(fileName);
}

/**
 * The categories whose renderer actually calls `usePreviewFit().report()`, and
 * therefore the files whose ratio the panel can expect to arrive: `PdfViewer`,
 * `ImageRenderer`, `VideoRenderer`. That is the entire list today.
 *
 * This set is a MIRROR of which renderers hold a `usePreviewFit` call, and
 * nothing in the type system ties the two together — a renderer that gains or
 * loses the hook silently falsifies this. If you add a category, confirm the
 * renderer reports; if you remove `usePreviewFit` from a renderer, remove it
 * here.
 */
const MEASURING_CATEGORIES = new Set<FileCategory>(['pdf', 'image', 'video']);
// `zip` is rich and deliberately absent: a file list has no intrinsic shape to
// honor, the same reason `audio` is excluded below.

/**
 * Whether opening this file will produce a measurement — what lets
 * `openDetail` hold the outgoing ratio instead of clearing it (see `Detail`'s
 * `measures`).
 *
 * Two exclusions carry the whole correctness of this:
 *
 * - **`audio` is rich but shapeless.** It renders a transport bar, not a
 *   document, and reports nothing. Including it would strand the previous
 *   document's width behind an audio player.
 * - **`.svg` is category `image` and still excluded**, because `isRich` sends
 *   it down the text path to `FileViewer`, whose `ImageRenderer` sits OUTSIDE
 *   the `<PreviewFitProvider>` — so its `usePreviewFit()` is `null` and it
 *   never reports. Delegating to `isRich` rather than re-testing the extension
 *   means that stays true even if the SVG routing changes.
 *
 * The non-rich binary `<img>` fallback also reports, but nothing in a filename
 * predicts that branch (it turns on the server's mime type), so it is
 * deliberately not claimed here. Being wrong in that direction costs one extra
 * glide; being wrong in the other leaves a stale width on screen.
 */
export function reportsIntrinsicSize(fileName: string): boolean {
  return isRich(fileName) && MEASURING_CATEGORIES.has(getFileCategory(fileName));
}
