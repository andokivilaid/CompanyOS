import { DarkTheme, DefaultTheme, type Theme } from 'expo-router/react-navigation';

import { parseHsl } from './hsl';

/**
 * Adds an alpha channel to a THEME `hsl(H S% L%)` string, producing the
 * legacy comma form `hsla(H, S%, L%, alpha)`.
 *
 * It MUST be the comma form. React Native's color parser
 * (`@react-native/normalize-colors`) accepts space-separated `hsl(H S% L%)`
 * but REJECTS the CSS Color Level 4 slash-alpha syntax
 * `hsl(H S% L% / A)` — `normalizeColor()` returns null and the style is
 * dropped, so the element renders fully transparent with no error and no
 * warning. An earlier version of this function emitted the slash form; every
 * translucent surface in the app silently rendered nothing.
 * `lib/utils/theme.test.ts` pins this against the real parser.
 *
 * The single home for this — callers that need a translucent THEME/accent
 * color import it from here instead of reimplementing it locally.
 * `lib/theme-colors.ts` re-exports it for its existing internal callers.
 */
export function withAlpha(hslColor: string, alpha: number): string {
  const { h, s, l } = parseHsl(hslColor, 'withAlpha');
  return `hsla(${h}, ${s}%, ${l}%, ${alpha})`;
}

/**
 * Converts a THEME `hsl(H S% L%)` string to `#rrggbb`, or `#rrggbbaa` when
 * `alpha` (0–1) is given — the native equivalent of `withAlpha`.
 *
 * For native renderers that cannot read hsl: `@expo/ui` SwiftUI modifiers
 * (`background`, `tint`, …) decode colours natively and drop both
 * `hsl(...)` and UIKit semantic names like `secondarySystemFill` without an
 * error — the view just renders unfilled (seen on PlatformButton). The token
 * stays the source; this only changes its notation.
 */
export function toHexColor(hslColor: string, alpha?: number): string {
  const parts = parseHsl(hslColor, 'toHexColor');
  if (alpha !== undefined && !(alpha >= 0 && alpha <= 1)) {
    throw new Error(`toHexColor expects alpha between 0 and 1, received: ${alpha}`);
  }
  const h = Number(parts.h) / 360;
  const s = Number(parts.s) / 100;
  const l = Number(parts.l) / 100;

  const hueToChannel = (p: number, q: number, tIn: number) => {
    let t = tIn;
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };

  let r = l;
  let g = l;
  let b = l;
  if (s !== 0) {
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    r = hueToChannel(p, q, h + 1 / 3);
    g = hueToChannel(p, q, h);
    b = hueToChannel(p, q, h - 1 / 3);
  }

  const channel = (v: number) => Math.round(v * 255).toString(16).padStart(2, '0');
  return `#${channel(r)}${channel(g)}${channel(b)}${alpha === undefined ? '' : channel(alpha)}`;
}


type ThemePalette = {
  readonly background: string;
  readonly foreground: string;
  readonly card: string;
  readonly cardForeground: string;
  readonly popover: string;
  readonly popoverForeground: string;
  readonly primary: string;
  readonly primaryForeground: string;
  readonly secondary: string;
  readonly secondaryForeground: string;
  readonly muted: string;
  readonly mutedForeground: string;
  readonly accent: string;
  readonly accentForeground: string;
  readonly destructive: string;
  readonly destructiveForeground: string;
  readonly border: string;
  readonly input: string;
  readonly ring: string;
  readonly pane: string;
  readonly surface: string;
  readonly hover: string;
  readonly active: string;
  readonly focusRing: string;
  readonly chromeBackground: string;
  readonly foregroundStrong: string;
  readonly foregroundWeak: string;
  readonly sidebar: string;
  readonly sidebarForeground: string;
  readonly sidebarPrimary: string;
  readonly sidebarPrimaryForeground: string;
  readonly sidebarAccent: string;
  readonly sidebarAccentForeground: string;
  readonly sidebarBorder: string;
  readonly sidebarRing: string;
  readonly success: string;
  readonly warning: string;
  readonly radius: string;
};

type AccentPalette = {
  readonly blue: string;
  readonly yellow: string;
  readonly orange: string;
  readonly green: string;
  readonly purple: string;
  readonly red: string;
};

/**
 * Every value here is a transcription of the matching token in global.css.
 * global.css is the single source of color.
 * Do not introduce a value that has no token. Do not write a hex literal.
 * Verified against global.css by lib/utils/theme.test.ts, which reads
 * global.css at runtime and fails if either side drifts.
 */
