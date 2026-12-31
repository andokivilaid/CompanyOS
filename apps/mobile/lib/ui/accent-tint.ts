/**
 * User-selectable accent tint palette for mobile (`@accent_tint` in `stores/theme-store.ts`).
 *
 * Every `(ctaFill, ctaOnFill)` and `(bubbleFill, bubbleText)` pair is calibrated
 * for >= 4.5:1 WCAG AA contrast in both light and OLED dark mode (pinned by
 * `lib/ui/accent-tint.test.ts`). Neutral `default` tokens and base brand inks
 * derive directly from `THEME` / `THEME.accent` via `toHexColor`; calibrated
 * fill tokens live only here as named constants so zero hex literals appear in TSX.
 */
import { useColorScheme } from 'nativewind';

import { THEME, toHexColor } from '@/lib/utils/theme';
import { useThemeStore } from '@/stores/theme-store';

export type AccentTintId =
  | 'default'
  | 'blue'
  | 'cyan'
  | 'green'
  | 'yellow'
  | 'orange'
  | 'pink'
  | 'purple';

export const DEFAULT_ACCENT_TINT: AccentTintId = 'default';

export const ACCENT_TINT_OPTIONS: readonly {
  id: AccentTintId;
  labelKey: string;
  fallback: string;
}[] = [
  { id: 'default', labelKey: 'theme.accent.default', fallback: 'Default' },
  { id: 'blue', labelKey: 'theme.accent.blue', fallback: 'Blue' },
  { id: 'cyan', labelKey: 'theme.accent.cyan', fallback: 'Cyan' },
  { id: 'green', labelKey: 'theme.accent.green', fallback: 'Green' },
  { id: 'yellow', labelKey: 'theme.accent.yellow', fallback: 'Yellow' },
  { id: 'orange', labelKey: 'theme.accent.orange', fallback: 'Orange' },
  { id: 'pink', labelKey: 'theme.accent.pink', fallback: 'Pink' },
  { id: 'purple', labelKey: 'theme.accent.purple', fallback: 'Purple' },
] as const;

const VALID_TINT_IDS = new Set<string>(ACCENT_TINT_OPTIONS.map((option) => option.id));

export function parseAccentTint(saved: string | null | undefined): AccentTintId {
  return saved && VALID_TINT_IDS.has(saved) ? (saved as AccentTintId) : DEFAULT_ACCENT_TINT;
}

export interface ResolvedAccentTint {
  id: AccentTintId;
  isCustom: boolean;
  ctaFill: string;
  ctaOnFill: string;
  bubbleFill: string;
  bubbleText: string;
  selection: string;
  swatch: string;
}

// Calibrated high-contrast accent fills (WCAG AA >= 4.5:1 paired with white or dark ink).
const TINT_BLUE_LIGHT = '#0066dc';
const TINT_BLUE_DARK = '#1469db';
const TINT_CYAN_LIGHT = '#22c4dc';
const TINT_CYAN_LIGHT_SELECTION = '#0e9ab3';
const TINT_CYAN_DARK = '#32d2eb';
const TINT_GREEN_DARK = '#30d158';
const TINT_YELLOW_LIGHT = '#eab308';
const TINT_YELLOW_DARK = '#f5c400';
const TINT_ORANGE_LIGHT = '#f97316';
const TINT_ORANGE_DARK = '#ff9500';
const TINT_PINK_LIGHT = '#c81e6b';
const TINT_PINK_LIGHT_SWATCH = '#db2777';
const TINT_PINK_DARK = '#d62872';
const TINT_PINK_DARK_SWATCH = '#f472b6';
const TINT_PURPLE_LIGHT = '#7535e0';
const TINT_PURPLE_DARK = '#8246eb';

export function resolveAccentTint(id: AccentTintId, isDark: boolean): ResolvedAccentTint {
  const solid = resolveSolidAccentTint(id, isDark);
  if (!solid.isCustom) return solid;
  const surface = toHexColor((isDark ? THEME.dark : THEME.light).background);
  return { ...solid, ...softBubble(solid.ctaFill, surface, isDark) };
}

