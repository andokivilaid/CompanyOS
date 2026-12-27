/**
 * The WebView pages that open a spreadsheet, a deck, a zip and a SQLite file
 * from their bytes — web's `XlsxRenderer`, `PptxRenderer`, `ZipRenderer` and
 * `SqliteRenderer`, read-only. Each page loads one library from a CDN (pinned,
 * with its integrity hash), the way the DOCX page loads mammoth.js
 * (`file-preview-html`). SheetJS comes from its own CDN: cdnjs stops at 0.18.5,
 * which has known flaws for untrusted files (CVE-2023-30533, CVE-2024-22363).
 *
 * Nothing from the file is parsed as HTML: every cell, entry name and slide
 * text reaches the page through `textContent`, and a deck's pictures through
 * `blob:` URLs of raster types only. A file the library cannot read shows
 * "Failed to load …" in the page; the sheet's Download stays.
 */
import type { ScriptedPreviewType } from '@/lib/files/preview-type';
import { THEME } from '@/lib/utils/theme';

const CDN = 'https://cdnjs.cloudflare.com/ajax/libs/';
const SQLJS = `${CDN}sql.js/1.17.0/`;

/** Rows a sheet or a table shows; the page says when there are more. */
const MAX_ROWS = 1000;
/** Columns a sheet shows. */
const MAX_COLUMNS = 50;
/** Entries a zip lists, as on web (`MAX_ZIP_ENTRIES`). */
const MAX_ENTRIES = 2000;
/** A zip entry opens as text at or below this size. */
const MAX_ENTRY_TEXT_BYTES = 200 * 1024;

interface Page {
  /** What the file is, in "Failed to load the …". */
  noun: string;
  /** The library's global, present once its script has run. */
  global: string;
  script: { src: string; integrity: string };
  /** `async function render(data)`: draws `data` (a Uint8Array) into `app`. */
  render: string;
}

const XLSX_RENDER = `
async function render(data) {
  const book = XLSX.read(data, { type: 'array' });
  app.appendChild(tabs(book.SheetNames, (name, view) => {
    const sheet = book.Sheets[name];
    const end = XLSX.utils.decode_range(sheet['!ref'] || 'A1').e;
    // From A1, so the row numbers and column letters are the sheet's own.
    const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: '', blankrows: true, range: { s: { r: 0, c: 0 }, e: end } });
    if (!sheet['!ref'] || rows.length === 0) return view.appendChild(el('p', 'note', 'This sheet is empty.'));
    const width = Math.min(${MAX_COLUMNS}, end.c + 1);
    const shown = rows.slice(0, ${MAX_ROWS});
    const letters = Array.from({ length: width }, (_, c) => XLSX.utils.encode_col(c));
    view.appendChild(grid(['', ...letters], shown.map((row, r) => [r + 1, ...letters.map((_, c) => row[c] ?? '')])));
    if (rows.length > shown.length || end.c + 1 > width) {
      view.appendChild(el('p', 'note', 'Showing ' + shown.length + ' of ' + rows.length + ' rows and ' + width + ' of ' + (end.c + 1) + ' columns. Download the file for the rest.'));
    }
  }));
}`;

const ZIP_RENDER = `
function bytes(n) {
  return n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
}
async function render(data) {
  const zip = await JSZip.loadAsync(data);
  const files = [];
  zip.forEach((path, entry) => { if (!entry.dir) files.push(entry); });
  files.sort((a, b) => a.name.localeCompare(b.name));
  // jszip's record of the stored uncompressed size, as web reads it.
  const size = (entry) => (entry._data && entry._data.uncompressedSize) || 0;
  const list = el('div');
  const open = el('div');
  list.appendChild(el('p', 'note', files.length + (files.length === 1 ? ' file · ' : ' files · ') + bytes(files.reduce((n, f) => n + size(f), 0))));
  for (const entry of files.slice(0, ${MAX_ENTRIES})) {
    const row = el('button', 'row');
    row.appendChild(el('span', 'name', entry.name.replace(/^\\/+/, '')));
    row.appendChild(el('span', 'size', bytes(size(entry))));
    row.onclick = async () => {
      open.replaceChildren();
      const back = el('button', 'back', '‹ All files');
      back.onclick = () => { open.replaceChildren(); list.style.display = ''; };
      open.appendChild(back);
      open.appendChild(el('p', 'title', entry.name));
      list.style.display = 'none';
      if (size(entry) > ${MAX_ENTRY_TEXT_BYTES}) return open.appendChild(el('p', 'note', 'This file is too large to preview. Download the archive to open it.'));
      try {
        const content = await entry.async('uint8array');
        if (content.subarray(0, 8000).includes(0)) return open.appendChild(el('p', 'note', 'This file is not text. Download the archive to open it.'));
        open.appendChild(el('pre', 'text', new TextDecoder().decode(content)));
      } catch (err) {
        open.appendChild(el('p', 'note', 'This file could not be read: ' + ((err && err.message) || err)));
      }
    };
    list.appendChild(row);
  }
  if (files.length > ${MAX_ENTRIES}) list.appendChild(el('p', 'note', 'Showing ${MAX_ENTRIES} of ' + files.length + ' files. Download the archive for the rest.'));
  app.appendChild(list);
  app.appendChild(open);
}`;

