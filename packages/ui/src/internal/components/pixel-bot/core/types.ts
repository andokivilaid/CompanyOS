import {
  PIXEL_BOT_BUILTIN_ICONS,
  PIXEL_BOT_DEFAULT_PALETTE,
  PIXEL_BOT_DISPLAY_MODES,
  PIXEL_BOT_EYE_STYLES,
  PIXEL_BOT_FINISHES,
  PIXEL_BOT_GRID_SIZES,
  PIXEL_BOT_ICON_FRAME_IDS,
  PIXEL_BOT_LED_PRESETS,
  PIXEL_BOT_SHAPE_IDS,
  PIXEL_BOT_WORK_STYLES,
  defaultPixelBotColorForSlug,
  defaultPixelBotShapeForSlug,
  normalizeBotAvatar,
  normalizePixelBotHex,
  type BotAvatar,
  type PixelBotBuiltinIcon,
  type PixelBotDisplayMode,
  type PixelBotEyeStyle,
  type PixelBotFinish,
  type PixelBotGridSize,
  type PixelBotLedPreset,
  type PixelBotShapeId,
  type PixelBotWorkStyle,
} from '@kortix/shared/pixel-bot-avatar';

export {
  PIXEL_BOT_BUILTIN_ICONS,
  PIXEL_BOT_DEFAULT_PALETTE,
  PIXEL_BOT_DISPLAY_MODES,
  PIXEL_BOT_EYE_STYLES,
  PIXEL_BOT_FINISHES,
  PIXEL_BOT_GRID_SIZES,
  PIXEL_BOT_ICON_FRAME_IDS,
  PIXEL_BOT_LED_PRESETS,
  PIXEL_BOT_SHAPE_IDS,
  PIXEL_BOT_WORK_STYLES,
  defaultPixelBotColorForSlug,
  defaultPixelBotShapeForSlug,
  normalizeBotAvatar,
  normalizePixelBotHex,
  type BotAvatar,
  type PixelBotBuiltinIcon,
  type PixelBotDisplayMode,
  type PixelBotEyeStyle,
  type PixelBotFinish,
  type PixelBotGridSize,
  type PixelBotLedPreset,
  type PixelBotShapeId,
  type PixelBotWorkStyle,
};

export type PixelBotStatus = 'idle' | 'working' | 'waiting' | 'archived';

export interface ResolvedPixelBotConfig {
  shape: PixelBotShapeId;
  color: string;
  finish: PixelBotFinish;
  gridSize: PixelBotGridSize;
  ledColor: string;
  displayMode: PixelBotDisplayMode;
  eyeStyle: PixelBotEyeStyle;
  workStyle: PixelBotWorkStyle;
  iconName: string;
}

export interface LedPalette {
  id: string;
  hex: string;
  core: string;
}

export const PIXEL_BOT_LED_META: readonly LedPalette[] = [
  { id: 'cyan', hex: '#38e8ff', core: '#ebfdff' },
  { id: 'amber', hex: '#ffb830', core: '#fff5d6' },
  { id: 'mint', hex: '#34f5a8', core: '#e6fff4' },
  { id: 'rose', hex: '#ff5eb8', core: '#ffe6f5' },
  { id: 'white', hex: '#d8f0ff', core: '#ffffff' },
  { id: 'match', hex: '#38e8ff', core: '#ffffff' },
] as const;

export const PIXEL_BOT_SWATCHES: readonly string[] = [
  '#2563eb',
  '#7c3aed',
  '#0ea5e9',
  '#14b8a6',
  '#10b981',
  '#84cc16',
  '#f59e0b',
  '#ea580c',
  '#e11d48',
  '#db2777',
  '#3f3f46',
  '#d4d4d8',
] as const;

