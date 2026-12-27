/**
 * A PowerPoint file (.pptx, and a Google Slides export) → an editable Kortix deck
 * (`kortix-deck` v1, `deck/deck-template.ts`). Framework-free: JSZip and the OOXML reader, so it
 * runs the same in the browser and under Bun.
 *
 * Every slide becomes one `<section class="slide">` at 1920 × 1080. Each shape, text box,
 * picture, table and connector becomes one absolute element with a `data-el`, so a person
 * selects, moves and edits it in the deck editor as if they had drawn it there:
 *
 * - a filled or outlined shape → an inline SVG shape (`data-kind="shape"`), and its text → a text
 *   element over it at the same box;
 * - a text box → `<div data-kind="text">` holding its paragraphs, with the sizes, colors, fonts,
 *   alignment, spacing and bullets the file sets, inherited from the layout, the master and the
 *   theme as PowerPoint inherits them;
 * - a picture → `<div class="media" data-kind="image">` holding an `<img>` from `assets/`;
 * - a table → `<table class="data">`;
 * - a group → its members, each placed on the slide (the editor's groups are its own).
 *
 * The master's and the layout's own shapes (a logo, a bar) are drawn on each slide that shows
 * them, below the slide's shapes. Speaker notes become `<aside class="notes">`; a hidden slide
 * gets `data-skip`. Charts, SmartArt, video and embedded objects are not drawn as such: a
 * chart's picture fallback is used when the file has one, and `warnings` counts what was left out.
 * A slide that is not 16:9 is scaled to fit and centered.
 */
import JSZip from 'jszip';

import { assetPath, sha8, slugName } from '../deck/deck-assets';
import { newId } from '../deck/deck-ids';
import { DECK_THEME_CSS } from '../deck/deck-template';
import {
  colorChild,
  fillCss,
  fillOf,
  parseColorMap,
  parseTheme,
  resolveColor,
  type ColorContext,
  type ColorMap,
  type Theme,
} from './drawingml';
import {
  attrNum,
  child,
  children,
  find,
  findAll,
  parseRels,
  parseXml,
  path,
  relKind,
  relsPath,
  type Relationship,
  type XNode,
} from './ooxml';

const SLIDE_W = 1920;
const SLIDE_H = 1080;
const EMU_PER_PT = 12700;

export interface DeckImport {
  title: string;
  /** The deck: `index.html`. */
  html: string;
  /** `assets/<file>` → bytes, every picture the deck points at. */
  assets: Record<string, Uint8Array>;
  slideCount: number;
  /** What could not be drawn, counted: `{ chart: 2, smartArt: 1 }`. */
  skipped: Record<string, number>;
}

export interface PptxImportOptions {
  /** The deck title when the file has none in its properties (a file name, a Google title). */
  title?: string;
}

/** A part of the package, read once. */
interface Part {
  path: string;
  xml: XNode;
  rels: Map<string, Relationship>;
}

/** A placeholder's identity: `p:ph` `type` and `idx`. */
interface PlaceholderKey {
  type: string;
  idx: string | null;
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
  rot: number;
  flipH: boolean;
  flipV: boolean;
}

/** EMU (in the shape's coordinate space) → slide px. Groups nest these. */
interface Transform {
  sx: number;
  sy: number;
  dx: number;
  dy: number;
}

/** The text defaults one level of a list style gives (`a:lvl1pPr` …). */
interface LevelStyle {
  pPr: XNode | null;
  rPr: XNode | null;
}

/** The chain of list styles a shape's text inherits, nearest first. */
type StyleChain = Array<XNode | null>;

interface Context {
  zip: JSZip;
  theme: Theme;
  map: ColorMap;
  /** Font sizes: px per point. */
  pxPerPt: number;
  /** `#deck-theme` fonts in use, for the stylesheet links. */
  fonts: Set<string>;
  assets: Record<string, Uint8Array>;
  /** media path → asset path, so a picture used twice is stored once. */
  media: Map<string, string>;
  skipped: Record<string, number>;
  /** Default text style of the presentation (`p:defaultTextStyle`). */
  defaultText: XNode | null;
  ids: Set<string>;
  /** The relationships of the part being drawn: hyperlink targets. */
  rels: Map<string, Relationship>;
}

const skip = (ctx: Context, what: string) => {
  ctx.skipped[what] = (ctx.skipped[what] ?? 0) + 1;
};

function id(ctx: Context): string {
  let next = newId();
  while (ctx.ids.has(next)) next = newId();
  ctx.ids.add(next);
  return next;
}

async function readPart(zip: JSZip, partPath: string): Promise<Part | null> {
  const file = zip.file(partPath);
  if (!file) return null;
  const text = await file.async('string');
  let xml: XNode;
  try {
    xml = parseXml(text);
  } catch {
    return null;
  }
  const relsFile = zip.file(relsPath(partPath));
  const rels = parseRels(relsFile ? await relsFile.async('string') : null, partPath);
  return { path: partPath, xml, rels };
}

function relOfKind(part: Part | null, kind: string): Relationship | null {
  if (!part) return null;
  for (const rel of part.rels.values()) if (relKind(rel) === kind) return rel;
  return null;
}

/** Thrown for a file that is not a PowerPoint deck. */
export class NotAPresentationError extends Error {
  constructor() {
    super('Not a PowerPoint presentation');
  }
}

export async function pptxToDeck(
  bytes: ArrayBuffer | Uint8Array,
  options: PptxImportOptions = {},
): Promise<DeckImport> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch {
    throw new NotAPresentationError();
  }
  const presentation = await readPart(zip, 'ppt/presentation.xml');
  if (!presentation) throw new NotAPresentationError();

  const size = child(presentation.xml, 'p:sldSz');
  const cx = attrNum(size, 'cx') || 9144000;
  const cy = attrNum(size, 'cy') || 6858000;
  // Fit the slide inside 1920 × 1080 and center it: a 4:3 deck gets side margins.
  const scale = Math.min(SLIDE_W / cx, SLIDE_H / cy);
  const base: Transform = {
    sx: scale,
    sy: scale,
    dx: (SLIDE_W - cx * scale) / 2,
    dy: (SLIDE_H - cy * scale) / 2,
  };

  const slideRels = children(path(presentation.xml, 'p:sldIdLst'), 'p:sldId')
    .map((s) => presentation.rels.get(s.attrs['r:id'] ?? ''))
    .filter((rel): rel is Relationship => !!rel && !rel.external);

  const parts = new Map<string, Part | null>();
  const cached = async (partPath: string) => {
    if (!parts.has(partPath)) parts.set(partPath, await readPart(zip, partPath));
    return parts.get(partPath) ?? null;
  };

  // The theme and color map of the first master: every slide of a usual deck shares them.
  const firstSlide = slideRels[0] ? await cached(slideRels[0].target) : null;
  const firstLayout = firstSlide
    ? await cached(relOfKind(firstSlide, 'slideLayout')?.target ?? '')
    : null;
  const firstMaster = firstLayout
    ? await cached(relOfKind(firstLayout, 'slideMaster')?.target ?? '')
    : null;
  const themePart = firstMaster
    ? await cached(relOfKind(firstMaster, 'theme')?.target ?? '')
    : null;
  const theme = parseTheme(themePart?.xml ?? null);
  const ctx: Context = {
    zip,
    theme,
    map: parseColorMap(child(firstMaster?.xml, 'p:clrMap')),
    pxPerPt: EMU_PER_PT * scale,
    fonts: new Set(),
    assets: {},
    media: new Map(),
    skipped: {},
    defaultText: child(presentation.xml, 'p:defaultTextStyle'),
    ids: new Set(),
    rels: new Map(),
  };

  const sections: string[] = [];
  let firstId: string | null = null;
  for (const [index, rel] of slideRels.entries()) {
    const slide = await cached(rel.target);
    if (!slide) continue;
    const layout = await cached(relOfKind(slide, 'slideLayout')?.target ?? '');
    const master = layout ? await cached(relOfKind(layout, 'slideMaster')?.target ?? '') : null;
    const notes = await cached(relOfKind(slide, 'notesSlide')?.target ?? '');
    const section = await renderSlide(ctx, { slide, layout, master, notes, base, index });
    if (!firstId) firstId = section.id;
    sections.push(section.html);
  }

  const title = (await documentTitle(zip)) || options.title?.trim() || 'Imported deck';
  const html = deckHtml({ title, sections, thumbnail: firstId, ctx });
  return { title, html, assets: ctx.assets, slideCount: sections.length, skipped: ctx.skipped };
}