const SQLITE_RENDER = `
async function render(data) {
  const SQL = await initSqlJs({ locateFile: (file) => '${SQLJS}' + file });
  const db = new SQL.Database(data);
  const found = db.exec("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name");
  const names = found.length ? found[0].values.map((row) => row[0]) : [];
  if (names.length === 0) return app.appendChild(el('p', 'note', 'This database has no tables.'));
  const cell = (value) => value === null ? 'NULL' : value instanceof Uint8Array ? '<' + value.length + ' bytes>' : value;
  app.appendChild(tabs(names, (name, view) => {
    const table = '"' + String(name).replace(/"/g, '""') + '"';
    const total = db.exec('SELECT COUNT(*) FROM ' + table)[0].values[0][0];
    const page = db.exec('SELECT * FROM ' + table + ' LIMIT ${MAX_ROWS}')[0];
    view.appendChild(el('p', 'note', total + (total === 1 ? ' row' : ' rows')));
    if (!page) return;
    view.appendChild(grid(page.columns, page.values.map((row) => row.map(cell))));
    if (total > page.values.length) view.appendChild(el('p', 'note', 'Showing the first ' + page.values.length + ' rows. Download the file for the rest.'));
  }));
}`;

/**
 * A deck: every slide at its size, with its text boxes, pictures, tables and
 * solid fills where the slide (or its layout) puts them. Theme colors and
 * fonts, gradients, charts and SmartArt are not drawn; the page says when a
 * slide has a chart or a diagram.
 */