export const THEME: {
  readonly light: ThemePalette;
  readonly dark: ThemePalette;
  readonly accent: {
    readonly light: AccentPalette;
    readonly dark: AccentPalette;
  };
  readonly chart: readonly [string, string, string, string, string];
} = {
  light: {
    background: 'hsl(210.1 90.1% 99.5%)', // --background
    foreground: 'hsl(211.1 5.3% 12.2%)', // --foreground
    card: 'hsl(210.1 23.5% 97.5%)', // --card
    cardForeground: 'hsl(211.1 5.3% 12.2%)', // --card-foreground
    popover: 'hsl(197.6 100% 99.8%)', // --popover
    popoverForeground: 'hsl(211.1 5.3% 12.2%)', // --popover-foreground
    primary: 'hsl(211.1 5.3% 12.2%)', // --primary
    primaryForeground: 'hsl(197.6 100% 99.8%)', // --primary-foreground
    secondary: 'hsl(210.1 13.3% 94.9%)', // --secondary
    secondaryForeground: 'hsl(211.1 5.3% 12.2%)', // --secondary-foreground
    muted: 'hsl(210.1 13.3% 94.9%)', // --muted
    mutedForeground: 'hsl(210.1 1.9% 40.1%)', // --muted-foreground
    accent: 'hsl(210.1 15.6% 95.9%)', // --accent
    accentForeground: 'hsl(211.1 5.3% 12.2%)', // --accent-foreground
    destructive: 'hsl(357.2 100% 45.3%)', // --destructive
    destructiveForeground: 'hsl(0 0% 98%)', // --destructive-foreground
    border: 'hsl(210.1 5.9% 87.7%)', // --border
    input: 'hsl(210.1 13.3% 94.9%)', // --input
    ring: 'hsl(204 100% 50%)', // --ring
    pane: 'hsl(210.1 90.1% 99.5%)', // --pane
    surface: 'hsl(210.1 47% 99%)', // --surface
    hover: 'hsla(0, 0%, 0%, 0.045)', // --hover
    active: 'hsla(0, 0%, 0%, 0.075)', // --active
    focusRing: 'hsl(204 100% 50%)', // --focus-ring (= var(--ring))
    chromeBackground: 'hsl(210.1 27.3% 98%)', // --chrome-background (= var(--sidebar))
    foregroundStrong: 'hsl(211.1 5.3% 12.2%)', // --foreground-strong (= var(--foreground))
    foregroundWeak: 'hsl(210.1 1.9% 40.1%)', // --foreground-weak (= var(--muted-foreground))
    sidebar: 'hsl(210.1 27.3% 98%)', // --sidebar
    sidebarForeground: 'hsl(211.1 5.3% 12.2%)', // --sidebar-foreground
    sidebarPrimary: 'hsl(211.1 5.3% 12.2%)', // --sidebar-primary
    sidebarPrimaryForeground: 'hsl(0 0% 100%)', // --sidebar-primary-foreground
    sidebarAccent: 'hsl(210.1 12.9% 94.3%)', // --sidebar-accent
    sidebarAccentForeground: 'hsl(211.1 5.3% 12.2%)', // --sidebar-accent-foreground
    sidebarBorder: 'hsl(210.1 6.7% 89.9%)', // --sidebar-border
    sidebarRing: 'hsl(204 100% 50%)', // --sidebar-ring
    success: 'hsl(138.6 95.3% 22.8%)', // --success
    warning: 'hsl(38.2 92% 36.8%)', // --warning
    radius: '0.625rem', // --radius
  },
  dark: {
    background: 'hsl(0 0% 0%)', // --background
    foreground: 'hsl(0 0% 100%)', // --foreground
    card: 'hsl(239.9 3.6% 11.4%)', // --card
    cardForeground: 'hsl(0 0% 100%)', // --card-foreground
    popover: 'hsl(239.9 3.6% 11.4%)', // --popover
    popoverForeground: 'hsl(0 0% 100%)', // --popover-foreground
    primary: 'hsl(0 0% 100%)', // --primary
    primaryForeground: 'hsl(0 0% 0%)', // --primary-foreground
    secondary: 'hsl(239.8 2.9% 14.4%)', // --secondary
    secondaryForeground: 'hsl(0 0% 100%)', // --secondary-foreground
    muted: 'hsl(239.9 3.6% 11.4%)', // --muted
    mutedForeground: 'hsl(239.8 2.7% 60.5%)', // --muted-foreground
    accent: 'hsl(239.7 2.1% 15.6%)', // --accent
    accentForeground: 'hsl(0 0% 100%)', // --accent-foreground
    destructive: 'hsl(358.8 100% 69.6%)', // --destructive
    destructiveForeground: 'hsl(0 0% 98%)', // --destructive-foreground
    border: 'hsl(239.8 2.5% 17.8%)', // --border
    input: 'hsl(239.8 2.5% 17.8%)', // --input
    ring: 'hsl(204 100% 50%)', // --ring
    pane: 'hsl(0 0% 0%)', // --pane
    surface: 'hsl(239.9 3.6% 11.4%)', // --surface
    hover: 'hsla(0, 0%, 100%, 0.06)', // --hover
    active: 'hsla(0, 0%, 100%, 0.1)', // --active
    focusRing: 'hsl(204 100% 50%)', // --focus-ring (= var(--ring))
    chromeBackground: 'hsl(0 0% 0%)', // --chrome-background (= var(--sidebar))
    foregroundStrong: 'hsl(0 0% 100%)', // --foreground-strong (= var(--foreground))
    foregroundWeak: 'hsl(239.8 2.7% 60.5%)', // --foreground-weak (= var(--muted-foreground))
    sidebar: 'hsl(0 0% 0%)', // --sidebar
    sidebarForeground: 'hsl(0 0% 100%)', // --sidebar-foreground
    sidebarPrimary: 'hsl(0 0% 100%)', // --sidebar-primary
    sidebarPrimaryForeground: 'hsl(0 0% 0%)', // --sidebar-primary-foreground
    sidebarAccent: 'hsl(239.9 3.6% 11.4%)', // --sidebar-accent
    sidebarAccentForeground: 'hsl(0 0% 100%)', // --sidebar-accent-foreground
    sidebarBorder: 'hsl(239.8 2.5% 17.8%)', // --sidebar-border
    sidebarRing: 'hsl(204 100% 50%)', // --sidebar-ring
    success: 'hsl(135 70.5% 33.8%)', // --success
    warning: 'hsl(37.1 78.7% 45.9%)', // --warning
    radius: '0.625rem', // --radius
  },
  /**
   * Brand accents, per theme (J-7): light takes the contrast-safe values,
   * dark keeps the brighter ones. Read as `THEME.accent[tone].green` with
   * `useTone()`, never `THEME.light.accent` / `THEME.dark.accent` (those keys
   * are the unrelated semantic `--accent` token above).
   */
  accent: {
    light: {
      blue: 'hsl(208.9 82.5% 50.1%)', // --kortix-blue
      yellow: 'hsl(47.7 97.5% 31.6%)', // --kortix-yellow
      orange: 'hsl(38.2 92% 36.8%)', // --kortix-orange
      green: 'hsl(138.6 95.3% 22.8%)', // --kortix-green
      purple: 'hsl(270.3 42% 60.5%)', // --kortix-purple
      red: 'hsl(354.1 81.7% 42%)', // --kortix-red
    },
    dark: {
      blue: 'hsl(210 93% 56.9%)', // --kortix-blue
      yellow: 'hsl(48 100% 40%)', // --kortix-yellow
      orange: 'hsl(37.1 78.7% 45.9%)', // --kortix-orange
      green: 'hsl(135 70.5% 33.8%)', // --kortix-green
      purple: 'hsl(270 51.3% 67.1%)', // --kortix-purple
      red: 'hsl(360 85.3% 62%)', // --kortix-red
    },
  },
  /**
   * The data-viz ramp, `--chart-1..5` (index 0 is `--chart-1`). Theme-invariant:
   * global.css declares each step identical in both scopes.
   * Charts only; `components/genui/components/charts.tsx` picks the order.
   */
  chart: [
    'hsl(47 100% 59.4%)', // --chart-1
    'hsl(36.4 100% 49.8%)', // --chart-2
    'hsl(30.1 100% 44.1%)', // --chart-3
    'hsl(24.7 100% 36.7%)', // --chart-4
    'hsl(23.8 100% 29.6%)', // --chart-5
  ],
};

