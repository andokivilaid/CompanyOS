/**
 * Touch-target sizing. Apple HIG and Material both ask for a 44pt (48dp)
 * minimum. Small visual boxes keep their size and grow their touch area with
 * `hitSlop` instead.
 *
 * Pure (no React Native import) so `bun test` can pin the numbers.
 */

/** The minimum touch target on every platform, in points. */
export const MIN_TOUCH_TARGET = 44;

export type HitSlopInsets = { top: number; bottom: number; left: number; right: number };

/** Slop on each side that grows a `box`-point edge to `min` points. */
export function slopToReach(box: number, min: number = MIN_TOUCH_TARGET): number {
  return Math.max(0, Math.ceil((min - box) / 2));
}

/** Phone box sizes of `Button` (`components/ui/button.tsx` `size` variants). */
export const BUTTON_BOX = {
  default: { height: 44 },
  sm: { height: 40 },
  lg: { height: 48 },
  xl: { height: 52 },
  icon: { height: 44, width: 44 },
  'icon-lg': { height: 44, width: 44 },
  'icon-xl': { height: 56, width: 56 },
  'icon-md': { height: 40, width: 40 },
  'icon-sm': { height: 32, width: 32 },
} as const;

export type ButtonSize = keyof typeof BUTTON_BOX;

/**
 * The hit slop a `Button` gets when the caller passes none.
 *
 * - Square icon sizes under 44pt grow to 44pt on every side (`icon-md` 2pt).
 * - `icon-sm` (32pt, the chat-message actions) grows 6pt above and below to
 *   reach 44pt, and 4pt at the sides: those actions sit 2pt apart, and a wider
 *   slop would take taps from the neighbour's visible box.
 * - Text sizes under 44pt (`sm`, 40pt) grow vertically only; their width comes
 *   from the label.
 *
 * A `Button` whose `className` overrides its box (`h-auto w-auto`) still gets
 * this default; pass an explicit `hitSlop` there.
 */
export function defaultButtonHitSlop(size: ButtonSize | null | undefined): HitSlopInsets | undefined {
  const key: ButtonSize = size ?? 'default';
  if (key === 'icon-sm') return { top: 6, bottom: 6, left: 4, right: 4 };
  const box = BUTTON_BOX[key];
  const vertical = slopToReach(box.height);
  const horizontal = 'width' in box ? slopToReach(box.width) : 0;
  if (vertical === 0 && horizontal === 0) return undefined;
  return { top: vertical, bottom: vertical, left: horizontal, right: horizontal };
}
