// FNV-1a-ish string hash → stable 32-bit int. Same label always hashes the same,
// so an entity keeps its color across renders/sessions.
function hashLabel(seed: string): number {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  }
  return Math.abs(hash);
}

export interface ChalkColors {
  background: string;
  foreground: string;
  border: string;
}

export function chalkColors(label: string): ChalkColors {
  const hash = hashLabel(label || "?");
  const hue = hash % 360;
  const sat = 35 + (hash % 12);
  const lift = (hash >> 3) % 10;
  return {
    background: `hsl(${hue} ${sat}% ${77 + lift}%)`,
    foreground: `hsl(${hue} ${Math.min(sat + 10, 82)}% 27%)`,
    border: `hsl(${hue} ${sat}% ${65 + lift}%)`,
  };
}

/**
 * Text and glyph ink in a label's chalk hue that reads in both themes: a deep
 * shade on light surfaces, a bright shade of the same hue on dark ones. A CSS
 * `light-dark()` pair, so it needs `color-scheme` set on the page (it is).
 * `chalkColors().foreground` is 27% lightness: near-black in dark mode.
 */
export function chalkInk(label: string): string {
  const hash = hashLabel(label || "?");
  const hue = hash % 360;
  const sat = Math.min(35 + (hash % 12) + 25, 75);
  return `light-dark(hsl(${hue} ${sat}% 36%), hsl(${hue} ${sat}% 74%))`;
}

/**
 * The solid fill of a person's avatar (Avatar v2): one of the eight glyph-ring
 * hues (`--color-glyph-ring-*` light values), white initials on top. Seed it
 * with the email, so a rename keeps the colour on web and mobile.
 */
export const AVATAR_FILLS: readonly string[] = [
  "hsl(220 8% 50%)",
  "hsl(4 46% 53%)",
  "hsl(24 60% 46%)",
  "hsl(46 62% 37%)",
  "hsl(84 42% 37%)",
  "hsl(212 46% 50%)",
  "hsl(275 34% 56%)",
  "hsl(318 40% 52%)",
];

/** The initials on every avatar fill, in both themes. */
export const AVATAR_INK = "hsl(0 0% 100%)";

export function avatarFill(seed: string): string {
  return AVATAR_FILLS[hashLabel(seed.trim().toLowerCase() || "?") % AVATAR_FILLS.length];
}