const PPTX_RENDER = `
const NS_P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const NS_A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PICTURES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp' };
const kids = (node, ns, name) => node ? Array.from(node.children).filter((c) => c.namespaceURI === ns && c.localName === name) : [];
const kid = (node, ns, name) => kids(node, ns, name)[0] || null;
const below = (node, ns, name) => node ? Array.from(node.getElementsByTagNameNS(ns, name)) : [];
const color = (fill) => { const rgb = kid(fill, NS_A, 'srgbClr'); return rgb ? '#' + rgb.getAttribute('val') : null; };
async function xml(zip, path) {
  const file = zip.file(path);
  return file ? new DOMParser().parseFromString(await file.async('string'), 'application/xml') : null;
}
function resolve(from, target) {
  if (target.startsWith('/')) return target.slice(1);
  const parts = from.split('/').slice(0, -1);
  for (const part of target.split('/')) part === '..' ? parts.pop() : part !== '.' && parts.push(part);
  return parts.join('/');
}
async function rels(zip, path) {
  const doc = await xml(zip, path.replace(/([^/]+)$/, '_rels/$1.rels'));
  const out = {};
  for (const rel of doc ? Array.from(doc.getElementsByTagName('Relationship')) : []) {
    out[rel.getAttribute('Id')] = { path: resolve(path, rel.getAttribute('Target') || ''), type: rel.getAttribute('Type') || '' };
  }
  return out;
}
const linked = (map, kind) => Object.values(map).find((rel) => rel.type.endsWith('/' + kind));
function box(shape) {
  const xfrm = kid(shape, NS_P, 'xfrm') || below(kid(shape, NS_P, 'spPr') || kid(shape, NS_P, 'grpSpPr'), NS_A, 'xfrm')[0];
  const off = kid(xfrm, NS_A, 'off');
  const ext = kid(xfrm, NS_A, 'ext');
  return off && ext ? { x: +off.getAttribute('x'), y: +off.getAttribute('y'), w: +ext.getAttribute('cx'), h: +ext.getAttribute('cy') } : null;
}
const placeholder = (shape) => below(shape, NS_P, 'ph')[0] || null;
/** Where a layout or master puts its placeholders, by idx and by type. */
function placeholders(doc) {
  const out = {};
  for (const shape of below(doc, NS_P, 'sp')) {
    const ph = placeholder(shape);
    const at = box(shape);
    if (!ph || !at) continue;
    if (ph.getAttribute('idx')) out['idx:' + ph.getAttribute('idx')] = at;
    out['type:' + (ph.getAttribute('type') || 'body')] = out['type:' + (ph.getAttribute('type') || 'body')] || at;
  }
  return out;
}
function paragraphs(body, title) {
  const out = el('div', 'text');
  for (const p of kids(body, NS_A, 'p')) {
    const line = el('p');
    const props = kid(p, NS_A, 'pPr');
    const align = props && props.getAttribute('algn');
    if (align) line.style.textAlign = { ctr: 'center', r: 'right', just: 'justify' }[align] || 'left';
    const bullet = kid(props, NS_A, 'buChar');
    if (bullet) line.appendChild(el('span', null, bullet.getAttribute('char') + ' '));
    for (const run of Array.from(p.children)) {
      if (run.localName === 'br') { line.appendChild(el('br')); continue; }
      if (run.localName !== 'r' && run.localName !== 'fld') continue;
      const span = el('span', null, below(run, NS_A, 't').map((t) => t.textContent).join(''));
      const style = kid(run, NS_A, 'rPr');
      const size = style && style.getAttribute('sz');
      span.style.fontSize = 'calc(var(--pt) * ' + (size ? size / 100 : title ? 40 : 24) + ')';
      if ((style && style.getAttribute('b') === '1') || title) span.style.fontWeight = '600';
      if (style && style.getAttribute('i') === '1') span.style.fontStyle = 'italic';
      const fill = color(kid(style, NS_A, 'solidFill'));
      if (fill) span.style.color = fill;
      line.appendChild(span);
    }
    if (!line.childNodes.length) line.appendChild(el('br'));
    out.appendChild(line);
  }
  return out;
}
async function render(data) {
  const zip = await JSZip.loadAsync(data);
  const deck = await xml(zip, 'ppt/presentation.xml');
  if (!deck) throw new Error('not a PowerPoint deck');
  const deckRels = await rels(zip, 'ppt/presentation.xml');
  const size = below(deck, NS_P, 'sldSz')[0];
  const W = size ? +size.getAttribute('cx') : 12192000;
  const H = size ? +size.getAttribute('cy') : 6858000;
  const ids = below(deck, NS_P, 'sldId').map((id) => id.getAttributeNS(NS_R, 'id'));
  const slides = ids.map((id) => deckRels[id]).filter(Boolean);
  if (slides.length === 0) return app.appendChild(el('p', 'note', 'This deck has no slides.'));
  const stages = [];
  let undrawn = 0;
  for (let i = 0; i < slides.length; i++) {
    const path = slides[i].path;
    const doc = await xml(zip, path);
    if (!doc) continue;
    const slideRels = await rels(zip, path);
    const layoutRel = linked(slideRels, 'slideLayout');
    const layout = layoutRel ? await xml(zip, layoutRel.path) : null;
    const masterRel = layoutRel ? linked(await rels(zip, layoutRel.path), 'slideMaster') : null;
    const inherited = Object.assign({}, masterRel ? placeholders(await xml(zip, masterRel.path)) : {}, layout ? placeholders(layout) : {});
    app.appendChild(el('p', 'note', 'Slide ' + (i + 1) + ' of ' + slides.length));
    const frame = el('div', 'slide');
    frame.style.paddingTop = (H / W) * 100 + '%';
    const background = below(kid(doc.documentElement, NS_P, 'cSld'), NS_P, 'bg')[0];
    frame.style.background = color(below(background, NS_A, 'solidFill')[0]) || '#ffffff';
    stages.push(frame);
    // A group's children sit in its own coordinate space, mapped onto the group's box.
    const draw = async (tree, map) => {
      for (const shape of Array.from(tree.children)) {
        if (shape.localName === 'grpSp') {
          const xfrm = below(kid(shape, NS_P, 'grpSpPr'), NS_A, 'xfrm')[0];
          const at = box(shape);
          const off = kid(xfrm, NS_A, 'chOff');
          const ext = kid(xfrm, NS_A, 'chExt');
          if (!at || !off || !ext) { await draw(shape, map); continue; }
          const sx = at.w / (+ext.getAttribute('cx') || 1);
          const sy = at.h / (+ext.getAttribute('cy') || 1);
          const cx = +off.getAttribute('x');
          const cy = +off.getAttribute('y');
          await draw(shape, (b) => map({ x: at.x + (b.x - cx) * sx, y: at.y + (b.y - cy) * sy, w: b.w * sx, h: b.h * sy }));
          continue;
        }
        if (!['sp', 'pic', 'graphicFrame'].includes(shape.localName)) continue;
        const ph = placeholder(shape);
        const type = ph ? ph.getAttribute('type') || 'body' : null;
        const at = box(shape) || (ph && (inherited['idx:' + ph.getAttribute('idx')] || inherited['type:' + type]));
        if (!at) continue;
        const b = map(at);
        const node = el('div', 'shape');
        node.style.left = (b.x / W) * 100 + '%';
        node.style.top = (b.y / H) * 100 + '%';
        node.style.width = (b.w / W) * 100 + '%';
        node.style.height = (b.h / H) * 100 + '%';
        if (shape.localName === 'sp') {
          const fill = color(kid(kid(shape, NS_P, 'spPr'), NS_A, 'solidFill'));
          if (fill) node.style.background = fill;
          const body = kid(shape, NS_P, 'txBody');
          if (body) node.appendChild(paragraphs(body, type === 'title' || type === 'ctrTitle'));
        } else if (shape.localName === 'pic') {
          const blip = below(shape, NS_A, 'blip')[0];
          const rel = blip && slideRels[blip.getAttributeNS(NS_R, 'embed')];
          const kind = rel && PICTURES[rel.path.split('.').pop().toLowerCase()];
          const file = kind && zip.file(rel.path);
          if (!file) continue;
          const img = el('img');
          img.src = URL.createObjectURL(new Blob([await file.async('uint8array')], { type: kind }));
          node.appendChild(img);
        } else {
          const tbl = below(shape, NS_A, 'tbl')[0];
          if (!tbl) { undrawn++; continue; }
          const table = el('table');
          for (const tr of kids(tbl, NS_A, 'tr')) {
            const row = el('tr');
            for (const tc of kids(tr, NS_A, 'tc')) {
              const td = el('td');
              td.appendChild(paragraphs(kid(tc, NS_A, 'txBody'), false));
              row.appendChild(td);
            }
            table.appendChild(row);
          }
          node.appendChild(table);
        }
        frame.appendChild(node);
      }
    };
    await draw(below(doc, NS_P, 'spTree')[0] || doc.documentElement, (b) => b);
    app.appendChild(frame);
  }
  if (undrawn) app.appendChild(el('p', 'note', 'Charts and diagrams are not drawn here. Download the file to see them.'));
  // One slide point in CSS pixels, from the drawn width: text keeps its size relative to the slide.
  const fit = () => stages.forEach((frame) => frame.style.setProperty('--pt', frame.clientWidth / (W / 12700) + 'px'));
  fit();
  window.addEventListener('resize', fit);
}`;