async function documentTitle(zip: JSZip): Promise<string | null> {
  const core = zip.file('docProps/core.xml');
  if (!core) return null;
  try {
    const xml = parseXml(await core.async('string'));
    const node = xml.children.find((c) => c.name.endsWith(':title') || c.name === 'title');
    const text = node?.text.trim();
    return text || null;
  } catch {
    return null;
  }
}

// ── Slides ──────────────────────────────────────────────────────────────────

interface SlideParts {
  slide: Part;
  layout: Part | null;
  master: Part | null;
  notes: Part | null;
  base: Transform;
  index: number;
}

async function renderSlide(ctx: Context, parts: SlideParts): Promise<{ id: string; html: string }> {
  const { slide, layout, master } = parts;
  const slideId = id(ctx);
  const colorCtx: ColorContext = { theme: ctx.theme, map: ctx.map };
  const background = slideBackground(ctx, [slide, layout, master], colorCtx);
  const out: string[] = [];
  if (background.image) out.push(await backgroundImage(ctx, background.image));

  // The master's and the layout's own shapes, under the slide's, unless a level hides them.
  const showMaster = slide.xml.attrs.showMasterSp !== '0';
  const showLayout = layout?.xml.attrs.showMasterSp !== '0';
  const tree = (part: Part | null) => path(part?.xml, 'p:cSld', 'p:spTree');
  if (showMaster && showLayout && master)
    await renderTree(ctx, tree(master), master, parts, out, parts.base, 'master');
  if (showMaster && layout)
    await renderTree(ctx, tree(layout), layout, parts, out, parts.base, 'layout');
  await renderTree(ctx, tree(slide), slide, parts, out, parts.base, 'slide');

  const notes = notesText(parts.notes);
  const name = slideName(slide, parts.index);
  const attrs = [
    `class="slide l-blank"`,
    `data-slide="${slideId}"`,
    `data-name="${escapeAttr(name)}"`,
    slide.xml.attrs.show === '0' ? 'data-skip=""' : '',
    background.css ? `style="background:${escapeAttr(background.css)}"` : '',
  ]
    .filter(Boolean)
    .join(' ');
  const html = `<section ${attrs}>\n${out.join('\n')}\n<aside class="notes">${escapeText(notes)}</aside>\n</section>`;
  return { id: slideId, html };
}

function slideName(slide: Part, index: number): string {
  for (const sp of findAll(path(slide.xml, 'p:cSld', 'p:spTree'), 'p:sp')) {
    const type = placeholderKey(sp)?.type;
    if (type !== 'title' && type !== 'ctrTitle') continue;
    const text = paragraphsText(child(sp, 'p:txBody')).replace(/\s+/g, ' ').trim();
    if (text) return text.length > 48 ? `${text.slice(0, 47).trimEnd()}…` : text;
  }
  return `Slide ${index + 1}`;
}

function notesText(notes: Part | null): string {
  if (!notes) return '';
  for (const sp of findAll(path(notes.xml, 'p:cSld', 'p:spTree'), 'p:sp')) {
    if (placeholderKey(sp)?.type !== 'body') continue;
    return paragraphsText(child(sp, 'p:txBody')).trim();
  }
  return '';
}

/** The plain text of a text body: paragraphs on their own lines. */
function paragraphsText(body: XNode | null): string {
  return children(body, 'a:p')
    .map((p) =>
      p.children
        .map((run) =>
          run.name === 'a:r' || run.name === 'a:fld'
            ? (child(run, 'a:t')?.text ?? '')
            : run.name === 'a:br'
              ? '\n'
              : '',
        )
        .join(''),
    )
    .join('\n');
}

interface Background {
  css: string | null;
  image: { part: Part; blip: XNode } | null;
}

function slideBackground(
  ctx: Context,
  levels: Array<Part | null>,
  colorCtx: ColorContext,
): Background {
  for (const part of levels) {
    const bg = path(part?.xml, 'p:cSld', 'p:bg');
    if (!bg || !part) continue;
    const props = child(bg, 'p:bgPr');
    if (props) {
      const fill = fillOf(props);
      if (fill?.name === 'a:blipFill') {
        const blip = child(fill, 'a:blip');
        if (blip) return { css: null, image: { part, blip } };
      }
      return { css: fillCss(fill, colorCtx), image: null };
    }
    const ref = child(bg, 'p:bgRef');
    if (ref) return { css: resolveColor(colorChild(ref), colorCtx), image: null };
  }
  return { css: ctx.theme.colors[ctx.map.bg1 ?? 'lt1'] ?? '#ffffff', image: null }; // audit:allow imported document colour, not UI
}

async function backgroundImage(
  ctx: Context,
  { part, blip }: { part: Part; blip: XNode },
): Promise<string> {
  const src = await mediaAsset(ctx, part, blip);
  if (!src) return '';
  const el = id(ctx);
  return `<div class="media" data-kind="image" data-el="${el}" style="position:absolute;left:0px;top:0px;width:${SLIDE_W}px;height:${SLIDE_H}px"><img src="${escapeAttr(src)}" alt="" style="width:100%;height:100%;object-fit:cover"></div>`;
}

// ── The shape tree ──────────────────────────────────────────────────────────

type Level = 'master' | 'layout' | 'slide';

async function renderTree(
  ctx: Context,
  tree: XNode | null,
  part: Part,
  parts: SlideParts,
  out: string[],
  transform: Transform,
  level: Level,
): Promise<void> {
  if (!tree) return;
  ctx.rels = part.rels;
  for (const node of tree.children) await renderNode(ctx, node, part, parts, out, transform, level);
}

