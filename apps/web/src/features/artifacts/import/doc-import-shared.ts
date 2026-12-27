/**
 * What every document importer ends with: clean HTML → the doc editor's Markdown, a title line,
 * and the pictures beside it in `media/`. Runs where a DOM parser exists (the browser, happy-dom).
 */

export interface DocImport {
  /** The doc's name: its first heading, else the source's name. */
  title: string;
  /** The `index.md` text. */
  markdown: string;
  /** `media/<file>` → bytes. */
  media: Record<string, Uint8Array>;
  /** What could not be brought in, counted. */
  skipped: Record<string, number>;
}

/** The doc editor's HTML → Markdown (`@kortix/ui/markdown/doc-editor/markdown`), passed in so tests can stub it. */
export type HtmlToMarkdown = (html: string) => string;

const DROP =
  'script, style, link, meta, noscript, iframe, object, embed, template, form, input, button, select, textarea, svg';

/**
 * Strip what a doc never holds: scripts, styles, forms, inline event handlers, bookmarks with no
 * text, pictures with no source, and empty headings.
 */
export function cleanImportedHtml(html: string): string {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  doc.querySelectorAll(DROP).forEach((el) => el.remove());
  for (const el of doc.body.querySelectorAll('*')) {
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on') || name === 'style' || name === 'class' || name === 'id')
        el.removeAttribute(attr.name);
    }
  }
  // Word bookmarks: `<a id="_Toc…"></a>`.
  doc.body.querySelectorAll('a:not([href])').forEach((a) => a.replaceWith(...a.childNodes));
  doc.body.querySelectorAll('a[href]').forEach((a) => {
    const href = a.getAttribute('href') ?? '';
    if (!/^(https?:|mailto:|#)/i.test(href.trim())) a.removeAttribute('href');
  });
  doc.body.querySelectorAll('img').forEach((img) => {
    // A remote picture would load for every reader of the doc: keep only embedded ones.
    const src = img.getAttribute('src') ?? '';
    if (!src || /^(https?:)?\/\//i.test(src.trim())) img.remove();
  });
  doc.body.querySelectorAll('h1, h2, h3, h4, h5, h6, p').forEach((el) => {
    if (!(el.textContent ?? '').trim() && !el.querySelector('img, br')) el.remove();
  });
  return doc.body.innerHTML;
}

/** The first block of the HTML when it is a top-level `h1` with text: the doc's own title. */
function leadingTitle(body: HTMLElement): HTMLElement | null {
  for (const el of body.children) {
    if (!(el.textContent ?? '').trim() && !el.querySelector('img')) continue;
    return el.localName === 'h1' && (el.textContent ?? '').trim() ? (el as HTMLElement) : null;
  }
  return null;
}

/**
 * A doc from clean HTML: the first `# ` line is its title (the doc page's title line). A document
 * that opens with a heading 1 keeps it; any other gets the source's name as that line.
 */
export function finishDoc({
  html,
  media,
  title,
  htmlToMarkdown,
  skipped = {},
}: {
  html: string;
  media: Record<string, Uint8Array>;
  title: string | null;
  htmlToMarkdown: HtmlToMarkdown;
  skipped?: Record<string, number>;
}): DocImport {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  const own = leadingTitle(doc.body);
  const name =
    (own?.textContent ?? '').replace(/\s+/g, ' ').trim() ||
    cleanTitle(title) ||
    'Imported document';
  if (!own) {
    const h1 = doc.createElement('h1');
    h1.textContent = name;
    doc.body.insertBefore(h1, doc.body.firstChild);
  }
  const markdown = tidyMarkdown(htmlToMarkdown(doc.body.innerHTML));
  return { title: name.slice(0, 200), markdown, media, skipped };
}

/** A file or export name as a title: no extension, no dashes standing in for spaces. */
export function cleanTitle(name: string | null | undefined): string {
  if (!name) return '';
  const base = name.replace(
    /\.(docx?|pptx?|xlsx?|xlsm|ods|odt|odp|csv|tsv|md|markdown|txt|html?|rtf)$/i,
    '',
  );
  // A name Google exports with dashes for spaces ("My-deck") reads back with spaces.
  const spaced = !/\s/.test(base) && /-/.test(base) ? base.replace(/-+/g, ' ') : base;
  return spaced.replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
}

/** One blank line between blocks, one final newline. */
export function tidyMarkdown(markdown: string): string {
  return `${markdown
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()}\n`;
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