/** The deck and the zip page both read the file with JSZip. */
const JSZIP = {
  src: `${CDN}jszip/3.10.2/jszip.min.js`,
  integrity: 'sha384-DdGlNq+wVXAn83gXqwyeFHB7iyXy6L0rLrNzgDmhKWPjiJLg9vj6qosYmZmkMfQ+',
};

const PAGES: Record<ScriptedPreviewType, Page> = {
  xlsx: {
    noun: 'spreadsheet',
    global: 'XLSX',
    script: {
      src: 'https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js',
      integrity: 'sha384-EnyY0/GSHQGSxSgMwaIPzSESbqoOLSexfnSMN2AP+39Ckmn92stwABZynq1JyzdT',
    },
    render: XLSX_RENDER,
  },
  pptx: {
    noun: 'presentation',
    global: 'JSZip',
    script: JSZIP,
    render: PPTX_RENDER,
  },
  zip: {
    noun: 'archive',
    global: 'JSZip',
    script: JSZIP,
    render: ZIP_RENDER,
  },
  sqlite: {
    noun: 'database',
    global: 'initSqlJs',
    script: {
      src: `${SQLJS}sql-wasm.js`,
      integrity: 'sha384-o9sSRwR4Uvda2Zu4YdRBgsSybZmTPOsq8vagmU5DPs+UOjuqhOnaUwUfH0sTimHM',
    },
    render: SQLITE_RENDER,
  },
};

