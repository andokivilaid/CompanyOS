/**
 * DrawingML colors and theme, for the PowerPoint importer. Framework-free.
 *
 * A color is written as one of `a:srgbClr`, `a:schemeClr`, `a:sysClr`, `a:prstClr`,
 * `a:scrgbClr` or `a:hslClr`, with optional modifiers as children (`a:lumMod`, `a:lumOff`,
 * `a:tint`, `a:shade`, `a:alpha`…). `resolveColor` turns one into a CSS color.
 */
import { attrNum, child, children, path, type XNode } from './ooxml';

export interface Theme {
  /** Scheme slot (`dk1`, `lt1`, `accent1`…) → `#rrggbb`. */
  colors: Record<string, string>;
  /** `+mj-lt` and `+mn-lt`: the theme's heading and body typefaces. */
  majorFont: string | null;
  minorFont: string | null;
}

/** `bg1` → `lt1` and so on: the master's `p:clrMap`. */
export type ColorMap = Record<string, string>;

export const DEFAULT_COLOR_MAP: ColorMap = {
  bg1: 'lt1',
  tx1: 'dk1',
  bg2: 'lt2',
  tx2: 'dk2',
  accent1: 'accent1',
  accent2: 'accent2',
  accent3: 'accent3',
  accent4: 'accent4',
  accent5: 'accent5',
  accent6: 'accent6',
  hlink: 'hlink',
  folHlink: 'folHlink',
};

const OFFICE_THEME: Record<string, string> = {
  dk1: '#000000', // audit:allow Office colour data, not UI
  lt1: '#ffffff', // audit:allow Office colour data, not UI
  dk2: '#44546a', // audit:allow Office colour data, not UI
  lt2: '#e7e6e6', // audit:allow Office colour data, not UI
  accent1: '#4472c4', // audit:allow Office colour data, not UI
  accent2: '#ed7d31', // audit:allow Office colour data, not UI
  accent3: '#a5a5a5', // audit:allow Office colour data, not UI
  accent4: '#ffc000', // audit:allow Office colour data, not UI
  accent5: '#5b9bd5', // audit:allow Office colour data, not UI
  accent6: '#70ad47', // audit:allow Office colour data, not UI
  hlink: '#0563c1', // audit:allow Office colour data, not UI
  folHlink: '#954f72', // audit:allow Office colour data, not UI
};

const PRESET: Record<string, string> = {
  black: '#000000', // audit:allow Office colour data, not UI
  white: '#ffffff', // audit:allow Office colour data, not UI
  red: '#ff0000', // audit:allow Office colour data, not UI
  green: '#008000', // audit:allow Office colour data, not UI
  blue: '#0000ff', // audit:allow Office colour data, not UI
  yellow: '#ffff00', // audit:allow Office colour data, not UI
  gray: '#808080', // audit:allow Office colour data, not UI
  grey: '#808080', // audit:allow Office colour data, not UI
  darkGray: '#a9a9a9', // audit:allow Office colour data, not UI
  lightGray: '#d3d3d3', // audit:allow Office colour data, not UI
  orange: '#ffa500', // audit:allow Office colour data, not UI
  purple: '#800080', // audit:allow Office colour data, not UI
  navy: '#000080', // audit:allow Office colour data, not UI
  teal: '#008080', // audit:allow Office colour data, not UI
  silver: '#c0c0c0', // audit:allow Office colour data, not UI
  maroon: '#800000', // audit:allow Office colour data, not UI
  olive: '#808000', // audit:allow Office colour data, not UI
  lime: '#00ff00', // audit:allow Office colour data, not UI
  aqua: '#00ffff', // audit:allow Office colour data, not UI
  fuchsia: '#ff00ff', // audit:allow Office colour data, not UI
};

