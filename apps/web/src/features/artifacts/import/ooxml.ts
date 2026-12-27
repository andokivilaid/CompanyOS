/**
 * A small XML reader for Office Open XML parts (PowerPoint, Word). Framework-free, so the
 * importers run the same in the browser and under Bun.
 *
 * Element names are normalized to the usual prefixes (`a:`, `p:`, `r:`, `w:`…) from their
 * namespace URI, so a file written with other prefixes reads the same. Attribute names keep
 * their prefix, normalized the same way (`r:embed`). Entities and character references are
 * decoded; comments, processing instructions and the doctype are skipped.
 */

/** One element: its normalized name, attributes, child elements, and text in document order. */
export interface XNode {
  name: string;
  attrs: Record<string, string>;
  children: XNode[];
  /** Direct text content (concatenated). Only text-holding elements (`a:t`, `w:t`) need it. */
  text: string;
  /** Text and child elements in document order, for mixed content (an ODF paragraph). */
  parts?: Array<XNode | string>;
}

const NS_PREFIX: Record<string, string> = {
  'http://schemas.openxmlformats.org/drawingml/2006/main': 'a',
  'http://schemas.openxmlformats.org/presentationml/2006/main': 'p',
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships': 'r',
  'http://schemas.openxmlformats.org/package/2006/relationships': 'rel',
  'http://schemas.openxmlformats.org/wordprocessingml/2006/main': 'w',
  'http://schemas.openxmlformats.org/drawingml/2006/picture': 'pic',
  'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing': 'wp',
  'http://schemas.openxmlformats.org/drawingml/2006/chart': 'c',
  'http://schemas.openxmlformats.org/markup-compatibility/2006': 'mc',
  'http://schemas.microsoft.com/office/powerpoint/2010/main': 'p14',
  'urn:oasis:names:tc:opendocument:xmlns:office:1.0': 'office',
  'urn:oasis:names:tc:opendocument:xmlns:text:1.0': 'text',
  'urn:oasis:names:tc:opendocument:xmlns:table:1.0': 'table',
  'urn:oasis:names:tc:opendocument:xmlns:drawing:1.0': 'draw',
  'urn:oasis:names:tc:opendocument:xmlns:style:1.0': 'style',
  'urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0': 'fo',
  'http://www.w3.org/1999/xlink': 'xlink',
};

const ENTITY: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, ref: string) => {
    if (ref[0] === '#') {
      const code =
        ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : whole;
    }
    return ENTITY[ref] ?? whole;
  });
}

const ATTR = /([^\s=/]+)\s*=\s*("([^"]*)"|'([^']*)')/g;

/** Parse an XML document. Returns the root element; throws on text that is not XML. */
export function parseXml(xml: string): XNode {
  const root: XNode = { name: '#document', attrs: {}, children: [], text: '' };
  const stack: XNode[] = [root];
  // Each open element's namespace map (prefix → URI), inherited from its parent.
  const scopes: Array<Map<string, string>> = [new Map()];
  let i = 0;
  const len = xml.length;
  while (i < len) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) {
      appendText(stack[stack.length - 1], xml.slice(i));
      break;
    }
    if (lt > i) appendText(stack[stack.length - 1], xml.slice(i, lt));
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      i = end < 0 ? len : end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      const raw = xml.slice(lt + 9, end < 0 ? len : end);
      const holder = stack[stack.length - 1];
      holder.text += raw;
      (holder.parts ??= []).push(raw);
      i = end < 0 ? len : end + 3;
      continue;
    }
    if (xml[lt + 1] === '?' || xml[lt + 1] === '!') {
      const end = xml.indexOf('>', lt + 2);
      i = end < 0 ? len : end + 1;
      continue;
    }
    const gt = tagEnd(xml, lt + 1);
    if (gt < 0) throw new Error('Unclosed tag');
    if (xml[lt + 1] === '/') {
      if (stack.length > 1) {
        stack.pop();
        scopes.pop();
      }
      i = gt + 1;
      continue;
    }
    const selfClosing = xml[gt - 1] === '/';
    const body = xml.slice(lt + 1, selfClosing ? gt - 1 : gt);
    const space = body.search(/[\s]/);
    const rawName = space < 0 ? body : body.slice(0, space);
    const rawAttrs: Array<[string, string]> = [];
    if (space >= 0) {
      ATTR.lastIndex = 0;
      const rest = body.slice(space);
      let m: RegExpExecArray | null;
      while ((m = ATTR.exec(rest))) rawAttrs.push([m[1], decodeEntities(m[3] ?? m[4] ?? '')]);
    }
    const scope = new Map(scopes[scopes.length - 1]);
    for (const [k, v] of rawAttrs) {
      if (k === 'xmlns') scope.set('', v);
      else if (k.startsWith('xmlns:')) scope.set(k.slice(6), v);
    }
    const attrs: Record<string, string> = {};
    for (const [k, v] of rawAttrs) {
      if (k === 'xmlns' || k.startsWith('xmlns:')) continue;
      attrs[normalizeName(k, scope, false)] = v;
    }
    const node: XNode = {
      name: normalizeName(rawName, scope, true),
      attrs,
      children: [],
      text: '',
    };
    const parent = stack[stack.length - 1];
    parent.children.push(node);
    (parent.parts ??= []).push(node);
    if (!selfClosing) {
      stack.push(node);
      scopes.push(scope);
    }
    i = gt + 1;
  }
  const top = root.children[0];
  if (!top) throw new Error('Not XML');
  return top;
}