async function renderNode(
  ctx: Context,
  node: XNode,
  part: Part,
  parts: SlideParts,
  out: string[],
  transform: Transform,
  level: Level,
): Promise<void> {
  switch (node.name) {
    case 'p:sp':
      // A layout's or master's placeholder is a prompt ("Click to add title"), never drawn.
      if (level !== 'slide' && placeholderKey(node)) return;
      out.push(...renderShape(ctx, node, part, parts, transform, level));
      return;
    case 'p:cxnSp':
      out.push(...renderShape(ctx, node, part, parts, transform, level));
      return;
    case 'p:pic': {
      if (level !== 'slide' && placeholderKey(node)) return;
      const html = await renderPicture(ctx, node, part, parts, transform);
      if (html) out.push(html);
      return;
    }
    case 'p:grpSp': {
      const xfrm = path(node, 'p:grpSpPr', 'a:xfrm');
      const inner = groupTransform(transform, xfrm);
      for (const c of node.children) await renderNode(ctx, c, part, parts, out, inner, level);
      return;
    }
    case 'p:graphicFrame': {
      const html = await renderFrame(ctx, node, part, parts, transform);
      if (html) out.push(html);
      return;
    }
    case 'mc:AlternateContent': {
      // The fallback is what every reader can draw (a picture of an equation, a chart…).
      const fallback = child(node, 'mc:Fallback') ?? child(node, 'mc:Choice');
      for (const c of fallback?.children ?? [])
        await renderNode(ctx, c, part, parts, out, transform, level);
      return;
    }
    case 'p:contentPart':
      skip(ctx, 'ink');
      return;
  }
}

function groupTransform(outer: Transform, xfrm: XNode | null): Transform {
  if (!xfrm) return outer;
  const off = child(xfrm, 'a:off');
  const ext = child(xfrm, 'a:ext');
  const chOff = child(xfrm, 'a:chOff');
  const chExt = child(xfrm, 'a:chExt');
  const ox = attrNum(off, 'x') ?? 0;
  const oy = attrNum(off, 'y') ?? 0;
  const cx = attrNum(ext, 'cx') ?? 0;
  const cy = attrNum(ext, 'cy') ?? 0;
  const chx = attrNum(chOff, 'x') ?? 0;
  const chy = attrNum(chOff, 'y') ?? 0;
  const chcx = attrNum(chExt, 'cx') || cx || 1;
  const chcy = attrNum(chExt, 'cy') || cy || 1;
  const kx = cx ? cx / chcx : 1;
  const ky = cy ? cy / chcy : 1;
  // child EMU → group EMU: ox + (x - chx) * kx; then the outer transform.
  return {
    sx: outer.sx * kx,
    sy: outer.sy * ky,
    dx: outer.dx + outer.sx * (ox - chx * kx),
    dy: outer.dy + outer.sy * (oy - chy * ky),
  };
}

function boxFrom(xfrm: XNode | null, t: Transform): Box | null {
  if (!xfrm) return null;
  const off = child(xfrm, 'a:off');
  const ext = child(xfrm, 'a:ext');
  if (!off || !ext) return null;
  const x = attrNum(off, 'x') ?? 0;
  const y = attrNum(off, 'y') ?? 0;
  const w = attrNum(ext, 'cx') ?? 0;
  const h = attrNum(ext, 'cy') ?? 0;
  return {
    x: round(t.dx + x * t.sx),
    y: round(t.dy + y * t.sy),
    w: round(w * t.sx),
    h: round(h * t.sy),
    rot: (attrNum(xfrm, 'rot') ?? 0) / 60000,
    flipH: xfrm.attrs.flipH === '1' || xfrm.attrs.flipH === 'true',
    flipV: xfrm.attrs.flipV === '1' || xfrm.attrs.flipV === 'true',
  };
}

const round = (n: number) => Math.round(n * 10) / 10;

function boxStyle(box: Box, flip = false): string {
  const parts = [
    `position:absolute`,
    `left:${box.x}px`,
    `top:${box.y}px`,
    `width:${Math.max(1, box.w)}px`,
    `height:${Math.max(1, box.h)}px`,
  ];
  const transforms: string[] = [];
  if (box.rot) transforms.push(`rotate(${round(box.rot)}deg)`);
  if (flip && (box.flipH || box.flipV))
    transforms.push(`scale(${box.flipH ? -1 : 1},${box.flipV ? -1 : 1})`);
  if (transforms.length) parts.push(`transform:${transforms.join(' ')}`);
  return parts.join(';');
}

// ── Placeholders and inheritance ────────────────────────────────────────────

function placeholderKey(node: XNode): PlaceholderKey | null {
  const nv = node.children.find((c) => c.name.startsWith('p:nv'));
  const ph = path(nv, 'p:nvPr', 'p:ph');
  if (!ph) return null;
  return { type: ph.attrs.type ?? 'body', idx: ph.attrs.idx ?? null };
}

/** The master's placeholder type for a layout or slide placeholder type. */
const MASTER_TYPE: Record<string, string> = {
  ctrTitle: 'title',
  subTitle: 'body',
  obj: 'body',
  chart: 'body',
  tbl: 'body',
  dgm: 'body',
  media: 'body',
  clipArt: 'body',
  pic: 'body',
};

function findPlaceholder(part: Part | null, key: PlaceholderKey, master: boolean): XNode | null {
  if (!part) return null;
  const shapes = findAll(path(part.xml, 'p:cSld', 'p:spTree'), 'p:sp');
  if (!master && key.idx !== null) {
    const byIdx = shapes.find((sp) => placeholderKey(sp)?.idx === key.idx);
    if (byIdx) return byIdx;
  }
  const want = master ? (MASTER_TYPE[key.type] ?? key.type) : key.type;
  return (
    shapes.find((sp) => {
      const k = placeholderKey(sp);
      if (!k) return false;
      return (master ? (MASTER_TYPE[k.type] ?? k.type) : k.type) === want;
    }) ?? null
  );
}

/** The layout's and the master's placeholder a slide shape inherits from, nearest first. */
function inherited(node: XNode, part: Part, parts: SlideParts): XNode[] {
  const key = placeholderKey(node);
  if (!key) return [];
  const out: XNode[] = [];
  if (part === parts.slide) {
    const fromLayout = findPlaceholder(parts.layout, key, false);
    if (fromLayout) out.push(fromLayout);
  }
  const fromMaster = findPlaceholder(parts.master, key, true);
  if (fromMaster) out.push(fromMaster);
  return out;
}

/** The master text style a shape falls back to: title, body or other. */
function masterTextStyle(node: XNode, parts: SlideParts): XNode | null {
  const styles = path(parts.master?.xml, 'p:txStyles');
  const type = placeholderKey(node)?.type;
  if (type === 'title' || type === 'ctrTitle') return child(styles, 'p:titleStyle');
  if (type && type !== 'dt' && type !== 'ftr' && type !== 'sldNum')
    return child(styles, 'p:bodyStyle');
  return child(styles, 'p:otherStyle');
}

// ── Shapes ──────────────────────────────────────────────────────────────────

