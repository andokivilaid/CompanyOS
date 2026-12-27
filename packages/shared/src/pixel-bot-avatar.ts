/**
 * Canonical contract for Kortix's Sculptured Pixel Bot agent/bot avatar.
 *
 * One source of truth shared across `@kortix/manifest-schema`,
 * `@kortix/api-contract`, `apps/api`, and `@kortix/ui`. Zero DOM or React
 * dependencies so Node, Bun, and browser runtimes all read the same rules.
 */

/** All 40 original non-Devin sculptured pixel silhouettes (Pack 1: 01–20, Pack 2: 21–40). */
export const PIXEL_BOT_SHAPE_IDS = [
  // Pack 1 (01–20)
  'soft-pod',
  'studio-pod',
  'halo-crown',
  'vinyl-neko',
  'sprout-dome',
  'fluted-arch',
  'faceted-gem',
  'puffy-pillow',
  'astro-helmet',
  'wavy-toy',
  'jelly-frame',
  'cloud-clover',
  'crest-badge',
  'stacked-totem',
  'soft-diamond',
  'aero-capsule',
  'bear-vinyl',
  'aero-wings',
  'crown-crest',
  'hex-pill',
  // Pack 2 (21–40)
  'bunny-pod',
  'fox-ears',
  'dino-crest',
  'owl-tuft',
  'frog-dome',
  'retro-tv',
  'pocket-egg',
  'deep-diver',
  'cozy-beanie',
  'boombox-pod',
  'saturn-orb',
  'crescent-moon',
  'samurai-crest',
  'star-plush',
  'mecha-visor',
  'wave-lantern',
  'lotus-bloom',
  'acorn-cap',
  'ribbon-bow',
  'twin-antenna',
] as const;

export type PixelBotShapeId = (typeof PIXEL_BOT_SHAPE_IDS)[number];

/** Six clean badge silhouettes highlighted for Icon Mode. */
export const PIXEL_BOT_ICON_FRAME_IDS: readonly PixelBotShapeId[] = [
  'soft-pod',
  'puffy-pillow',
  'faceted-gem',
  'astro-helmet',
  'crest-badge',
  'hex-pill',
] as const;

/**
 * Six pixel-sculpt finishes:
 * - Five 3D distance-field shaded finishes (`ceramic`, `voxel`, `dither`, `metal`, `stealth`)
 * - One crisp flat 2D pixel-art finish (`flat2d`)
 */
export const PIXEL_BOT_FINISHES = ['ceramic', 'voxel', 'dither', 'metal', 'stealth', 'flat2d'] as const;
export type PixelBotFinish = (typeof PIXEL_BOT_FINISHES)[number];

/** Supported pixel grid resolutions (width & height in logical pixels). */
export const PIXEL_BOT_GRID_SIZES = [20, 24, 28, 32, 36] as const;
export type PixelBotGridSize = (typeof PIXEL_BOT_GRID_SIZES)[number];

/** What Layer 4 renders when the bot is idle. Working status overrides with `work_style`. */
export const PIXEL_BOT_DISPLAY_MODES = ['eyes', 'icon'] as const;
export type PixelBotDisplayMode = (typeof PIXEL_BOT_DISPLAY_MODES)[number];

/** Eight square-pixel idle eye expressions. */
export const PIXEL_BOT_EYE_STYLES = ['blocks', 'ovals', 'wink', 'happy', 'hearts', 'cat', 'visor', 'chill'] as const;
export type PixelBotEyeStyle = (typeof PIXEL_BOT_EYE_STYLES)[number];

/** Four animated working states when the bot has an active run. */
export const PIXEL_BOT_WORK_STYLES = ['scan', 'wave', 'bounce', 'sweep'] as const;
export type PixelBotWorkStyle = (typeof PIXEL_BOT_WORK_STYLES)[number];

/** Named LED glow presets (`match` derives a bright phosphor tint from the body color). */
export const PIXEL_BOT_LED_PRESETS = ['cyan', 'amber', 'mint', 'rose', 'white', 'match'] as const;
export type PixelBotLedPreset = (typeof PIXEL_BOT_LED_PRESETS)[number];

/** Built-in zero-bundle crisp icons usable in Icon Mode alongside all Kortix Phosphor glyphs. */
export const PIXEL_BOT_BUILTIN_ICONS = [
  'code',
  'terminal',
  'bolt',
  'spark',
  'shield',
  'rocket',
  'brain',
  'globe',
  'database',
  'chat',
  'gear',
  'heart',
] as const;
export type PixelBotBuiltinIcon = (typeof PIXEL_BOT_BUILTIN_ICONS)[number];

/** `#rgb` or `#rrggbb` hex color string. */
export const PIXEL_BOT_HEX_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/** Valid icon identifier: built-in icon slug or PascalCase Kortix Phosphor glyph name. */
export const PIXEL_BOT_ICON_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

/** Default vivid hex palette for deterministic fallback when an agent has no custom color. */
export const PIXEL_BOT_DEFAULT_PALETTE = [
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
] as const;

/**
 * Serialized avatar configuration stored on `agents.<slug>.avatar` in
 * `kortix.yaml` and carried on `Bot.avatar` / `RuntimeAgentConfig.avatar`.
 *
 * Every field is optional so partial configs compose cleanly with deterministic
 * defaults derived from the agent slug and `color`.
 */