/** The page for one file: `base64Data` is the file's bytes, from its data URL. */
export function generateScriptedPreviewHtml(
  previewType: ScriptedPreviewType,
  base64Data: string,
  isDark: boolean,
): string {
  const page = PAGES[previewType];
  const theme = isDark ? THEME.dark : THEME.light;

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=3.0, user-scalable=yes">
  <script src="${page.script.src}" integrity="${page.script.integrity}" crossorigin="anonymous"></script>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    html, body {
      background: ${theme.background};
      color: ${theme.foreground};
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
      font-size: 14px;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }
    #loading, #error { padding: 32px 20px; text-align: center; }
    #error { color: ${theme.destructive}; display: none; }
    .failed { color: ${theme.destructive}; font-size: 13px; margin: 8px 0; }
    #app { padding: 12px; }
    .note { color: ${theme.mutedForeground}; font-size: 13px; margin: 8px 0; }
    .title { font-weight: 600; margin: 8px 0; word-break: break-all; }
    .tabs { display: flex; gap: 6px; overflow-x: auto; padding-bottom: 8px; }
    .tabs button, .back {
      flex: none; border: 1px solid ${theme.border}; border-radius: 999px; padding: 6px 12px;
      background: none; color: inherit; font: inherit;
    }
    .tabs button[aria-selected="true"] { background: ${theme.muted}; font-weight: 600; }
    .grid { overflow: auto; border: 1px solid ${theme.border}; border-radius: 8px; }
    .grid table { border-collapse: collapse; font-size: 13px; }
    .grid th, .grid td {
      border: 1px solid ${theme.border}; padding: 6px 10px; text-align: left;
      white-space: nowrap; max-width: 320px; overflow: hidden; text-overflow: ellipsis;
    }
    .grid th { background: ${theme.muted}; font-weight: 600; position: sticky; top: 0; }
    .row {
      display: flex; width: 100%; gap: 12px; padding: 10px 4px; border: none;
      border-bottom: 1px solid ${theme.border}; background: none; color: inherit; font: inherit; text-align: left;
    }
    .row .name { flex: 1; word-break: break-all; }
    .row .size { color: ${theme.mutedForeground}; flex: none; }
    .text { white-space: pre-wrap; word-break: break-word; font-family: ui-monospace, Menlo, monospace; font-size: 12px; }
    .slide { position: relative; overflow: hidden; border: 1px solid ${theme.border}; border-radius: 8px; color: #000; --pt: 1px; }
    .shape { position: absolute; overflow: visible; }
    .shape .text { font-family: inherit; font-size: inherit; white-space: normal; line-height: 1.2; }
    .shape img { width: 100%; height: 100%; object-fit: fill; display: block; }
    .shape table { border-collapse: collapse; width: 100%; height: 100%; }
    .shape td { border: 1px solid #999; padding: 2px 4px; vertical-align: top; }
  </style>
</head>
<body>
  <div id="loading">Loading ${page.noun}...</div>
  <div id="error"></div>
  <div id="app"></div>
  <script>
    const app = document.getElementById('app');
    function el(tag, className, text) {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = String(text);
      return node;
    }
    function grid(head, rows) {
      const wrap = el('div', 'grid');
      const table = el('table');
      const top = el('tr');
      head.forEach((name) => top.appendChild(el('th', null, name)));
      table.appendChild(top);
      for (const row of rows) {
        const tr = el('tr');
        row.forEach((value) => tr.appendChild(el('td', null, value)));
        table.appendChild(tr);
      }
      wrap.appendChild(table);
      return wrap;
    }
    /**
     * One button per name above one panel; the first is selected.
     * draw(name, panel) fills the empty panel. A sheet or table that fails
     * to read shows its failure in the panel, and the other tabs still open.
     */
    function tabs(names, draw) {
      const wrap = el('div');
      const bar = el('div', 'tabs');
      const panel = el('div');
      const select = (button, name) => {
        buttons.forEach((b) => b.setAttribute('aria-selected', String(b === button)));
        panel.replaceChildren();
        try {
          draw(name, panel);
        } catch (err) {
          console.error('tab render error:', err);
          panel.replaceChildren(el('p', 'failed', 'Failed to open ' + name + ': ' + ((err && err.message) || err)));
        }
      };
      const buttons = names.map((name) => {
        const button = el('button', null, name);
        button.setAttribute('role', 'tab');
        button.onclick = () => select(button, name);
        bar.appendChild(button);
        return button;
      });
      if (buttons[0]) select(buttons[0], names[0]);
      wrap.appendChild(bar);
      wrap.appendChild(panel);
      return wrap;
    }
    function fail(message) {
      document.getElementById('loading').style.display = 'none';
      const error = document.getElementById('error');
      error.style.display = 'block';
      error.textContent = message;
    }
    ${page.render}
    async function start() {
      try {
        const binary = atob('${base64Data}');
        const data = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) data[i] = binary.charCodeAt(i);
        await render(data);
        document.getElementById('loading').style.display = 'none';
      } catch (err) {
        console.error('${page.noun} render error:', err);
        fail('Failed to load the ${page.noun}: ' + ((err && err.message) || err));
      }
    }
    if (typeof ${page.global} !== 'undefined') start();
    else window.onload = () => (typeof ${page.global} !== 'undefined' ? start() : fail('Failed to load the ${page.noun} library'));
  </script>
</body>
</html>`;
}
