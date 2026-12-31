/**
 * Streamed words fade in where they land. Each commit of the pacer
 * (`stream-pacer.ts`) is one step; a step starts faint and reaches full ink
 * `REVEAL_FADE_MS` later, so the end of the text is a soft moving edge.
 *
 * Positions count back from the end of the text: a step keeps its place while
 * the text before it is re-parsed. Pure, so every rule has a test.
 */
export const REVEAL_FADE_MS = 360;
/** A word is never fully invisible: its space is already taken in the line. */
const FADE_FLOOR = 0.08;

export interface RevealStep {
  /** Length of the text once this step was shown. */
  length: number;
  at: number;
}

/** Everything closer to the end than `upTo` (and past the previous entry) has this `alpha`. */
export interface RampStop {
  upTo: number;
  alpha: number;
}
export type RevealRamp = readonly RampStop[];

/** The steps still fading, newest first, as distances from the end of a text of `length`. */
export function revealRamp(steps: readonly RevealStep[], length: number, base: number, now: number): RevealRamp | null {
  const ramp: RampStop[] = [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const progress = (now - steps[i].at) / REVEAL_FADE_MS;
    if (progress >= 1) break;
    // Ease-out: the word is readable early and settles softly.
    const eased = 1 - (1 - Math.max(0, progress)) ** 2;
    const from = i > 0 ? steps[i - 1].length : base;
    ramp.push({ upTo: length - from, alpha: Math.round((FADE_FLOOR + (1 - FADE_FLOOR) * eased) * 100) / 100 });
  }
  return ramp.length > 0 ? ramp : null;
}

/** The ink of the character `fromEnd` characters before the end (1 = the last one). */
export function rampAlpha(ramp: RevealRamp | null | undefined, fromEnd: number): number {
  return ramp?.find((stop) => fromEnd <= stop.upTo)?.alpha ?? 1;
}

/** `color` with its own alpha multiplied by `alpha`. Takes hex, rgb(a) and hsl(a). */
export function fadeColor(color: string, alpha: number): string {
  if (alpha >= 1) return color;
  const hex = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(color);
  if (hex) {
    const own = hex[2] ? parseInt(hex[2], 16) / 255 : 1;
    return `#${hex[1]}${Math.round(own * alpha * 255).toString(16).padStart(2, '0')}`;
  }
  const fn = /^(rgb|hsl)a?\(([^)]+)\)$/i.exec(color);
  if (!fn) return color;
  const parts = fn[2].split(/[\s,/]+/).filter(Boolean);
  const own = parts[3] === undefined ? 1 : parts[3].endsWith('%') ? parseFloat(parts[3]) / 100 : parseFloat(parts[3]);
  return `${fn[1]}a(${parts.slice(0, 3).join(', ')}, ${Math.round(own * alpha * 1000) / 1000})`;
}