export interface BotAvatar {
  kind?: 'pixel-bot';
  shape?: PixelBotShapeId;
  color?: string;
  finish?: PixelBotFinish;
  grid_size?: PixelBotGridSize;
  led_color?: string;
  display_mode?: PixelBotDisplayMode;
  eye_style?: PixelBotEyeStyle;
  work_style?: PixelBotWorkStyle;
  icon_name?: string;
}

const SHAPE_SET = new Set<string>(PIXEL_BOT_SHAPE_IDS);
const FINISH_SET = new Set<string>(PIXEL_BOT_FINISHES);
const GRID_SET = new Set<number>(PIXEL_BOT_GRID_SIZES);
const DISPLAY_MODE_SET = new Set<string>(PIXEL_BOT_DISPLAY_MODES);
const EYE_SET = new Set<string>(PIXEL_BOT_EYE_STYLES);
const WORK_SET = new Set<string>(PIXEL_BOT_WORK_STYLES);
const LED_PRESET_SET = new Set<string>(PIXEL_BOT_LED_PRESETS);

/** Normalize `#rgb` or `#rrggbb` to lowercase `#rrggbb`, or null when invalid. */
export function normalizePixelBotHex(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  if (!PIXEL_BOT_HEX_RE.test(trimmed)) return null;
  if (trimmed.length === 4) {
    return `#${trimmed[1]}${trimmed[1]}${trimmed[2]}${trimmed[2]}${trimmed[3]}${trimmed[3]}`;
  }
  return trimmed;
}

/** True when `value` is a valid LED preset name or `#rgb` / `#rrggbb` hex string. */
export function isValidPixelBotLedColor(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim().toLowerCase();
  return LED_PRESET_SET.has(trimmed) || PIXEL_BOT_HEX_RE.test(trimmed);
}

/** Stable 32-bit FNV-1a hash used for deterministic fallback shapes and colors. */
export function fnv1a32(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Deterministic default pixel-bot shape for an agent slug. */
export function defaultPixelBotShapeForSlug(slug: string): PixelBotShapeId {
  const idx = fnv1a32(slug || 'bot') % PIXEL_BOT_SHAPE_IDS.length;
  return PIXEL_BOT_SHAPE_IDS[idx] ?? 'soft-pod';
}

/** Deterministic default body hex color for an agent slug. */
export function defaultPixelBotColorForSlug(slug: string): string {
  const idx = fnv1a32(`color:${slug || 'bot'}`) % PIXEL_BOT_DEFAULT_PALETTE.length;
  return PIXEL_BOT_DEFAULT_PALETTE[idx] ?? '#2563eb';
}

/**
 * Sanitize an unknown value (from YAML, API input, or legacy storage) into a
 * canonical `BotAvatar`, or `null` when empty or not an object.
 */
export function normalizeBotAvatar(raw: unknown): BotAvatar | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const out: BotAvatar = {};

  if (obj.kind === 'pixel-bot') out.kind = 'pixel-bot';
  if (typeof obj.shape === 'string' && SHAPE_SET.has(obj.shape)) {
    out.shape = obj.shape as PixelBotShapeId;
  }
  const color = normalizePixelBotHex(obj.color);
  if (color) out.color = color;
  if (typeof obj.finish === 'string' && FINISH_SET.has(obj.finish)) {
    out.finish = obj.finish as PixelBotFinish;
  }
  if (typeof obj.grid_size === 'number' && GRID_SET.has(obj.grid_size)) {
    out.grid_size = obj.grid_size as PixelBotGridSize;
  }
  if (typeof obj.led_color === 'string') {
    const trimmed = obj.led_color.trim().toLowerCase();
    if (LED_PRESET_SET.has(trimmed)) out.led_color = trimmed;
    else {
      const hex = normalizePixelBotHex(trimmed);
      if (hex) out.led_color = hex;
    }
  }
  if (typeof obj.display_mode === 'string' && DISPLAY_MODE_SET.has(obj.display_mode)) {
    out.display_mode = obj.display_mode as PixelBotDisplayMode;
  }
  if (typeof obj.eye_style === 'string' && EYE_SET.has(obj.eye_style)) {
    out.eye_style = obj.eye_style as PixelBotEyeStyle;
  }
  if (typeof obj.work_style === 'string' && WORK_SET.has(obj.work_style)) {
    out.work_style = obj.work_style as PixelBotWorkStyle;
  }
  if (typeof obj.icon_name === 'string') {
    const trimmed = obj.icon_name.trim();
    if (PIXEL_BOT_ICON_NAME_RE.test(trimmed)) out.icon_name = trimmed;
  }

  return Object.keys(out).length > 0 ? out : null;
}

/** Order-independent equality for two optional `BotAvatar` values. */
export function isEqualBotAvatar(a: BotAvatar | null | undefined, b: BotAvatar | null | undefined): boolean {
  const na = normalizeBotAvatar(a);
  const nb = normalizeBotAvatar(b);
  if (na === null && nb === null) return true;
  if (na === null || nb === null) return false;
  return (
    na.kind === nb.kind &&
    na.shape === nb.shape &&
    na.color === nb.color &&
    na.finish === nb.finish &&
    na.grid_size === nb.grid_size &&
    na.led_color === nb.led_color &&
    na.display_mode === nb.display_mode &&
    na.eye_style === nb.eye_style &&
    na.work_style === nb.work_style &&
    na.icon_name === nb.icon_name
  );
}
