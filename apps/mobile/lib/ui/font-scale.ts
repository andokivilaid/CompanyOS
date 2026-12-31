/**
 * Dynamic Type caps for text inside a fixed-height control.
 *
 * A `Button` pill keeps its height (`h-9`, `h-11`) at every text size, so a
 * label that grows past the box is cut. A line that only just fits is cut too
 * (seen on iOS at 2.05): the glyphs do not sit in the middle of their line. Text outside a
 * fixed-height box is never capped.
 *
 * Pure (no React Native import) so `bun test` can pin the numbers.
 */

import { BUTTON_BOX } from './hit-target';
import { CONTROL_LABEL_MAX_FONT_SCALE } from './label-font-scale';
import mobileType from './type-scale.json';

/** Largest font scale at which a `lineHeight` line still fits a `box`-point control. */
export function maxFontScaleForBox(box: number, lineHeight: number): number {
  // Floor to 0.05 so rounding never pushes the line past the box.
  return Math.max(1, Math.floor((box / lineHeight) * 20) / 20);
}

/** A page, chat or sheet title: one line in a header row that keeps its height. */
export const HEADER_TITLE_MAX_FONT_SCALE = 1.25;

/** Label line heights by `Button` size (`text-sm` or the shared body role). */
const BUTTON_LABEL_LINE_HEIGHT = { sm: 20, default: 20, lg: mobileType.body.lineHeight, xl: mobileType.body.lineHeight } as const;

/** The scale that fits a button's box, never past the cap every control label has. */
const labelCap = (size: keyof typeof BUTTON_LABEL_LINE_HEIGHT) =>
  Math.min(CONTROL_LABEL_MAX_FONT_SCALE, maxFontScaleForBox(BUTTON_BOX[size].height, BUTTON_LABEL_LINE_HEIGHT[size]));

/**
 * `maxFontSizeMultiplier` for a label in a control as tall as a `Button`, by
 * size. A `Text` inside `Button` already has the cap (`label-font-scale.ts`);
 * pass this one where the control is not a `Button`.
 */
export const BUTTON_LABEL_MAX_FONT_SCALE = {
  sm: labelCap('sm'),
  default: labelCap('default'),
  lg: labelCap('lg'),
  xl: labelCap('xl'),
} as const;
