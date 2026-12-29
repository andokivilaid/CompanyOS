/**
 * Put one file on paper. Each kind becomes a page the browser can print:
 * Markdown its document, a picture itself, a PDF its pages, a table its rows,
 * text and code their lines. A web page prints from its own sandboxed frame.
 */

import type { PrintKind } from '../actions/file-paths';
import { printHtmlDocument } from './print-document';

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** Past this, the dialog would hang on its own preview. */
const MAX_TEXT_CHARS = 2_000_000;
const MAX_PDF_PAGES = 300;
/** Pixels per PDF point: 2.5 is 180 dpi, sharp on paper. */
const PDF_SCALE = 2.5;

const TEXT_STYLE = 'white-space:pre-wrap;overflow-wrap:anywhere;font:10px/1.5 var(--font-mono,monospace);margin:0';
const CELL_STYLE = 'border:1px solid #ccc;padding:3px 6px;text-align:left;vertical-align:top';

/** Text and code, line by line. Pure. */
export const textForPrint = (text: string) => `<pre style="${TEXT_STYLE}">${escapeHtml(text)}</pre>`;

/** Rows as a table whose first row repeats on every page. Pure. */
export function tableForPrint(rows: readonly (readonly string[])[]): string {
  const [head = [], ...body] = rows;
  const row = (cells: readonly string[], tag: 'th' | 'td') =>
    `<tr>${cells.map((cell) => `<${tag} style="${CELL_STYLE}">${escapeHtml(cell)}</${tag}>`).join('')}</tr>`;
  return `<table style="border-collapse:collapse;font-size:10px;width:100%"><thead>${row(head, 'th')}</thead><tbody>${body.map((cells) => row(cells, 'td')).join('')}</tbody></table>`;
}

/** One picture per sheet, to the paper's edge: a PDF page brings its own margins. Pure. */
export function pagesForPrint(urls: readonly string[]): string {
  const page = 'display:block;width:100vw;height:100vh;object-fit:contain;margin:0;break-inside:avoid;break-after:page';
  return `<style>@media print{@page{margin:0}}</style>${urls.map((url) => `<img src="${escapeHtml(url)}" alt="" style="${page}">`).join('')}`;
}

/** Print object URLs, and let them go once the dialog had them. */
async function printPictures(blobs: readonly Blob[], html: (urls: string[]) => string, title: string) {
  const urls = blobs.map((blob) => URL.createObjectURL(blob));
  try {
    return await printHtmlDocument(html(urls), title);
  } finally {
    setTimeout(() => urls.forEach((url) => URL.revokeObjectURL(url)), 60_000);
  }
}

async function pdfPages(blob: Blob): Promise<Blob[]> {
  const { loadSharedPdfEngine } = await import('../renderers/pdf/pdf-engine-loader');
  const engine = await loadSharedPdfEngine();
  const id = `print-${crypto.randomUUID()}`;
  const doc = await engine.openDocumentBuffer({ id, content: await blob.arrayBuffer() }).toPromise();
  try {
    if (doc.pages.length > MAX_PDF_PAGES) throw new Error(`This PDF has ${doc.pages.length} pages. Open it in its own app to print it.`);
    const pages: Blob[] = [];
    for (const page of doc.pages) {
      pages.push(await engine.renderPage(doc, page, { scaleFactor: PDF_SCALE, withAnnotations: true, withForms: true }).toPromise());
    }
    return pages;
  } finally {
    void engine.closeDocument(doc).toPromise().catch(() => {});
  }
}

/**
 * A web page prints itself, from a frame with an origin of its own: its scripts
 * draw its charts and reach nothing of Kortix, as in the preview.
 */
async function printWebPage(html: string): Promise<boolean> {
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts allow-modals');
  frame.setAttribute('aria-hidden', 'true');
  frame.style.cssText = 'position:fixed;left:-10000px;top:0;width:1024px;height:1448px;border:0';
  // After load, one beat for what its scripts draw.
  frame.srcdoc = `${html}<script>addEventListener('load',()=>setTimeout(()=>print(),400))</script>`;
  document.body.appendChild(frame);
  setTimeout(() => frame.remove(), 10 * 60_000);
  return true;
}

export async function printBlob(kind: Exclude<PrintKind, 'app'>, blob: Blob, name: string): Promise<boolean> {
  if (kind === 'image') return printPictures([blob], ([url]) => `<img src="${escapeHtml(url!)}" alt="" style="max-width:100%">`, name);
  if (kind === 'pdf') return printPictures(await pdfPages(blob), pagesForPrint, name);
  const text = await blob.text();
  if (kind === 'html') return printWebPage(text);
  if (text.length > MAX_TEXT_CHARS) throw new Error('This file is too long to print.');
  if (kind === 'markdown') {
    const { pdfDocumentTitle, renderMarkdownForPrint } = await import('./markdown-pdf');
    return printHtmlDocument(await renderMarkdownForPrint(text), pdfDocumentTitle(name));
  }
  if (kind === 'table') {
    const { default: Papa } = await import('papaparse');
    return printHtmlDocument(tableForPrint(Papa.parse<string[]>(text.trim(), { skipEmptyLines: true }).data), name);
  }
  return printHtmlDocument(textForPrint(text), name);
}