/** The index of the `>` that closes the tag opened before `from`, skipping quoted values. */
function tagEnd(xml: string, from: number): number {
  let quote = '';
  for (let j = from; j < xml.length; j++) {
    const c = xml[j];
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '>') return j;
  }
  return -1;
}

function appendText(node: XNode, raw: string) {
  if (node.name === '#document') return;
  const text = decodeEntities(raw);
  node.text += text;
  (node.parts ??= []).push(text);
}

function normalizeName(raw: string, scope: Map<string, string>, isElement: boolean): string {
  const colon = raw.indexOf(':');
  const prefix = colon < 0 ? '' : raw.slice(0, colon);
  const local = colon < 0 ? raw : raw.slice(colon + 1);
  // An unprefixed attribute has no namespace.
  if (!prefix && !isElement) return local;
  const uri = scope.get(prefix);
  const known = uri ? NS_PREFIX[uri] : undefined;
  if (known) return `${known}:${local}`;
  return prefix ? `${prefix}:${local}` : local;
}

// ── Queries ─────────────────────────────────────────────────────────────────

/** The first direct child named `name`. */
export function child(node: XNode | null | undefined, name: string): XNode | null {
  if (!node) return null;
  for (const c of node.children) if (c.name === name) return c;
  return null;
}

/** Every direct child named `name` (or every child, with no name). */
export function children(node: XNode | null | undefined, name?: string): XNode[] {
  if (!node) return [];
  return name ? node.children.filter((c) => c.name === name) : node.children;
}

/** A path of direct children: `path(sp, 'p:spPr', 'a:xfrm', 'a:off')`. */
export function path(node: XNode | null | undefined, ...names: string[]): XNode | null {
  let at: XNode | null | undefined = node;
  for (const name of names) {
    at = child(at, name);
    if (!at) return null;
  }
  return at ?? null;
}

/** The first descendant named `name`, depth first. */
export function find(node: XNode | null | undefined, name: string): XNode | null {
  if (!node) return null;
  for (const c of node.children) {
    if (c.name === name) return c;
    const deep = find(c, name);
    if (deep) return deep;
  }
  return null;
}

/** Every descendant named `name`, in document order. */
export function findAll(node: XNode | null | undefined, name: string, out: XNode[] = []): XNode[] {
  if (!node) return out;
  for (const c of node.children) {
    if (c.name === name) out.push(c);
    findAll(c, name, out);
  }
  return out;
}

/** All text under the node, in document order. */
export function textOf(node: XNode | null | undefined): string {
  if (!node) return '';
  return node.text + node.children.map(textOf).join('');
}

export function attrNum(node: XNode | null | undefined, name: string): number | null {
  const raw = node?.attrs[name];
  if (raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

// ── Package relationships ───────────────────────────────────────────────────

export interface Relationship {
  id: string;
  type: string;
  /** The target resolved against the part's folder (`ppt/media/image1.png`), or the raw URL when external. */
  target: string;
  external: boolean;
}

/** The `_rels/<name>.rels` path of a part: `ppt/slides/slide1.xml` → `ppt/slides/_rels/slide1.xml.rels`. */
export function relsPath(partPath: string): string {
  const slash = partPath.lastIndexOf('/');
  return `${partPath.slice(0, slash + 1)}_rels/${partPath.slice(slash + 1)}.rels`;
}

/** Resolve `../media/x.png` against the folder of `partPath`. */
export function resolvePart(partPath: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1);
  const parts = partPath.split('/').slice(0, -1);
  for (const seg of target.split('/')) {
    if (seg === '..') parts.pop();
    else if (seg && seg !== '.') parts.push(seg);
  }
  return parts.join('/');
}

/** Parse a `.rels` part into relationships keyed by id. */
export function parseRels(xml: string | null, partPath: string): Map<string, Relationship> {
  const out = new Map<string, Relationship>();
  if (!xml) return out;
  let root: XNode;
  try {
    root = parseXml(xml);
  } catch {
    return out;
  }
  for (const rel of root.children) {
    const id = rel.attrs.Id;
    const target = rel.attrs.Target ?? '';
    if (!id) continue;
    const external = rel.attrs.TargetMode === 'External';
    out.set(id, {
      id,
      type: rel.attrs.Type ?? '',
      target: external ? target : resolvePart(partPath, target),
      external,
    });
  }
  return out;
}

/** The relationship type's last segment: `…/relationships/slideLayout` → `slideLayout`. */
export const relKind = (rel: Relationship) => rel.type.slice(rel.type.lastIndexOf('/') + 1);