/** Presets drawn in a 0–100 box with `preserveAspectRatio="none"`. */
const POLYGONS: Record<string, string> = {
  triangle: '50,0 100,100 0,100',
  rtTriangle: '0,0 100,100 0,100',
  diamond: '50,0 100,50 50,100 0,50',
  parallelogram: '25,0 100,0 75,100 0,100',
  trapezoid: '25,0 75,0 100,100 0,100',
  pentagon: '50,0 100,38 81,100 19,100 0,38',
  hexagon: '25,0 75,0 100,50 75,100 25,100 0,50',
  octagon: '30,0 70,0 100,30 100,70 70,100 30,100 0,70 0,30',
  rightArrow: '0,25 60,25 60,0 100,50 60,100 60,75 0,75',
  leftArrow: '100,25 40,25 40,0 0,50 40,100 40,75 100,75',
  upArrow: '25,100 25,40 0,40 50,0 100,40 75,40 75,100',
  downArrow: '25,0 25,60 0,60 50,100 100,60 75,60 75,0',
  chevron: '0,0 75,0 100,50 75,100 0,100 25,50',
  homePlate: '0,0 80,0 100,50 80,100 0,100',
  star5: '50,0 61,35 98,35 68,57 79,91 50,70 21,91 32,57 2,35 39,35',
};

const LINE_PRESETS = new Set([
  'line',
  'straightConnector1',
  'bentConnector2',
  'bentConnector3',
  'curvedConnector3',
]);

function renderShape(
  ctx: Context,
  node: XNode,
  part: Part,
  parts: SlideParts,
  transform: Transform,
  level: Level,
): string[] {
  const spPr = child(node, 'p:spPr');
  const parents = level === 'slide' ? inherited(node, part, parts) : [];
  const xfrm =
    path(spPr, 'a:xfrm') ?? parents.map((p) => path(p, 'p:spPr', 'a:xfrm')).find(Boolean) ?? null;
  const box = boxFrom(xfrm, transform);
  if (!box) return [];
  const colorCtx: ColorContext = { theme: ctx.theme, map: ctx.map };
  const style = child(node, 'p:style');
  // The shape's own fill, else its placeholder's, else the theme style it names.
  const fillNode =
    fillOf(spPr) ?? parents.map((p) => fillOf(child(p, 'p:spPr'))).find(Boolean) ?? null;
  let fill: string | null = null;
  if (fillNode) fill = fillNode.name === 'a:noFill' ? null : fillCss(fillNode, colorCtx);
  else if (style && (attrNum(child(style, 'a:fillRef'), 'idx') ?? 0) > 0)
    fill = resolveColor(colorChild(child(style, 'a:fillRef')), colorCtx);
  const ln =
    child(spPr, 'a:ln') ?? parents.map((p) => path(p, 'p:spPr', 'a:ln')).find(Boolean) ?? null;
  let stroke: string | null = null;
  let strokeWidth = 0;
  const lnFill = fillOf(ln);
  if (ln && lnFill?.name !== 'a:noFill') {
    stroke = lnFill ? fillCss(lnFill, colorCtx) : null;
    if (!stroke && !lnFill && style && (attrNum(child(style, 'a:lnRef'), 'idx') ?? 0) > 0)
      stroke = resolveColor(colorChild(child(style, 'a:lnRef')), colorCtx);
    strokeWidth = Math.max(1, round((attrNum(ln, 'w') ?? 12700) * transform.sx));
  } else if (!ln && style && (attrNum(child(style, 'a:lnRef'), 'idx') ?? 0) > 0) {
    stroke = resolveColor(colorChild(child(style, 'a:lnRef')), colorCtx);
    strokeWidth = Math.max(1, round(12700 * transform.sx));
  }
  const geom =
    path(spPr, 'a:prstGeom')?.attrs.prst ?? (path(spPr, 'a:custGeom') ? 'custom' : 'rect');
  const out: string[] = [];
  const isLine = node.name === 'p:cxnSp' || LINE_PRESETS.has(geom);
  if (isLine) {
    if (stroke) out.push(lineSvg(ctx, box, stroke, strokeWidth, ln));
    return out;
  }
  if (fill || stroke) out.push(shapeSvg(ctx, box, geom, fill, stroke, strokeWidth, spPr));
  const body = child(node, 'p:txBody');
  if (body && paragraphsText(body).trim()) {
    const text = renderText(ctx, node, body, parts, parents, box, colorCtx, style);
    if (text) out.push(text);
  }
  return out;
}

