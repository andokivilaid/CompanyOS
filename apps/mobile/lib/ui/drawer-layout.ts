/**
 * drawer-layout — the project drawer's geometry (`ProjectScreen`): how wide
 * the sidebar is, how the page on top of it turns into a peek card, and where
 * a swipe may open it.
 *
 * The model is the Claude and ChatGPT iOS sidebar (Jay, 2026-11-11, and
 * 2026-11-15: "the kortix sidebar is flat"): the sidebar lies still, BEHIND
 * the page (`drawerType="back"`); the page slides over it as a card with
 * rounded corners and a soft shadow, and a strip of it stays visible at the
 * right edge. A tap or a swipe on that strip closes the drawer. While the card
 * covers the sidebar, the sidebar darkens (`sidebarDim`): two layers, not one
 * sheet moving sideways.
 *
 * That is iOS. Android has no peek card: its drawer is an overlay as wide as
 * the phone that slides over the page (`androidDrawerWidth`). Its surface is
 * solid: see-through needs a full-screen blur on every frame of the slide to
 * keep the rows readable, and a mid-range phone drops frames on it.
 *
 * Pure data: unit-tested under `bun test` (`drawer-layout.test.ts`).
 */

import { PROJECT_ARTIFACTS_ROUTE, PROJECT_VIEW_ROUTE } from '@/lib/session/project-stack';

/** The sidebar's share of the window on a phone in portrait. */
export const DRAWER_WIDTH_FRACTION = 0.82;
/**
 * The widest the sidebar gets: a large phone, landscape and iPad keep a fixed
 * sidebar instead of a stretched one.
 */
export const DRAWER_MAX_WIDTH = 360;
/** The narrowest the peek strip may get, so a tap target to close always remains. */
export const DRAWER_MIN_PEEK = 56;

/**
 * The sidebar width in points for a window `windowWidth` points wide:
 * 82% of it, capped at 360, and never so wide that the peek strip drops under
 * 56pt. A 393pt iPhone gets 322 (71pt peek), a 440pt Pro Max 360 (80pt peek),
 * landscape and iPad 360.
 */
export function projectDrawerWidth(windowWidth: number): number {
  if (!(windowWidth > 0)) return 0;
  const width = Math.min(Math.round(windowWidth * DRAWER_WIDTH_FRACTION), DRAWER_MAX_WIDTH);
  return Math.max(0, Math.min(width, windowWidth - DRAWER_MIN_PEEK));
}

/** From this window width on, Android keeps the 360dp sidebar: a tablet, an unfolded phone, landscape. */
export const ANDROID_DRAWER_FULL_WIDTH_BELOW = 600;
/**
 * The Android drawer (Jay, 2026-12-29): an overlay that slides over the page
 * from the left, not a sidebar behind it. On a phone it is as wide as the
 * window, so no strip of the page is left to tap: a close button, Back and a
 * leftward swipe close it.
 */
export function androidDrawerWidth(windowWidth: number): number {
  if (!(windowWidth > 0)) return 0;
  return windowWidth < ANDROID_DRAWER_FULL_WIDTH_BELOW ? windowWidth : DRAWER_MAX_WIDTH;
}

/**
 * The peek card's corner radius once the drawer is open: close to the
 * display corners of a current iPhone (44–55pt), so the card reads as the
 * screen itself moved aside. iOS only.
 */
export const PEEK_CARD_RADIUS = 55;
/**
 * The veil over the open card: the page's own colour at this alpha, so the
 * page's content fades toward the surface (Claude iOS; Jay, 2026-11-11). Not
 * an ink dim: a dark overlay turned the card grey beside the sidebar. The
 * card does not scale either: a smaller card left a gap that showed its
 * shadow as a band.
 */
export const PEEK_CARD_VEIL = 0.5;

/** The radius is full at progress 1/RAMP: 8 → 12.5% open. */
export const PEEK_CARD_RADIUS_RAMP = 8;

export interface PeekCardFrame {
  borderRadius: number;
  /** Alpha of the page-colour veil over the card's content. */
  veil: number;
}