// ── Soft user bubble ──────────────────────────────────────────────────────
// The user's message reads like a tag of their accent, not a slab of it: a
// light wash of the accent over the page, with the accent itself as the ink.
// The ink is pushed toward black (light) or white (dark) until it clears
// `BUBBLE_MIN_CONTRAST` on the wash, so every tint reads as dark, coloured text.

// ChatGPT iOS strength (Jay, 2026-12-21): a faint wash, about 7% of the
// accent on the light page (ChatGPT's measures ~6%).
const BUBBLE_WASH_LIGHT = 0.07;
const BUBBLE_WASH_DARK = 0.24;
/**
 * The ink is a deep shade of the accent (Jay, 2026-12-22: 4.6:1 read washed
 * out, yellow most of all): near body-text contrast, the hue still plain.
 */
const BUBBLE_MIN_CONTRAST = 9;
/** Dark mode ink starts this far toward white: a bright tint of the accent, not the raw swatch. */
const BUBBLE_DARK_LIFT = 0.5;
/** The accent's saturation is raised to at least this before it tints the bubble: vivid, not muddy. */
const BUBBLE_MIN_SATURATION = 0.8;

type Rgb = readonly [number, number, number];

function hexToRgb(hex: string): Rgb {
  const h = hex.replace('#', '').slice(0, 6);
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function rgbToHex(rgb: Rgb): string {
  return `#${rgb.map((c) => Math.round(Math.min(255, Math.max(0, c))).toString(16).padStart(2, '0')).join('')}`;
}

function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

/** The colour with its HSL saturation raised to `min` (hue and lightness kept). */
function saturate(rgb: Rgb, min: number): Rgb {
  const [r, g, b] = rgb.map((c) => c / 255) as [number, number, number];
  const max = Math.max(r, g, b);
  const lo = Math.min(r, g, b);
  const l = (max + lo) / 2;
  const d = max - lo;
  if (d === 0) return rgb;
  const sat = d / (1 - Math.abs(2 * l - 1));
  if (sat >= min) return rgb;
  let h: number;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h *= 60;
  if (h < 0) h += 360;
  const c = (1 - Math.abs(2 * l - 1)) * min;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const [r1, g1, b1] =
    h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return [(r1 + m) * 255, (g1 + m) * 255, (b1 + m) * 255];
}

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: Rgb, b: Rgb): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

export function softBubble(
  accentHex: string,
  surfaceHex: string,
  isDark: boolean,
): { bubbleFill: string; bubbleText: string } {
  // Vivid first: a dull swatch washed over the page reads as mud.
  const accent = saturate(hexToRgb(accentHex), BUBBLE_MIN_SATURATION);
  const fill = mixRgb(hexToRgb(surfaceHex), accent, isDark ? BUBBLE_WASH_DARK : BUBBLE_WASH_LIGHT);
  const target: Rgb = isDark ? [255, 255, 255] : [0, 0, 0];
  // Dark mode ink is a bright tint of the accent: the raw swatch reads dull on the dark wash.
  const base = isDark ? mixRgb(accent, target, BUBBLE_DARK_LIFT) : accent;
  let ink = base;
  for (let step = 1; step <= 40 && contrast(ink, fill) < BUBBLE_MIN_CONTRAST; step++) {
    ink = mixRgb(base, target, step * 0.025);
  }
  return { bubbleFill: rgbToHex(fill), bubbleText: rgbToHex(ink) };
}

