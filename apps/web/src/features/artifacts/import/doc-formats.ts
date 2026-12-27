/**
 * The other document formats a doc imports: Markdown and plain text as they are, an HTML page,
 * an OpenDocument text (.odt) and Rich Text (.rtf). Each ends as clean HTML → the doc's Markdown
 * (`finishDoc`), except Markdown, which keeps its own spelling.
 */
import JSZip from 'jszip';

import {
  cleanImportedHtml,
  cleanTitle,
  escapeHtml,
  finishDoc,
  tidyMarkdown,
  type DocImport,
  type HtmlToMarkdown,
} from './doc-import-shared';
import { child, children, parseXml, type XNode } from './ooxml';

interface Options {
  title?: string | null;
  htmlToMarkdown: HtmlToMarkdown;
}

// ── Markdown and text ───────────────────────────────────────────────────────

/** A Markdown file: kept as written. One that does not open with `# ` gets its name as that line. */
export function markdownToDoc(text: string, { title }: { title?: string | null }): DocImport {
  const body = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  // YAML front matter stays in the file: the editor shows it as a raw block.
  const opening = body.replace(/^---\n[\s\S]*?\n---\n/, '').trimStart();
  const heading = /^#\s+(.+)$/m.exec(opening.split('\n', 1)[0] ?? '');
  const name = heading?.[1]?.trim() || cleanTitle(title) || 'Imported document';
  const markdown = heading ? tidyMarkdown(body) : tidyMarkdown(`# ${name}\n\n${body}`);
  return { title: name.slice(0, 200), markdown, media: {}, skipped: {} };
}

/** Plain text: each block between blank lines is a paragraph, its single line breaks kept. */
export function textToDoc(text: string, options: Options): DocImport {
  const blocks = text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter(Boolean);
  const html = blocks.map((b) => `<p>${b.split('\n').map(escapeHtml).join('<br>')}</p>`).join('');
  return finishDoc({
    html,
    media: {},
    title: options.title ?? null,
    htmlToMarkdown: options.htmlToMarkdown,
  });
}

// ── HTML ────────────────────────────────────────────────────────────────────

const DATA_IMAGE = /^data:(image\/(png|jpeg|gif|webp));base64,([a-z0-9+/=\s]+)$/i;
const DATA_EXT: Record<string, string> = { png: 'png', jpeg: 'jpg', gif: 'gif', webp: 'webp' };

/** An HTML page: its body's content; `data:` pictures become files in `media/`. */
export function htmlToDoc(html: string, options: Options): DocImport {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const pageTitle = doc.querySelector('title')?.textContent?.trim();
  const media: Record<string, Uint8Array> = {};
  let n = 0;
  doc.body.querySelectorAll('img[src]').forEach((img) => {
    const m = DATA_IMAGE.exec(img.getAttribute('src') ?? '');
    if (!m) return;
    n += 1;
    const path = `media/image-${String(n).padStart(2, '0')}.${DATA_EXT[m[2].toLowerCase()]}`;
    media[path] = base64Bytes(m[3]);
    img.setAttribute('src', path);
  });
  return finishDoc({
    html: cleanImportedHtml(doc.body.innerHTML),
    media,
    title: options.title ?? pageTitle ?? null,
    htmlToMarkdown: options.htmlToMarkdown,
  });
}