/**
 * The card's frame at drawer `progress` (0 closed, 1 open). The card reaches
 * its full radius within the first eighth of the travel (`PEEK_CARD_RADIUS_RAMP`),
 * as the Claude iOS card does (Jay, 2026-11-15): a radius that grew over the
 * whole travel left the card square-cornered while it covered the sidebar, so
 * it read as a flat page, not a card. A ramp, not a step: a display whose
 * corners are under 44pt (iPhone SE, iPad, many Android phones) would show a
 * 0 → 44 step. The ramp runs in the first ~50ms of an opening tap and the
 * last ~110ms of a closing one, so Reduce Motion needs no other path. The veil is linear in progress, so it tracks the
 * finger during a swipe and the timed curve during a tap.
 *
 * A worklet: `DrawerPeekCard` calls it on the UI thread every frame.
 */
export function peekCardFrame(progress: number, radius: number): PeekCardFrame {
  'worklet';
  const p = Math.min(1, Math.max(0, progress));
  return { borderRadius: Math.min(1, p * PEEK_CARD_RADIUS_RAMP) * radius, veil: p * PEEK_CARD_VEIL };
}

/**
 * The sidebar's dim under the card: black at this alpha when the card fully
 * covers it, none when the drawer is open. Light 0.45 is the value measured
 * frame by frame from the Claude iOS app (sidebar #f0f0ee → #8c8c8a at drawer
 * progress ≈ 0.06, the card almost closed). Dark gets more: black over a
 * near-black surface shows less.
 */
export const SIDEBAR_DIM = { light: 0.45, dark: 0.6 } as const;

/**
 * The sidebar dim's alpha at drawer `progress` (0 closed, 1 open): linear,
 * so it tracks the finger during a swipe and the timed curve during a tap.
 * It is a fade, not motion, so Reduce Motion keeps it.
 *
 * A worklet: `DrawerSidebarDim` calls it on the UI thread every frame.
 */
export function sidebarDim(progress: number, max: number): number {
  'worklet';
  const p = Math.min(1, Math.max(0, progress));
  return (1 - p) * max;
}

/**
 * Screen-edge bezel width (pt) for routes with selectable text or horizontal
 * scrollers (`view` threads/tools and `artifacts`): narrow enough that dragging
 * a text-selection handle or scrolling sideways never accidentally opens the
 * sidebar, while a crisp edge swipe still opens it reliably.
 */
export const DRAWER_EDGE_BEZEL_WIDTH = 28;

/**
 * Android screen-edge bezel width (dp) for `view` and `artifacts`: clears the
 * system Gesture Back zone (24–32dp) so a left-edge swipe reliably opens the
 * sidebar instead of being intercepted by OS Back.
 */
export const ANDROID_DRAWER_EDGE_BEZEL_WIDTH = 56;

function isAndroidRuntime(): boolean {
  try {
    // Loaded lazily so pure unit tests (Bun) can import this module without
    // mocking `react-native`. Metro resolves `require('react-native')` on device.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Platform } = require('react-native') as { Platform?: { OS?: string } };
    return Platform?.OS === 'android';
  } catch {
    return false;
  }
}

/**
 * How far from the left edge a rightward swipe may start to open the drawer,
 * for the project route on top (`topRoute`).
 * - Every route without horizontal scrollers or selectable document copy: the whole page.
 * - `view` (a thread or a tool page) and `artifacts`: a 28pt screen-edge bezel
 *   on iOS (56dp on Android to clear the system Gesture Back zone), so
 *   rightward text-selection handle drags and horizontal scrollers keep the rest.
 * - `page` (a sub-page) never gets here: its left edge is the iOS swipe-back
 *   (`projectEdgeGesture`), and the drawer's swipe is off.
 */
export function drawerSwipeEdgeWidth(topRoute: string | null, windowWidth: number, os?: string): number {
  const clampedWidth = Math.max(0, Math.round(windowWidth));
  if (topRoute === PROJECT_VIEW_ROUTE || topRoute === PROJECT_ARTIFACTS_ROUTE) {
    const bezel = (os ? os === 'android' : isAndroidRuntime())
      ? ANDROID_DRAWER_EDGE_BEZEL_WIDTH
      : DRAWER_EDGE_BEZEL_WIDTH;
    return Math.min(bezel, clampedWidth);
  }
  return clampedWidth;
}

/**
 * While the drawer is closed, its pan activates only on a rightward move of
 * this many points and fails on a leftward one: a left swipe on the page
 * (scrolling a code block forward, a swipe action on a row) never starts the
 * drawer. Open, the library's default (5pt either way) closes it.
 */
export const DRAWER_OPEN_ACTIVATION = 12;
export const DRAWER_OPEN_FAIL_LEFT = -8;