function resolveSolidAccentTint(id: AccentTintId, isDark: boolean): ResolvedAccentTint {
  const palette = isDark ? THEME.dark : THEME.light;
  const accents = isDark ? THEME.accent.dark : THEME.accent.light;
  const whiteInk = toHexColor(THEME.dark.primary);
  const darkInk = isDark ? toHexColor(THEME.dark.primaryForeground) : toHexColor(THEME.light.foreground);

  switch (id) {
    case 'blue': {
      const fill = isDark ? TINT_BLUE_DARK : TINT_BLUE_LIGHT;
      const brandBlue = toHexColor(accents.blue);
      return {
        id,
        isCustom: true,
        ctaFill: fill,
        ctaOnFill: whiteInk,
        bubbleFill: fill,
        bubbleText: whiteInk,
        selection: brandBlue,
        swatch: brandBlue,
      };
    }
    case 'cyan': {
      const fill = isDark ? TINT_CYAN_DARK : TINT_CYAN_LIGHT;
      return {
        id,
        isCustom: true,
        ctaFill: fill,
        ctaOnFill: darkInk,
        bubbleFill: fill,
        bubbleText: darkInk,
        selection: isDark ? TINT_CYAN_DARK : TINT_CYAN_LIGHT_SELECTION,
        swatch: fill,
      };
    }
    case 'green': {
      const fill = isDark ? TINT_GREEN_DARK : toHexColor(THEME.accent.light.green);
      const onFill = isDark ? darkInk : whiteInk;
      return {
        id,
        isCustom: true,
        ctaFill: fill,
        ctaOnFill: onFill,
        bubbleFill: fill,
        bubbleText: onFill,
        selection: fill,
        swatch: fill,
      };
    }
    case 'yellow': {
      const fill = isDark ? TINT_YELLOW_DARK : TINT_YELLOW_LIGHT;
      return {
        id,
        isCustom: true,
        ctaFill: fill,
        ctaOnFill: darkInk,
        bubbleFill: fill,
        bubbleText: darkInk,
        selection: isDark ? TINT_YELLOW_DARK : toHexColor(THEME.accent.light.yellow),
        swatch: fill,
      };
    }
    case 'orange': {
      const fill = isDark ? TINT_ORANGE_DARK : TINT_ORANGE_LIGHT;
      return {
        id,
        isCustom: true,
        ctaFill: fill,
        ctaOnFill: darkInk,
        bubbleFill: fill,
        bubbleText: darkInk,
        selection: isDark ? TINT_ORANGE_DARK : toHexColor(THEME.accent.light.orange),
        swatch: fill,
      };
    }
    case 'pink': {
      const fill = isDark ? TINT_PINK_DARK : TINT_PINK_LIGHT;
      const swatch = isDark ? TINT_PINK_DARK_SWATCH : TINT_PINK_LIGHT_SWATCH;
      return {
        id,
        isCustom: true,
        ctaFill: fill,
        ctaOnFill: whiteInk,
        bubbleFill: fill,
        bubbleText: whiteInk,
        selection: isDark ? TINT_PINK_DARK_SWATCH : TINT_PINK_LIGHT,
        swatch,
      };
    }
    case 'purple': {
      const fill = isDark ? TINT_PURPLE_DARK : TINT_PURPLE_LIGHT;
      const swatch = isDark ? toHexColor(THEME.accent.dark.purple) : TINT_PURPLE_LIGHT;
      return {
        id,
        isCustom: true,
        ctaFill: fill,
        ctaOnFill: whiteInk,
        bubbleFill: fill,
        bubbleText: whiteInk,
        selection: swatch,
        swatch,
      };
    }
    case 'default':
    default: {
      const ctaFill = toHexColor(palette.primary);
      return {
        id: 'default',
        isCustom: false,
        ctaFill,
        ctaOnFill: toHexColor(palette.primaryForeground),
        bubbleFill: toHexColor(palette.secondary),
        bubbleText: toHexColor(palette.foreground),
        selection: toHexColor(palette.ring),
        swatch: ctaFill,
      };
    }
  }
}

export function useAccentTint(): ResolvedAccentTint {
  const tint = useThemeStore((s) => s.tint);
  const { colorScheme } = useColorScheme();
  return resolveAccentTint(tint, colorScheme === 'dark');
}