function shapeSvg(
  ctx: Context,
  box: Box,
  geom: string,
  fill: string | null,
  stroke: string | null,
  strokeWidth: number,
  spPr: XNode | null,
): string {
  const el = id(ctx);
  const style = boxStyle(box, true);
  const gradient = fill && /gradient\(/.test(fill);
  if (gradient) {
    // A gradient fill draws as a box with the CSS gradient: the editor keeps it as a shape.
    const radius =
      geom === 'roundRect'
        ? `;border-radius:${roundRadius(box, spPr)}px`
        : geom === 'ellipse'
          ? ';border-radius:50%'
          : '';
    const border = stroke ? `;border:${strokeWidth}px solid ${stroke}` : '';
    return `<div data-kind="shape" data-el="${el}" style="${escapeAttr(`${style};background:${fill}${radius}${border}`)}"></div>`;
  }
  const paint = `fill:${fill ?? 'none'};stroke:${stroke ?? 'none'}${stroke ? `;stroke-width:${strokeWidth}px;vector-effect:non-scaling-stroke` : ''}`;
  const open = (attrs: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" data-kind="shape" data-el="${el}" ${attrs} style="${escapeAttr(`${style};overflow:visible`)}">`;
  const stretch = 'viewBox="0 0 100 100" preserveAspectRatio="none"';
  if (geom === 'roundRect') {
    const r = roundRadius(box, spPr);
    return `${open(`data-shape="rect" data-radius="${r}"`)}<rect width="100%" height="100%" rx="${r}" style="${escapeAttr(paint)}"/></svg>`;
  }
  if (geom === 'ellipse')
    return `${open(`data-shape="ellipse" ${stretch}`)}<ellipse cx="50" cy="50" rx="50" ry="50" style="${escapeAttr(paint)}"/></svg>`;
  const polygon = POLYGONS[geom];
  if (polygon) {
    const shape = geom === 'star5' ? 'star' : geom === 'triangle' ? 'triangle' : 'polygon';
    return `${open(`data-shape="${shape}" ${stretch}`)}<polygon points="${polygon}" style="${escapeAttr(paint)}"/></svg>`;
  }
  if (geom !== 'rect' && geom !== 'custom') skip(ctx, 'shapeOutline');
  return `${open(`data-shape="rect" ${stretch}`)}<rect width="100" height="100" style="${escapeAttr(paint)}"/></svg>`;
}

/** A rounded rectangle's corner radius in px: `adj` is per 100 000 of the shorter side. */
function roundRadius(box: Box, spPr: XNode | null): number {
  const gd = children(path(spPr, 'a:prstGeom', 'a:avLst'), 'a:gd').find(
    (g) => g.attrs.name === 'adj',
  );
  const adj = gd ? Number((gd.attrs.fmla ?? '').replace(/^val\s+/, '')) : 16667;
  const ratio = Number.isFinite(adj) ? adj / 100000 : 0.16667;
  return Math.max(0, Math.round(Math.min(box.w, box.h) * ratio));
}

function lineSvg(ctx: Context, box: Box, stroke: string, width: number, ln: XNode | null): string {
  const el = id(ctx);
  // A line runs corner to corner of its box; flips choose which corners.
  const x1 = box.flipH ? '100%' : '0';
  const x2 = box.flipH ? '0' : '100%';
  const y1 = box.flipV ? '100%' : '0';
  const y2 = box.flipV ? '0' : '100%';
  const horizontal = box.h < 1.5;
  const vertical = box.w < 1.5;
  const head = child(ln, 'a:tailEnd')?.attrs.type;
  const arrow = head && head !== 'none';
  const markerId = arrow ? `kx-arrow-${el}` : '';
  const defs = arrow
    ? `<defs><marker id="${markerId}" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" style="fill:${escapeAttr(stroke)}"/></marker></defs>`
    : '';
  const lineBox: Box = {
    ...box,
    y: horizontal ? round(box.y - 20) : box.y,
    h: horizontal ? 40 : box.h,
    x: vertical ? round(box.x - 20) : box.x,
    w: vertical ? 40 : box.w,
  };
  const coords = horizontal
    ? 'x1="0" y1="50%" x2="100%" y2="50%"'
    : vertical
      ? 'x1="50%" y1="0" x2="50%" y2="100%"'
      : `x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"`;
  const paint = `stroke:${stroke};stroke-width:${width}px;vector-effect:non-scaling-stroke`;
  return `<svg xmlns="http://www.w3.org/2000/svg" data-kind="shape" data-el="${el}" data-shape="${arrow ? 'arrow' : 'line'}" style="${escapeAttr(`${boxStyle(lineBox)};overflow:visible`)}">${defs}<line ${coords}${arrow ? ` marker-end="url(#${markerId})"` : ''} style="${escapeAttr(paint)}"/></svg>`;
}

// ── Pictures ────────────────────────────────────────────────────────────────

const IMAGE_TYPES: Record<string, string> = {
  png: 'png',
  jpg: 'jpg',
  jpeg: 'jpg',
  gif: 'gif',
  webp: 'webp',
  svg: 'svg',
};

async function mediaAsset(ctx: Context, part: Part, blip: XNode | null): Promise<string | null> {
  const rel = part.rels.get(blip?.attrs['r:embed'] ?? '');
  if (!rel || rel.external) return null;
  const known = ctx.media.get(rel.target);
  if (known) return known;
  const file = ctx.zip.file(rel.target);
  const ext = IMAGE_TYPES[(rel.target.split('.').pop() ?? '').toLowerCase()];
  if (!file || !ext) {
    // EMF, WMF and TIFF pictures do not draw in a browser.
    skip(ctx, 'picture');
    return null;
  }
  const bytes = await file.async('uint8array');
  const name = rel.target.split('/').pop() ?? `image.${ext}`;
  const asset = assetPath(
    await sha8(bytes),
    slugName(name.replace(/\.[^.]+$/, '')) || 'image',
    ext,
  );
  ctx.assets[asset] = bytes;
  ctx.media.set(rel.target, asset);
  return asset;
}

async function renderPicture(
  ctx: Context,
  node: XNode,
  part: Part,
  parts: SlideParts,
  transform: Transform,
  frame?: Box,
): Promise<string | null> {
  const spPr = child(node, 'p:spPr');
  const parents = part === parts.slide ? inherited(node, part, parts) : [];
  const xfrm =
    path(spPr, 'a:xfrm') ?? parents.map((p) => path(p, 'p:spPr', 'a:xfrm')).find(Boolean) ?? null;
  const box = frame ?? boxFrom(xfrm, transform);
  if (!box) return null;
  const nvPr = path(node, 'p:nvPicPr', 'p:nvPr');
  if (child(nvPr, 'a:videoFile') || child(nvPr, 'a:audioFile')) skip(ctx, 'media');
  const blipFill = child(node, 'p:blipFill');
  const src = await mediaAsset(ctx, part, child(blipFill, 'a:blip'));
  if (!src) return null;
  const alt = path(node, 'p:nvPicPr', 'p:cNvPr')?.attrs.descr ?? '';
  const crop = child(blipFill, 'a:srcRect');
  const el = id(ctx);
  const geom = path(spPr, 'a:prstGeom')?.attrs.prst;
  const clip =
    geom === 'ellipse'
      ? ';border-radius:50%'
      : geom === 'roundRect'
        ? `;border-radius:${roundRadius(box, spPr)}px`
        : '';
  const pct = (k: string) => (attrNum(crop, k) ?? 0) / 1000;
  const [l, t, r, b] = ['l', 't', 'r', 'b'].map(pct);
  let img: string;
  if (l || t || r || b) {
    // A cropped picture: the image is larger than its frame and shifted, the frame clips it.
    const visW = Math.max(1, 100 - l - r);
    const visH = Math.max(1, 100 - t - b);
    const w = round((100 / visW) * 100);
    const h = round((100 / visH) * 100);
    img = `<img src="${escapeAttr(src)}" alt="${escapeAttr(alt)}" style="position:absolute;left:${round((-l / visW) * 100)}%;top:${round((-t / visH) * 100)}%;width:${w}%;height:${h}%;max-width:none">`;
  } else {
    img = `<img src="${escapeAttr(src)}" alt="${escapeAttr(alt)}" style="width:100%;height:100%;object-fit:fill">`;
  }
  return `<div class="media" data-kind="image" data-el="${el}" style="${escapeAttr(`${boxStyle(box, true)};overflow:hidden${clip}`)}">${img}</div>`;
}

// ── Graphic frames: tables, charts, SmartArt, objects ───────────────────────

async function renderFrame(
  ctx: Context,
  node: XNode,
  part: Part,
  parts: SlideParts,
  transform: Transform,
): Promise<string | null> {
  const box = boxFrom(child(node, 'p:xfrm'), transform);
  const data = path(node, 'a:graphic', 'a:graphicData');
  if (!box || !data) return null;
  const table = child(data, 'a:tbl');
  if (table) return renderTable(ctx, table, box, parts);
  const uri = data.attrs.uri ?? '';
  // An embedded object (an Excel sheet, an equation) carries a picture of itself.
  const fallbackPic = find(data, 'p:pic');
  if (fallbackPic) return renderPicture(ctx, fallbackPic, part, parts, transform, box);
  const what = uri.endsWith('/chart') ? 'chart' : uri.endsWith('/diagram') ? 'smartArt' : 'object';
  skip(ctx, what);
  // A placeholder in the frame's place, so a missing chart reads as missing, not as never there.
  const label = { chart: 'Chart', smartArt: 'Diagram', object: 'Embedded object' }[what];
  return `<div data-kind="text" data-el="${id(ctx)}" data-import-placeholder="${what}" style="${escapeAttr(
    `${boxStyle(box)};display:flex;align-items:center;justify-content:center;border:2px dashed #9ca3af;border-radius:12px;color:#6b7280;font-size:28px;text-align:center`,
  )}"><p>${label} not imported: open the original file to see it</p></div>`;
}

