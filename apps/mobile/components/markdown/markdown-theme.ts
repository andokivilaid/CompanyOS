import { Platform } from 'react-native';
import { MONO_FONT_FAMILY } from '@/lib/utils/mono-font';
import { THEME, withAlpha } from '@/lib/utils/theme';

/** Monospace family for code: Roobert Mono, as on web (`lib/utils/mono-font.ts`). */
export const MONO_FONT = MONO_FONT_FAMILY;

/**
 * Every colour the markdown renderer paints, derived from THEME tokens the way
 * web's classes derive from its CSS variables (`text-foreground/95` →
 * `withAlpha(foreground, 0.95)`).
 */
export function markdownPalette(isDark: boolean) {
  const t = isDark ? THEME.dark : THEME.light;
  const accent = THEME.accent[isDark ? 'dark' : 'light'];
  return {
    /** Paragraphs and list items: full ink, as headings. */
    text: t.foreground,
    /** `text-foreground` — headings, strong, table cells. */
    strong: t.foreground,
    muted: t.mutedForeground,
    /** `decoration-muted-foreground/50` — del. */
    mutedDecoration: withAlpha(t.mutedForeground, 0.5),
    border: t.border,
    /** Links read as text with a quiet underline (Jay, 2026-12-22). */
    link: t.foreground,
    // Android draws the line one hairline thick, where 0.35 cannot be seen.
    linkDecoration: withAlpha(t.foreground, Platform.OS === 'android' ? 0.75 : 0.35),
    marker: t.foreground,
    /** `==text==`: a marker pen over the ink. */
    highlight: isDark ? withAlpha(accent.yellow, 0.45) : withAlpha(THEME.chart[0], 0.45),
    /** Find in chat: every match, and the one the reader is on. */
    findMatch: withAlpha(THEME.chart[1], isDark ? 0.3 : 0.25),
    findActive: withAlpha(THEME.chart[1], isDark ? 0.7 : 0.75),
    /** The bar beside a quote and the ring of an open task. */
    quoteBar: withAlpha(t.foreground, isDark ? 0.2 : 0.14),
    taskRing: withAlpha(t.foreground, isDark ? 0.35 : 0.28),
    onInk: t.background,
    /** Subtle hairline separator under table header and between rows. */
    tableHeaderBorder: withAlpha(t.foreground, isDark ? 0.22 : 0.16),
    tableRowBorder: withAlpha(t.foreground, isDark ? 0.12 : 0.09),
    /** `thead bg-muted` (kept for compatibility). */
    tableHeader: t.muted,
    /** Table body fill, so its edge fades start from an opaque colour. */
    tableBody: t.background,
    /** Code block and diagram: one flat grey card with the faintest edge. */
    codeFrame: withAlpha(t.foreground, isDark ? 0.07 : 0.035),
    codeEdge: withAlpha(t.foreground, isDark ? 0.09 : 0.06),
    /** Inline code and keys: a soft fill, no outline. */
    inlineCodeBg: withAlpha(t.foreground, isDark ? 0.13 : 0.075),
    /** Hex swatch: checkerboard `text-muted-foreground/30`, ring `ring-foreground/15`. */
    swatchChecker: withAlpha(t.mutedForeground, 0.3),
    swatchRing: withAlpha(t.foreground, 0.15),
    /** Image placeholder outline: `outline-black/10 dark:outline-white/10`. */
    imageOutline: withAlpha(t.foreground, 0.1),
  };
}

export type MarkdownPalette = ReturnType<typeof markdownPalette>;