export function parseTheme(root: XNode | null): Theme {
  const colors: Record<string, string> = { ...OFFICE_THEME };
  const elements = path(root, 'a:themeElements');
  const scheme = child(elements, 'a:clrScheme');
  for (const slot of children(scheme)) {
    const key = slot.name.slice(2);
    const value = slot.children[0];
    if (!value) continue;
    const hex =
      value.name === 'a:srgbClr'
        ? normalizeHex(value.attrs.val)
        : value.name === 'a:sysClr'
          ? (normalizeHex(value.attrs.lastClr) ??
            (value.attrs.val === 'window' ? '#ffffff' : '#000000')) // audit:allow Office colour data, not UI
          : null;
    if (hex) colors[key] = hex;
  }
  const fonts = child(elements, 'a:fontScheme');
  const font = (kind: string) => {
    const face = path(fonts, kind, 'a:latin')?.attrs.typeface;
    return face && face.trim() ? face.trim() : null;
  };
  return { colors, majorFont: font('a:majorFont'), minorFont: font('a:minorFont') };
}

export function parseColorMap(node: XNode | null): ColorMap {
  if (!node) return DEFAULT_COLOR_MAP;
  return { ...DEFAULT_COLOR_MAP, ...node.attrs };
}

function normalizeHex(value: string | undefined): string | null {
  if (!value || !/^[0-9a-f]{6}$/i.test(value)) return null;
  return `#${value.toLowerCase()}`;
}

/** A color in RGB 0–255 plus alpha 0–1. */
interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

const COLOR_TAGS = new Set([
  'a:srgbClr',
  'a:schemeClr',
  'a:sysClr',
  'a:prstClr',
  'a:scrgbClr',
  'a:hslClr',
]);

/** The first color child of a fill-like node (`a:solidFill`, a gradient stop, `a:fillRef`). */
export function colorChild(node: XNode | null | undefined): XNode | null {
  if (!node) return null;
  for (const c of node.children) if (COLOR_TAGS.has(c.name)) return c;
  return null;
}

export interface ColorContext {
  theme: Theme;
  map: ColorMap;
  /** The `phClr` color: the style color a shape's `p:style` passes on. */
  placeholder?: string | null;
}

/** A DrawingML color node → a CSS color (`#rrggbb` or `rgba(…)`), or null. */
export function resolveColor(node: XNode | null | undefined, ctx: ColorContext): string | null {
  if (!node) return null;
  const base = baseRgba(node, ctx);
  if (!base) return null;
  const out = applyModifiers(base, node);
  return toCss(out);
}

function baseRgba(node: XNode, ctx: ColorContext): Rgba | null {
  switch (node.name) {
    case 'a:srgbClr':
      return hexRgba(normalizeHex(node.attrs.val));
    case 'a:sysClr':
      return hexRgba(
        normalizeHex(node.attrs.lastClr) ?? (node.attrs.val === 'window' ? '#ffffff' : '#000000'), // audit:allow Office colour data, not UI
      );
    case 'a:prstClr':
      return hexRgba(PRESET[node.attrs.val ?? ''] ?? null);
    case 'a:scrgbClr': {
      const pct = (k: string) =>
        Math.round(Math.min(1, Math.max(0, (attrNum(node, k) ?? 0) / 100000)) * 255);
      return { r: pct('r'), g: pct('g'), b: pct('b'), a: 1 };
    }
    case 'a:hslClr': {
      const h = (attrNum(node, 'hue') ?? 0) / 60000;
      const s = (attrNum(node, 'sat') ?? 0) / 100000;
      const l = (attrNum(node, 'lum') ?? 0) / 100000;
      return { ...hslToRgb(h, s, l), a: 1 };
    }
    case 'a:schemeClr': {
      const val = node.attrs.val ?? '';
      if (val === 'phClr') return hexRgba(ctx.placeholder ?? null);
      const slot = ctx.map[val] ?? val;
      return hexRgba(ctx.theme.colors[slot] ?? null);
    }
  }
  return null;
}

function hexRgba(hex: string | null): Rgba | null {
  if (!hex) return null;
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: 1 };
}