function base64Bytes(text: string): Uint8Array {
  const binary = atob(text.replace(/\s+/g, ''));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

// ── OpenDocument text ───────────────────────────────────────────────────────

/** An .odt file: headings, paragraphs, lists, tables, links, bold, italic, underline and pictures. */
export async function odtToDoc(
  bytes: ArrayBuffer | Uint8Array,
  options: Options,
): Promise<DocImport> {
  const zip = await JSZip.loadAsync(bytes);
  const content = zip.file('content.xml');
  if (!content) throw new Error('Not an OpenDocument text');
  const root = parseXml(await content.async('string'));
  const marks = textMarks(child(root, 'office:automatic-styles'));
  const stylesFile = zip.file('styles.xml');
  if (stylesFile) {
    const styles = parseXml(await stylesFile.async('string'));
    for (const [k, v] of textMarks(child(styles, 'office:styles')))
      if (!marks.has(k)) marks.set(k, v);
  }
  const media: Record<string, Uint8Array> = {};
  const pictures: Array<{ href: string; path: string }> = [];
  const body = child(child(root, 'office:body'), 'office:text');
  const ctx: OdtContext = { marks, pictures, n: 0 };
  const html = children(body)
    .map((node) => odtBlock(node, ctx))
    .join('');
  for (const pic of pictures) {
    const file = zip.file(pic.href);
    if (file) media[pic.path] = await file.async('uint8array');
  }
  return finishDoc({
    html: cleanImportedHtml(html),
    media,
    title: options.title ?? null,
    htmlToMarkdown: options.htmlToMarkdown,
  });
}

interface Marks {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
}

interface OdtContext {
  marks: Map<string, Marks>;
  pictures: Array<{ href: string; path: string }>;
  n: number;
}

function textMarks(styles: XNode | null): Map<string, Marks> {
  const out = new Map<string, Marks>();
  for (const style of children(styles, 'style:style')) {
    const name = style.attrs['style:name'];
    const props = child(style, 'style:text-properties');
    if (!name || !props) continue;
    out.set(name, {
      bold: /bold|[6-9]00/.test(props.attrs['fo:font-weight'] ?? ''),
      italic: props.attrs['fo:font-style'] === 'italic',
      underline:
        !!props.attrs['style:text-underline-style'] &&
        props.attrs['style:text-underline-style'] !== 'none',
      strike:
        !!props.attrs['style:text-line-through-style'] &&
        props.attrs['style:text-line-through-style'] !== 'none',
    });
  }
  return out;
}

function odtBlock(node: XNode, ctx: OdtContext): string {
  switch (node.name) {
    case 'text:h': {
      const level = Math.min(6, Math.max(1, Number(node.attrs['text:outline-level']) || 1));
      return `<h${level}>${odtInline(node, ctx)}</h${level}>`;
    }
    case 'text:p':
      return `<p>${odtInline(node, ctx)}</p>`;
    case 'text:list':
      return `<ul>${children(node, 'text:list-item')
        .map(
          (item) =>
            `<li>${children(item)
              .map((c) => (c.name === 'text:p' ? odtInline(c, ctx) : odtBlock(c, ctx)))
              .join('')}</li>`,
        )
        .join('')}</ul>`;
    case 'table:table': {
      const rows = [
        ...children(child(node, 'table:table-header-rows'), 'table:table-row'),
        ...children(node, 'table:table-row'),
        ...children(child(node, 'table:table-rows'), 'table:table-row'),
      ];
      return `<table>${rows
        .map(
          (row) =>
            `<tr>${children(row, 'table:table-cell')
              .map(
                (cell) =>
                  `<td>${children(cell)
                    .map((c) => (c.name === 'text:p' ? odtInline(c, ctx) : odtBlock(c, ctx)))
                    .join('<br>')}</td>`,
              )
              .join('')}</tr>`,
        )
        .join('')}</table>`;
    }
    case 'text:section':
      return children(node)
        .map((c) => odtBlock(c, ctx))
        .join('');
  }
  return '';
}

function odtInline(node: XNode, ctx: OdtContext): string {
  let out = '';
  for (const c of node.parts ?? []) {
    if (typeof c === 'string') {
      out += escapeHtml(c);
      continue;
    }
    switch (c.name) {
      case 'text:span': {
        const inner = odtInline(c, ctx);
        const m = ctx.marks.get(c.attrs['text:style-name'] ?? '');
        let wrapped = inner;
        if (m?.bold) wrapped = `<strong>${wrapped}</strong>`;
        if (m?.italic) wrapped = `<em>${wrapped}</em>`;
        if (m?.underline) wrapped = `<u>${wrapped}</u>`;
        if (m?.strike) wrapped = `<s>${wrapped}</s>`;
        out += wrapped;
        break;
      }
      case 'text:a':
        out += `<a href="${escapeHtml(c.attrs['xlink:href'] ?? '')}">${odtInline(c, ctx)}</a>`;
        break;
      case 'text:s':
        out += ' '.repeat(Math.min(16, Number(c.attrs['text:c']) || 1));
        break;
      case 'text:tab':
        out += '\t';
        break;
      case 'text:line-break':
        out += '<br>';
        break;
      case 'draw:frame': {
        const image = child(c, 'draw:image');
        const href = image?.attrs['xlink:href'];
        const ext = (href?.split('.').pop() ?? '').toLowerCase();
        // Only a picture with a known image extension; anything else could name a path.
        if (href && !/^[a-z]+:/i.test(href) && /^(png|jpe?g|gif|webp)$/.test(ext)) {
          ctx.n += 1;
          const path = `media/image-${String(ctx.n).padStart(2, '0')}.${ext === 'jpeg' ? 'jpg' : ext}`;
          ctx.pictures.push({ href, path });
          out += `<img src="${path}" alt="">`;
        }
        break;
      }
      default:
        out += odtInline(c, ctx);
    }
  }
  return out;
}

// ── Rich Text ───────────────────────────────────────────────────────────────

/** Destinations whose text is not the document's (fonts, colors, styles, pictures, metadata). */
const RTF_SKIP = new Set([
  'fonttbl',
  'colortbl',
  'stylesheet',
  'info',
  'pict',
  'header',
  'footer',
  'headerl',
  'headerr',
  'footerl',
  'footerr',
  'listtable',
  'listoverridetable',
  'rsidtbl',
  'generator',
  'themedata',
  'colorschememapping',
  'latentstyles',
  'datastore',
  'xmlnstbl',
  'object',
  'fldinst',
]);

/** An .rtf file: its paragraphs, line breaks, bold, italic and underline. Tables read as lines. */
export function rtfToDoc(text: string, options: Options): DocImport {
  const paragraphs: string[] = [];
  let line = '';
  type State = { bold: boolean; italic: boolean; underline: boolean; skip: boolean; uc: number };
  const stack: State[] = [];
  let state: State = { bold: false, italic: false, underline: false, skip: false, uc: 1 };
  let pendingSkip = 0;
  const emit = (s: string) => {
    if (state.skip || !s) return;
    if (pendingSkip > 0) {
      const drop = Math.min(pendingSkip, s.length);
      pendingSkip -= drop;
      s = s.slice(drop);
      if (!s) return;
    }
    let html = escapeHtml(s);
    if (state.bold) html = `<strong>${html}</strong>`;
    if (state.italic) html = `<em>${html}</em>`;
    if (state.underline) html = `<u>${html}</u>`;
    line += html;
  };
  const endParagraph = () => {
    paragraphs.push(line);
    line = '';
  };
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '{') {
      stack.push(state);
      state = { ...state };
      i++;
      // `{\*\dest …}`: an optional destination this reader does not know.
      if (text.startsWith('\\*', i)) state.skip = true;
      continue;
    }
    if (c === '}') {
      state = stack.pop() ?? state;
      i++;
      continue;
    }
    if (c === '\\') {
      const next = text[i + 1];
      if (next === '\\' || next === '{' || next === '}') {
        emit(next);
        i += 2;
        continue;
      }
      if (next === "'") {
        const hex = text.slice(i + 2, i + 4);
        emit(cp1252(parseInt(hex, 16)));
        i += 4;
        continue;
      }
      if (next === '~') {
        emit('\u00a0');
        i += 2;
        continue;
      }
      if (next === '\n' || next === '\r') {
        endParagraph();
        i += 2;
        continue;
      }
      const m = /^\\([a-z]+)(-?\d+)? ?/i.exec(text.slice(i, i + 40));
      if (!m) {
        i += 2;
        continue;
      }
      const word = m[1];
      const arg = m[2] === undefined ? null : Number(m[2]);
      i += m[0].length;
      if (RTF_SKIP.has(word)) state.skip = true;
      else if (word === 'par' || word === 'sect' || word === 'row') endParagraph();
      else if (word === 'line') line += state.skip ? '' : '<br>';
      else if (word === 'tab' || word === 'cell') emit('\t');
      else if (word === 'b') state.bold = arg !== 0;
      else if (word === 'i') state.italic = arg !== 0;
      else if (word === 'ul') state.underline = arg !== 0;
      else if (word === 'ulnone') state.underline = false;
      else if (word === 'plain')
        Object.assign(state, { bold: false, italic: false, underline: false });
      else if (word === 'uc' && arg !== null) state.uc = arg;
      else if (word === 'u' && arg !== null) {
        emit(String.fromCharCode(arg < 0 ? arg + 65536 : arg));
        pendingSkip = state.uc;
      } else if (word === 'emdash') emit('—');
      else if (word === 'endash') emit('–');
      else if (word === 'bullet') emit('•');
      else if (word === 'lquote') emit('‘');
      else if (word === 'rquote') emit('’');
      else if (word === 'ldblquote') emit('“');
      else if (word === 'rdblquote') emit('”');
      continue;
    }
    if (c === '\n' || c === '\r') {
      i++;
      continue;
    }
    // A run of plain text up to the next control character.
    let j = i;
    while (j < text.length && !'\\{}\n\r'.includes(text[j])) j++;
    emit(text.slice(i, j));
    i = j;
  }
  if (line) endParagraph();
  const html = paragraphs
    .map((p) => p.replace(/\t+/g, ' ').trim())
    .filter((p, k, all) => p || (k > 0 && all[k - 1]))
    .map((p) => (p ? `<p>${p}</p>` : ''))
    .join('');
  return finishDoc({
    html: cleanImportedHtml(html),
    media: {},
    title: options.title ?? null,
    htmlToMarkdown: options.htmlToMarkdown,
  });
}

const CP1252: Record<number, string> = {
  0x80: '€',
  0x82: '‚',
  0x83: 'ƒ',
  0x84: '„',
  0x85: '…',
  0x86: '†',
  0x87: '‡',
  0x88: 'ˆ',
  0x89: '‰',
  0x8a: 'Š',
  0x8b: '‹',
  0x8c: 'Œ',
  0x8e: 'Ž',
  0x91: '‘',
  0x92: '’',
  0x93: '“',
  0x94: '”',
  0x95: '•',
  0x96: '–',
  0x97: '—',
  0x98: '˜',
  0x99: '™',
  0x9a: 'š',
  0x9b: '›',
  0x9c: 'œ',
  0x9e: 'ž',
  0x9f: 'Ÿ',
};

function cp1252(code: number): string {
  if (!Number.isFinite(code)) return '';
  return CP1252[code] ?? String.fromCharCode(code);
}