/** Built-in crisp 24×24 stroke SVG paths for zero-latency Icon Mode. */
export const PIXEL_BOT_BUILTIN_ICON_META: ReadonlyArray<{
  id: PixelBotBuiltinIcon;
  path: string;
}> = [
  { id: 'code', path: 'M8 7l-5 5 5 5M16 7l5 5-5 5M14 5l-4 14' },
  { id: 'terminal', path: 'M4 7l5 5-5 5M11 17h9' },
  { id: 'bolt', path: 'M13 3L5 14h6l-1 7 9-11h-6z' },
  { id: 'spark', path: 'M12 3l2.1 6.9L21 12l-6.9 2.1L12 21l-2.1-6.9L3 12l6.9-2.1z' },
  { id: 'shield', path: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6l8-3z' },
  { id: 'rocket', path: 'M12 3c4 2 6 6 6 11l-4 2-2 4-2-4-4-2c0-5 2-9 6-11z' },
  { id: 'brain', path: 'M9 4a4 4 0 0 0-4 4c0 1 .4 2 1 2.7A3.5 3.5 0 0 0 7.5 17H11V4H9zm6 0h-2v13h3.5a3.5 3.5 0 0 0 1.5-6.3c.6-.7 1-1.7 1-2.7a4 4 0 0 0-4-4z' },
  { id: 'globe', path: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM3 12h18M12 3c2.5 3 2.5 15 0 18M12 3c-2.5 3-2.5 15 0 18' },
  { id: 'database', path: 'M5 6c0 1.7 3.1 3 7 3s7-1.3 7-3-3.1-3-7-3-7 1.3-7 3zm0 0v12c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3' },
  { id: 'chat', path: 'M4 5h16v11H9l-5 4V5z' },
  { id: 'gear', path: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zm0-5v2m0 14v2m9-9h-2M5 12H3m15.4-6.4-1.4 1.4M7 17l-1.4 1.4m12.8 0L17 17M7 7 5.6 5.6' },
  { id: 'heart', path: 'M12 20s-7-4.5-8.5-9A4.8 4.8 0 0 1 12 6.6 4.8 4.8 0 0 1 20.5 11C19 15.5 12 20 12 20z' },
] as const;

export const PIXEL_BOT_BUILTIN_ICON_MAP: ReadonlyMap<string, string> = new Map(
  PIXEL_BOT_BUILTIN_ICON_META.map((item) => [item.id, item.path]),
);

export type Rgb = readonly [number, number, number];

export function hexToRgb(hex: string): Rgb {
  const norm = normalizePixelBotHex(hex) ?? '#2563eb';
  const h = norm.slice(1);
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

export function rgbToHex(rgb: Rgb): string {
  const ch = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return `#${ch(rgb[0])}${ch(rgb[1])}${ch(rgb[2])}`;
}

export function shadeRgb(rgb: Rgb, factor: number): string {
  if (factor < 1) {
    return `rgb(${Math.round(rgb[0] * factor)},${Math.round(rgb[1] * factor)},${Math.round(rgb[2] * factor)})`;
  }
  const lift = Math.min(1, factor - 1);
  return `rgb(${Math.round(rgb[0] + (255 - rgb[0]) * lift)},${Math.round(rgb[1] + (255 - rgb[1]) * lift)},${Math.round(rgb[2] + (255 - rgb[2]) * lift)})`;
}

/** Lift a body color into a high-luminance phosphor LED pair (`hex` + bright `core`). */
export function deriveLedFromHex(hex: string): { hex: string; core: string } {
  const [r, g, b] = hexToRgb(hex);
  const bright: Rgb = [
    Math.round(r + (255 - r) * 0.42),
    Math.round(g + (255 - g) * 0.42),
    Math.round(b + (255 - b) * 0.42),
  ];
  const core: Rgb = [
    Math.round(r + (255 - r) * 0.85),
    Math.round(g + (255 - g) * 0.85),
    Math.round(b + (255 - b) * 0.85),
  ];
  return { hex: rgbToHex(bright), core: rgbToHex(core) };
}

export function resolveLedPalette(ledColor: string, bodyColor: string): { hex: string; core: string } {
  const key = ledColor.trim().toLowerCase();
  if (key === 'match') return deriveLedFromHex(bodyColor);
  const preset = PIXEL_BOT_LED_META.find((p) => p.id === key);
  if (preset) return { hex: preset.hex, core: preset.core };
  const customHex = normalizePixelBotHex(key);
  if (customHex) return deriveLedFromHex(customHex);
  return { hex: '#38e8ff', core: '#ebfdff' };
}

/**
 * Resolve any partial `BotAvatar` + agent `slug` + `color` into a complete,
 * valid `ResolvedPixelBotConfig` ready for immediate rendering.
 */
export function resolvePixelBotConfig(
  slug: string,
  color?: string | null,
  avatar?: BotAvatar | null,
): ResolvedPixelBotConfig {
  const norm = normalizeBotAvatar(avatar);
  const resolvedColor =
    norm?.color ?? normalizePixelBotHex(color) ?? defaultPixelBotColorForSlug(slug);

  return {
    shape: norm?.shape ?? defaultPixelBotShapeForSlug(slug),
    color: resolvedColor,
    finish: norm?.finish ?? 'ceramic',
    gridSize: norm?.grid_size ?? 28,
    ledColor: norm?.led_color ?? 'cyan',
    displayMode: norm?.display_mode ?? 'eyes',
    eyeStyle: norm?.eye_style ?? 'blocks',
    workStyle: norm?.work_style ?? 'scan',
    iconName: norm?.icon_name ?? 'code',
  };
}