function renderTable(ctx: Context, table: XNode, box: Box, parts: SlideParts): string {
  const el = id(ctx);
  const colorCtx: ColorContext = { theme: ctx.theme, map: ctx.map };
  const cols = children(path(table, 'a:tblGrid'), 'a:gridCol').map((c) =>
    round((attrNum(c, 'w') ?? 0) * (box.w / Math.max(1, sumWidths(table)))),
  );
  const rows = children(table, 'a:tr');
  const colgroup = cols.length
    ? `<colgroup>${cols.map((w) => `<col style="width:${w}px">`).join('')}</colgroup>`
    : '';
  const body = rows
    .map((tr) => {
      const height = round((attrNum(tr, 'h') ?? 0) * (box.h / Math.max(1, sumHeights(table))));
      const cells = children(tr, 'a:tc')
        .filter((tc) => tc.attrs.hMerge !== '1' && tc.attrs.vMerge !== '1')
        .map((tc) => {
          const tcPr = child(tc, 'a:tcPr');
          const fill = fillCss(fillOf(tcPr), colorCtx);
          const span = [
            tc.attrs.gridSpan && tc.attrs.gridSpan !== '1'
              ? ` colspan="${Number(tc.attrs.gridSpan) | 0}"`
              : '',
            tc.attrs.rowSpan && tc.attrs.rowSpan !== '1'
              ? ` rowspan="${Number(tc.attrs.rowSpan) | 0}"`
              : '',
          ].join('');
          const border = (side: string) => {
            const line = child(tcPr, side);
            const color =
              line && fillOf(line)?.name !== 'a:noFill' ? fillCss(fillOf(line), colorCtx) : null;
            return color
              ? `${Math.max(1, round(((attrNum(line, 'w') ?? 12700) * ctx.pxPerPt) / EMU_PER_PT))}px solid ${color}`
              : null;
          };
          const css = [
            fill ? `background:${fill}` : '',
            ...(['a:lnL', 'a:lnR', 'a:lnT', 'a:lnB'] as const).map((side, i) => {
              const b = border(side);
              return b ? `border-${['left', 'right', 'top', 'bottom'][i]}:${b}` : '';
            }),
            'padding:8px 12px',
            'vertical-align:' + ({ ctr: 'middle', b: 'bottom' }[tcPr?.attrs.anchor ?? ''] ?? 'top'),
          ]
            .filter(Boolean)
            .join(';');
          const content = paragraphsHtml(
            ctx,
            child(tc, 'a:txBody'),
            [path(parts.master?.xml, 'p:txStyles', 'p:otherStyle')],
            colorCtx,
            1,
            null,
          );
          return `<td${span} style="${escapeAttr(css)}">${content || '<br>'}</td>`;
        })
        .join('');
      return `<tr style="height:${height}px">${cells}</tr>`;
    })
    .join('');
  return `<table class="data" data-el="${el}" style="${escapeAttr(`${boxStyle(box)};border-collapse:collapse;table-layout:fixed`)}">${colgroup}<tbody>${body}</tbody></table>`;
}

const sumWidths = (table: XNode) =>
  children(path(table, 'a:tblGrid'), 'a:gridCol').reduce((s, c) => s + (attrNum(c, 'w') ?? 0), 0);
const sumHeights = (table: XNode) =>
  children(table, 'a:tr').reduce((s, r) => s + (attrNum(r, 'h') ?? 0), 0);

// ── Text ────────────────────────────────────────────────────────────────────

/** Typefaces every system has or that are not on Google Fonts: no stylesheet link for these. */
const SYSTEM_FONTS = new Set([
  'arial',
  'arial black',
  'arial narrow',
  'calibri',
  'calibri light',
  'cambria',
  'candara',
  'consolas',
  'constantia',
  'corbel',
  'courier',
  'courier new',
  'franklin gothic',
  'franklin gothic medium',
  'garamond',
  'georgia',
  'gill sans',
  'gill sans mt',
  'helvetica',
  'helvetica neue',
  'impact',
  'lucida console',
  'lucida grande',
  'lucida sans',
  'palatino',
  'palatino linotype',
  'segoe ui',
  'segoe ui light',
  'segoe ui semibold',
  'symbol',
  'tahoma',
  'times',
  'times new roman',
  'trebuchet ms',
  'verdana',
  'wingdings',
  'aptos',
  'aptos display',
  'century gothic',
  'book antiqua',
  'comic sans ms',
  'menlo',
  'monaco',
  'sf pro',
  'sf pro display',
  'sf pro text',
  'avenir',
  'avenir next',
  'futura',
  'optima',
  'baskerville',
  'didot',
  'rockwell',
  'bookman old style',
  'century',
  'microsoft yahei',
  'meiryo',
  'yu gothic',
  'ms gothic',
  'ms mincho',
  'simsun',
  'malgun gothic',
]);