function applyModifiers(color: Rgba, node: XNode): Rgba {
  let { r, g, b, a } = color;
  for (const mod of node.children) {
    const val = (attrNum(mod, 'val') ?? 0) / 100000;
    switch (mod.name) {
      case 'a:alpha':
        a = Math.min(1, Math.max(0, val));
        break;
      case 'a:alphaMod':
        a = Math.min(1, Math.max(0, a * val));
        break;
      case 'a:lumMod':
      case 'a:lumOff':
      case 'a:satMod': {
        const [h, s, l] = rgbToHsl(r, g, b);
        const next =
          mod.name === 'a:lumMod'
            ? hslToRgb(h, s, Math.min(1, Math.max(0, l * val)))
            : mod.name === 'a:lumOff'
              ? hslToRgb(h, s, Math.min(1, Math.max(0, l + val)))
              : hslToRgb(h, Math.min(1, Math.max(0, s * val)), l);
        ({ r, g, b } = next);
        break;
      }
      case 'a:tint':
        // Toward white: tint 40% keeps 40% of the color.
        r = r + (255 - r) * (1 - val);
        g = g + (255 - g) * (1 - val);
        b = b + (255 - b) * (1 - val);
        break;
      case 'a:shade':
        r *= val;
        g *= val;
        b *= val;
        break;
    }
  }
  return { r: clamp255(r), g: clamp255(g), b: clamp255(b), a };
}

const clamp255 = (v: number) => Math.round(Math.min(255, Math.max(0, v)));

function toCss({ r, g, b, a }: Rgba): string {
  if (a < 1) return `rgba(${r},${g},${b},${Math.round(a * 1000) / 1000})`;
  return `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return [h, s, l];
}

/** `h` in sixths of a turn (0–6), `s` and `l` 0–1. */
function hslToRgb(h: number, s: number, l: number): { r: number; g: number; b: number } {
  if (s === 0) return { r: l * 255, g: l * 255, b: l * 255 };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue = (t: number) => {
    let x = t;
    if (x < 0) x += 1;
    if (x > 1) x -= 1;
    if (x < 1 / 6) return p + (q - p) * 6 * x;
    if (x < 1 / 2) return q;
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
    return p;
  };
  const t = h / 6;
  return { r: hue(t + 1 / 3) * 255, g: hue(t) * 255, b: hue(t - 1 / 3) * 255 };
}

/**
 * A fill node's CSS: a solid color, a linear gradient, or null for `a:noFill` and anything this
 * importer does not draw (pattern fills fall back to their foreground color).
 */
export function fillCss(fill: XNode | null | undefined, ctx: ColorContext): string | null {
  if (!fill) return null;
  switch (fill.name) {
    case 'a:solidFill':
      return resolveColor(colorChild(fill), ctx);
    case 'a:gradFill': {
      const stops = children(path(fill, 'a:gsLst'), 'a:gs')
        .map((gs) => ({
          pos: (attrNum(gs, 'pos') ?? 0) / 1000,
          color: resolveColor(colorChild(gs), ctx),
        }))
        .filter((s): s is { pos: number; color: string } => !!s.color)
        .sort((a, b) => a.pos - b.pos);
      if (!stops.length) return null;
      if (stops.length === 1) return stops[0].color;
      // DrawingML angles run clockwise from "left to right"; CSS 90deg is left to right.
      const ang = (attrNum(child(fill, 'a:lin'), 'ang') ?? 0) / 60000;
      const list = stops.map((s) => `${s.color} ${Math.round(s.pos * 10) / 10}%`).join(', ');
      return child(fill, 'a:path')
        ? `radial-gradient(circle, ${list})`
        : `linear-gradient(${Math.round((ang + 90) * 10) / 10}deg, ${list})`;
    }
    case 'a:pattFill':
      return resolveColor(colorChild(child(fill, 'a:fgClr')), ctx);
  }
  return null;
}

/** The fill child of a properties node (`p:spPr`, `a:tcPr`, `p:bgPr`). */
export function fillOf(props: XNode | null | undefined): XNode | null {
  if (!props) return null;
  for (const c of props.children)
    if (
      c.name === 'a:solidFill' ||
      c.name === 'a:gradFill' ||
      c.name === 'a:noFill' ||
      c.name === 'a:pattFill' ||
      c.name === 'a:blipFill' ||
      c.name === 'a:grpFill'
    )
      return c;
  return null;
}