/**
 * Motion tokens — a transcription of apps/web/src/app/globals.css
 * `--duration-*` / `--ease-*`, pinned by lib/utils/theme.test.ts.
 *
 * React Native cannot read CSS variables for animation timing, so these are
 * plain numbers. Durations are milliseconds. Easings are cubic-bezier control
 * points `[x1, y1, x2, y2]`; spread them into Reanimated:
 * `withTiming(v, { duration: MOTION.duration.normal, easing: Easing.bezier(...MOTION.easing.default) })`.
 */
export const MOTION = {
  duration: {
    fast: 100, // --duration-fast
    normal: 150, // --duration-normal
    moderate: 200, // --duration-moderate
    slow: 300, // --duration-slow
    slower: 500, // --duration-slower
  },
  easing: {
    default: [0.2, 0, 0, 1], // --ease-default
    in: [0.4, 0, 1, 1], // --ease-in
    out: [0, 0, 0.2, 1], // --ease-out
    inOut: [0.4, 0, 0.2, 1], // --ease-in-out
  },
} as const satisfies {
  duration: Record<string, number>;
  easing: Record<string, readonly [number, number, number, number]>;
};

/**
 * React Navigation chrome (headers, tab bars, etc.). Derived from THEME —
 * never restate a color literal here. `...DefaultTheme` / `...DarkTheme`
 * supply the non-color `fonts` contract React Navigation's `Theme` type
 * requires; `colors` is fully overridden from THEME so no untokened value
 * (e.g. the RN-default iOS blue) survives the spread.
 */
export const NAV_THEME: Record<'light' | 'dark', Theme> = {
  light: {
    ...DefaultTheme,
    colors: {
      background: THEME.light.background,
      border: THEME.light.border,
      card: THEME.light.card,
      notification: THEME.light.destructive,
      primary: THEME.light.primary,
      text: THEME.light.foreground,
    },
  },
  dark: {
    ...DarkTheme,
    colors: {
      background: THEME.dark.background,
      border: THEME.dark.border,
      card: THEME.dark.card,
      notification: THEME.dark.destructive,
      primary: THEME.dark.primary,
      text: THEME.dark.foreground,
    },
  },
};
