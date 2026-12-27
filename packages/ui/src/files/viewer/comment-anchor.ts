/**
 * Where a click in a previewed file landed, in the file's own terms: a PDF or
 * DOCX page, a PPTX slide, an XLSX sheet and cell, or a line of text. Never a
 * pixel: a page number survives a re-render, a zoom and another screen.
 *
 * Each viewer marks its parts in the DOM: the PDF viewer `data-pdf-viewer-page`,
 * the DOCX viewer `data-docx-page-wrapper` + `data-index`, the PPTX viewer a
 * region with `aria-roledescription="slide"`, the XLSX viewer
 * `data-xlsx-active-sheet` / `data-xlsx-active-cell` once the grid selects the
 * clicked cell, and the code viewer (CodeMirror) its line-number gutter. A click
 * outside all of them anchors to the whole file.
 */

export interface PreviewAnchor {
  page?: number;
  slide?: number;
  sheet?: string;
  cell?: string;
  line?: number;
}

const positiveInt = (value: string | null | undefined): number | undefined => {
  const n = value == null ? Number.NaN : Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

/** The first number in a label such as "Slide 3" (or "Diapositive 3"). */
const numberIn = (label: string | null | undefined): number | undefined =>
  positiveInt(label?.match(/\d+/)?.[0]);

/** True when the click is in a spreadsheet grid: its cell is read after the grid selects it. */
export function isSheetTarget(target: Element | null): boolean {
  return Boolean(target?.closest('.react-xlsx-viewer, [data-xlsx-active-cell]'));
}

/** The 1-based line of the gutter row at `clientY`, inside one CodeMirror editor. */
function lineAt(editor: Element, clientY: number): number | undefined {
  const rows = editor.querySelectorAll('.cm-lineNumbers .cm-gutterElement');
  for (const row of Array.from(rows)) {
    const rect = row.getBoundingClientRect();
    if (rect.height > 0 && clientY >= rect.top && clientY < rect.bottom) return positiveInt(row.textContent?.trim());
  }
  return undefined;
}

/**
 * The anchor of a click at `clientY` on `target`, read synchronously. A sheet
 * cell is not here: call `readSheetAnchor` after the grid's own click.
 */
export function anchorAt(target: Element | null, clientY: number): PreviewAnchor {
  if (!target) return {};
  const pdfPage = target.closest('[data-pdf-viewer-page]');
  if (pdfPage) {
    const page = positiveInt(pdfPage.getAttribute('data-pdf-viewer-page'));
    return page ? { page } : {};
  }
  const docxPage = target.closest('[data-docx-page-wrapper="true"][data-index]');
  if (docxPage) {
    const index = Number.parseInt(docxPage.getAttribute('data-index') ?? '', 10);
    return Number.isFinite(index) && index >= 0 ? { page: index + 1 } : {};
  }
  const slide = target.closest('[aria-roledescription="slide"]');
  if (slide) {
    const n = numberIn(slide.getAttribute('aria-label'));
    return n ? { slide: n } : {};
  }
  const deck = target.closest('[data-pptx-viewer]');
  if (deck) {
    const current = deck.querySelector('[aria-current="true"][aria-label]');
    const n = numberIn(current?.getAttribute('aria-label'));
    return n ? { slide: n } : {};
  }
  const editor = target.closest('.cm-editor');
  if (editor) {
    const line = lineAt(editor, clientY);
    return line ? { line } : {};
  }
  return {};
}

/** The sheet and cell a spreadsheet grid selected, read from its marks. */
export function sheetAnchorIn(root: Element | null): PreviewAnchor {
  const marked = root?.querySelector('[data-xlsx-active-cell]');
  if (!marked) return {};
  const cell = marked.getAttribute('data-xlsx-active-cell') || undefined;
  const sheet = marked.getAttribute('data-xlsx-active-sheet') || undefined;
  return { ...(sheet ? { sheet } : {}), ...(cell ? { cell } : {}) };
}

/**
 * The grid selects a cell a frame or two after the click (its controller
 * commits in a React transition): wait for that, then read the marks.
 */
export async function readSheetAnchor(root: Element | null, waitMs = 120): Promise<PreviewAnchor> {
  await new Promise((resolve) => setTimeout(resolve, waitMs));
  return sheetAnchorIn(root);
}

/** The nearest ancestor of `target` (up to `stop`) that scrolls, else `stop`. */
export function scrollParentOf(target: Element | null, stop: HTMLElement): HTMLElement {
  let el = target instanceof HTMLElement ? target : target?.parentElement ?? null;
  while (el && el !== stop) {
    const style = getComputedStyle(el);
    const scrollsY = /(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight;
    const scrollsX = /(auto|scroll)/.test(style.overflowX) && el.scrollWidth > el.clientWidth;
    if (scrollsY || scrollsX) return el;
    el = el.parentElement;
  }
  return stop;
}