function fontStack(face: string): string {
  const name = face.replace(/["';{}<>\\]/g, '').trim();
  const lower = name.toLowerCase();
  const generic = /mono|courier|consolas|code/.test(lower)
    ? 'monospace'
    : /serif|times|georgia|garamond|playfair|merriweather|lora|baskerville|didot|palatino|cambria|bodoni|caslon|crimson|libre baskerville|pt serif|noto serif/.test(
          lower,
        ) && !/sans/.test(lower)
      ? 'serif'
      : 'sans-serif';
  return `"${name}", ${generic}`;
}

function resolveFace(ctx: Context, typeface: string | undefined): string | null {
  if (!typeface) return null;
  if (typeface.startsWith('+mj')) return ctx.theme.majorFont;
  if (typeface.startsWith('+mn')) return ctx.theme.minorFont;
  return typeface.trim() || null;
}

/** Look up a property in a chain of `a:lvlNpPr` / `a:defRPr` nodes, nearest first. */
function pick<T>(chain: Array<XNode | null>, read: (n: XNode) => T | null | undefined): T | null {
  for (const n of chain) {
    if (!n) continue;
    const v = read(n);
    if (v !== null && v !== undefined) return v;
  }
  return null;
}

function levelStyles(lists: StyleChain, level: number): LevelStyle[] {
  const name = `a:lvl${level}pPr`;
  return lists.map((list) => {
    const pPr = child(list, name);
    return { pPr, rPr: child(pPr, 'a:defRPr') };
  });
}

function renderText(
  ctx: Context,
  node: XNode,
  body: XNode,
  parts: SlideParts,
  parents: XNode[],
  box: Box,
  colorCtx: ColorContext,
  style: XNode | null,
): string | null {
  const bodyPrs = [child(body, 'a:bodyPr'), ...parents.map((p) => path(p, 'p:txBody', 'a:bodyPr'))];
  const lists: StyleChain = [
    child(body, 'a:lstStyle'),
    ...parents.map((p) => path(p, 'p:txBody', 'a:lstStyle')),
    masterTextStyle(node, parts),
    ctx.defaultText,
  ];
  const emu = (k: string, fallback: number) =>
    ((pick(bodyPrs, (n) => attrNum(n, k)) ?? fallback) * ctx.pxPerPt) / EMU_PER_PT;
  const pad = [emu('tIns', 45720), emu('rIns', 91440), emu('bIns', 45720), emu('lIns', 91440)].map(
    (v) => `${round(v)}px`,
  );
  const anchor = pick(bodyPrs, (n) => n.attrs.anchor) ?? 't';
  const wrap = pick(bodyPrs, (n) => n.attrs.wrap) ?? 'square';
  const autofit = pick(bodyPrs, (n) => child(n, 'a:normAutofit'));
  const fontScale = autofit ? (attrNum(autofit, 'fontScale') ?? 100000) / 100000 : 1;
  // A theme style's font color (`p:style` `a:fontRef`), used when nothing nearer sets one.
  const styleColor = resolveColor(colorChild(child(style, 'a:fontRef')), colorCtx);
  const content = paragraphsHtml(ctx, body, lists, colorCtx, fontScale, styleColor);
  if (!content) return null;
  const el = id(ctx);
  const css = [
    boxStyle({ ...box, flipH: false, flipV: false }),
    'display:flex',
    'flex-direction:column',
    `justify-content:${anchor === 'ctr' ? 'center' : anchor === 'b' ? 'flex-end' : 'flex-start'}`,
    `padding:${pad.join(' ')}`,
    'box-sizing:border-box',
    wrap === 'none' ? 'white-space:nowrap' : 'overflow-wrap:break-word',
  ].join(';');
  return `<div data-kind="text" data-el="${el}" style="${escapeAttr(css)}">${content}</div>`;
}

interface ParagraphBlock {
  list: 'ul' | 'ol' | null;
  listStyle: string;
  html: string;
  level: number;
}

function paragraphsHtml(
  ctx: Context,
  body: XNode | null,
  lists: StyleChain,
  colorCtx: ColorContext,
  fontScale: number,
  styleColor: string | null,
): string {
  const blocks: ParagraphBlock[] = [];
  for (const p of children(body, 'a:p'))
    blocks.push(
      paragraphHtml(ctx, p, [child(body, 'a:lstStyle'), ...lists], colorCtx, fontScale, styleColor),
    );
  // Consecutive list paragraphs of one kind share one list element.
  let html = '';
  let i = 0;
  while (i < blocks.length) {
    const block = blocks[i];
    if (!block.list) {
      html += block.html;
      i++;
      continue;
    }
    let items = '';
    const tag = block.list;
    const listStyle = block.listStyle;
    while (i < blocks.length && blocks[i].list === tag && blocks[i].listStyle === listStyle) {
      items += blocks[i].html;
      i++;
    }
    html += `<${tag} style="${escapeAttr(`list-style:${listStyle};padding-left:0;margin:0`)}">${items}</${tag}>`;
  }
  return html;
}

const AUTONUM: Record<string, string> = {
  arabicPeriod: 'decimal',
  arabicParenR: 'decimal',
  arabicPlain: 'decimal',
  romanUcPeriod: 'upper-roman',
  romanLcPeriod: 'lower-roman',
  alphaUcPeriod: 'upper-alpha',
  alphaLcPeriod: 'lower-alpha',
  alphaLcParenR: 'lower-alpha',
  alphaUcParenR: 'upper-alpha',
};

function paragraphHtml(
  ctx: Context,
  p: XNode,
  lists: StyleChain,
  colorCtx: ColorContext,
  fontScale: number,
  styleColor: string | null,
): ParagraphBlock {
  const pPr = child(p, 'a:pPr');
  const level = Math.min(9, Math.max(1, (attrNum(pPr, 'lvl') ?? 0) + 1));
  const inheritedLevels = levelStyles(lists, level);
  const pChain = [pPr, ...inheritedLevels.map((l) => l.pPr)];
  const rDefaults = [child(pPr, 'a:defRPr'), ...inheritedLevels.map((l) => l.rPr)];
  const sizeOf = (chain: Array<XNode | null>) => pick(chain, (n) => attrNum(n, 'sz'));
  const algn = pick(pChain, (n) => n.attrs.algn) ?? 'l';
  const marL = pick(pChain, (n) => attrNum(n, 'marL')) ?? 0;
  const indent = pick(pChain, (n) => attrNum(n, 'indent')) ?? 0;
  const lnSpc = pick(pChain, (n) => child(n, 'a:lnSpc'));
  const spcBef = pick(pChain, (n) => child(n, 'a:spcBef'));
  const spcAft = pick(pChain, (n) => child(n, 'a:spcAft'));

  const runs: string[] = [];
  let firstSize: number | null = null;
  for (const run of p.children) {
    if (run.name === 'a:br') {
      runs.push('<br>');
      continue;
    }
    if (run.name !== 'a:r' && run.name !== 'a:fld') continue;
    const text = child(run, 'a:t')?.text ?? '';
    if (!text) continue;
    const rPr = child(run, 'a:rPr');
    const chain = [rPr, ...rDefaults];
    const sz = sizeOf(chain) ?? 1800;
    if (firstSize === null) firstSize = sz;
    runs.push(runHtml(ctx, text, chain, sz * fontScale, colorCtx, styleColor, rPr));
  }
  const endSize = sizeOf([child(p, 'a:endParaRPr'), ...rDefaults]) ?? 1800;
  const sizePx = round(((firstSize ?? endSize) / 100) * fontScale * ctx.pxPerPt);
  const css: string[] = [];
  const align = { ctr: 'center', r: 'right', just: 'justify', dist: 'justify' }[algn];
  if (align) css.push(`text-align:${align}`);
  css.push(`font-size:${sizePx}px`);
  if (lnSpc) {
    const pct = attrNum(child(lnSpc, 'a:spcPct'), 'val');
    const pts = attrNum(child(lnSpc, 'a:spcPts'), 'val');
    // PowerPoint's 100% line spacing is about 1.2 × the font size.
    if (pct !== null) css.push(`line-height:${round((pct / 100000) * 1.2 * 100) / 100}`);
    else if (pts !== null) css.push(`line-height:${round((pts / 100) * ctx.pxPerPt)}px`);
  } else css.push('line-height:1.2');
  const spacing = (node: XNode | null) => {
    if (!node) return 0;
    const pts = attrNum(child(node, 'a:spcPts'), 'val');
    if (pts !== null) return (pts / 100) * ctx.pxPerPt;
    const pct = attrNum(child(node, 'a:spcPct'), 'val');
    return pct !== null ? (pct / 100000) * sizePx * 1.2 : 0;
  };
  const before = spacing(spcBef);
  const after = spacing(spcAft);
  if (before) css.push(`margin-top:${round(before)}px`);
  if (after) css.push(`margin-bottom:${round(after)}px`);

  // Bullets: the paragraph's own, else its level's. `buNone` stops inheritance.
  const bu = pick(
    pChain,
    (n) =>
      n.children.find(
        (c) => c.name === 'a:buNone' || c.name === 'a:buChar' || c.name === 'a:buAutoNum',
      ) ?? null,
  );
  const content = runs.length ? runs.join('') : '<br>';
  const leftPx = round((marL / EMU_PER_PT) * ctx.pxPerPt);
  const indentPx = round((indent / EMU_PER_PT) * ctx.pxPerPt);
  if (bu && bu.name !== 'a:buNone' && runs.length) {
    const ordered = bu.name === 'a:buAutoNum';
    const char = bu.attrs.char ?? '•';
    const listStyle = ordered
      ? `${AUTONUM[bu.attrs.type ?? ''] ?? 'decimal'} outside`
      : `"${char.replace(/["\\]/g, '')} " outside`;
    // The bullet hangs in the indent: the item's text starts at marL.
    css.push(`margin-left:${Math.max(0, leftPx)}px`);
    const colorNode =
      child(child(pPr, 'a:buClr'), 'a:srgbClr') ?? colorChild(child(pPr, 'a:buClr'));
    const markerColor = colorNode ? resolveColor(colorNode, colorCtx) : null;
    const itemCss = markerColor ? `${css.join(';')};--kx-marker:${markerColor}` : css.join(';');
    return {
      list: ordered ? 'ol' : 'ul',
      listStyle,
      html: `<li style="${escapeAttr(itemCss)}">${content}</li>`,
      level,
    };
  }
  if (leftPx) css.push(`padding-left:${Math.max(0, leftPx)}px`);
  if (indentPx && runs.length) css.push(`text-indent:${indentPx}px`);
  return {
    list: null,
    listStyle: '',
    html: `<p style="${escapeAttr(css.join(';'))}">${content}</p>`,
    level,
  };
}

function runHtml(
  ctx: Context,
  text: string,
  chain: Array<XNode | null>,
  size: number,
  colorCtx: ColorContext,
  styleColor: string | null,
  rPr: XNode | null,
): string {
  const css: string[] = [`font-size:${round((size / 100) * ctx.pxPerPt)}px`];
  const bold = pick(chain, (n) => n.attrs.b);
  const italic = pick(chain, (n) => n.attrs.i);
  const underline = pick(chain, (n) => n.attrs.u);
  const strike = pick(chain, (n) => n.attrs.strike);
  const caps = pick(chain, (n) => n.attrs.cap);
  const baseline = pick(chain, (n) => attrNum(n, 'baseline'));
  const spc = pick(chain, (n) => attrNum(n, 'spc'));
  if (bold === '1' || bold === 'true') css.push('font-weight:700');
  if (italic === '1' || italic === 'true') css.push('font-style:italic');
  const decorations = [
    underline && underline !== 'none' ? 'underline' : '',
    strike && strike !== 'noStrike' ? 'line-through' : '',
  ].filter(Boolean);
  if (decorations.length) css.push(`text-decoration:${decorations.join(' ')}`);
  if (caps === 'all')
    css.push('text-transform:uppercase'); // audit:allow the imported text style (all caps), not UI
  else if (caps === 'small') css.push('font-variant:small-caps');
  if (baseline) css.push(`vertical-align:${baseline > 0 ? 'super' : 'sub'}`, 'font-size:0.7em');
  if (spc) css.push(`letter-spacing:${round((spc / 100) * ctx.pxPerPt)}px`);
  const fill = pick(
    chain,
    (n) =>
      n.children.find(
        (c) => c.name === 'a:solidFill' || c.name === 'a:gradFill' || c.name === 'a:noFill',
      ) ?? null,
  );
  // No color anywhere in the chain: the theme's text color (`tx1`), as PowerPoint draws it.
  const color = fill
    ? fill.name === 'a:noFill'
      ? 'transparent'
      : fillCss(fill, colorCtx)
    : (styleColor ?? ctx.theme.colors[ctx.map.tx1 ?? 'dk1'] ?? null);
  if (color && !/gradient\(/.test(color)) css.push(`color:${color}`);
  const highlight = resolveColor(colorChild(pick(chain, (n) => child(n, 'a:highlight'))), colorCtx);
  if (highlight) css.push(`background-color:${highlight}`);
  const face =
    resolveFace(ctx, pick(chain, (n) => child(n, 'a:latin')?.attrs.typeface) ?? undefined) ??
    ctx.theme.minorFont;
  if (face) {
    css.push(`font-family:${fontStack(face)}`);
    ctx.fonts.add(face);
  }
  const span = `<span style="${escapeAttr(css.join(';'))}">${escapeText(text)}</span>`;
  const link = child(rPr, 'a:hlinkClick');
  const href = link ? linkTarget(ctx, link) : null;
  return href ? `<a href="${escapeAttr(href)}">${span}</a>` : span;
}

/** A run's link: only web and mail links survive; a jump to another slide does not. */
function linkTarget(ctx: Context, link: XNode): string | null {
  const rel = ctx.rels.get(link.attrs['r:id'] ?? '');
  if (!rel?.external) return null;
  return /^(https?:|mailto:)/i.test(rel.target) ? rel.target : null;
}

// ── The document ────────────────────────────────────────────────────────────

function deckHtml({
  title,
  sections,
  thumbnail,
  ctx,
}: {
  title: string;
  sections: string[];
  thumbnail: string | null;
  ctx: Context;
}): string {
  const fontLinks = [...ctx.fonts]
    .filter((face) => !SYSTEM_FONTS.has(face.toLowerCase()) && /^[\w\s-]{1,64}$/.test(face))
    .slice(0, 12)
    .map(
      (face) =>
        // The lenient v1 API: a face Google does not serve fails alone, a missing weight is skipped.
        `<link rel="stylesheet" href="https://fonts.googleapis.com/css?family=${encodeURIComponent(face).replace(/%20/g, '+')}:400,400italic,700,700italic&amp;display=swap">`,
    )
    .join('\n');
  // The imported theme drives the editor's own styles: new text and shapes match the deck.
  const vars = [
    `--bg:${ctx.theme.colors[ctx.map.bg1 ?? 'lt1'] ?? '#ffffff'}`, // audit:allow imported document colour, not UI
    `--ink:${ctx.theme.colors[ctx.map.tx1 ?? 'dk1'] ?? '#14161f'}`, // audit:allow imported document colour, not UI
    `--accent:${ctx.theme.colors.accent1 ?? '#3355e8'}`, // audit:allow imported document colour, not UI
    ctx.theme.majorFont ? `--font-display:${fontStack(ctx.theme.majorFont)}` : '',
    ctx.theme.minorFont ? `--font-body:${fontStack(ctx.theme.minorFont)}` : '',
  ]
    .filter(Boolean)
    .join(';');
  const themeCss = `${DECK_THEME_CSS}\n:root{${vars}}\n.slide li::marker{color:var(--kx-marker,currentColor)}`;
  return `<!doctype html>
<html data-kortix-deck="1" lang="en"${thumbnail ? ` data-thumbnail="${thumbnail}"` : ''}><head>
<meta charset="utf-8"><meta name="viewport" content="width=1920">
<title>${escapeText(title)}</title>
${fontLinks}
<style id="deck-theme">
${themeCss}
</style>
</head>
<body>
${sections.join('\n')}
</body></html>`;
}

function escapeText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(text: string): string {
  return escapeText(text).replace(/"/g, '&quot;');
}
