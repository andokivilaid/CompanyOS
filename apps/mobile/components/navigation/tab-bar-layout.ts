/**
 * Geometry of `FloatingTabCapsule` (`FloatingTabBar.tsx`), the segmented
 * capsule the switcher sheets pin at their bottom (`PinnedBar`). The root tab
 * bar that first used it is gone (COR-161), and with it the tab-screen
 * clearance helpers.
 */

/** Height of the floating capsule (icon over label). */
export const FLOATING_BAR_HEIGHT = 60;

/** Segment width for 3+ tabs (3 × 104 + 8pt padding = 320pt, fits a 360pt phone). */
export const FLOATING_TAB_WIDTH = 104;

/** Roomier segment width for 2-tab switchers (Agent/Model, Accounts/Projects). */
export const FLOATING_TAB_WIDTH_PAIR = 116;

/** Dynamic Type cap so a 13.5pt/18pt label never clips inside the 60pt capsule. */
export const FLOATING_TAB_MAX_FONT_SCALE = 1.2;

/** Segment width for a capsule holding `count` tabs. */
export function floatingTabWidth(count: number): number {
  return count <= 2 ? FLOATING_TAB_WIDTH_PAIR : FLOATING_TAB_WIDTH;
}
