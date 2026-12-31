/**
 * The session transcript's scroll physics — a port of apps/web
 * `src/hooks/use-auto-scroll.ts` to a React Native `FlatList`. Pure; the
 * wiring lives in `components/session/SessionPage.tsx`.
 *
 * Follow the real content end, including measured composer clearance.
 *
 * THE RULE — follow. While `follow` is on, every layout change puts the list
 * back at the end. It turns off on reader intent (a drag, or a foreign scroll
 * away from the end such as the iOS status-bar tap) and on again when the
 * reader comes back to the end, taps the scroll-to-bottom button, or sends.
 *
 * THE MOTION — one per change. A send moves the list
 * by a whole turn in ONE animated scroll (a glide); a glide whose end moves in
 * flight is re-aimed, never cut short.
 */

/**
 * Clear space between the last line of the thread and the composer's top edge.
 * The composer is translucent (Liquid Glass on iOS): without it the last line
 * rests flush on the card and reads as text under the input. The saved copy
 * uses the same gap, so the text does not move when the live thread replaces it. 32pt (Jay,
 * 2026-12-21): the last turn's copy and ⋯ buttons sit clear of the input.
 */
export const LIST_END_GAP = 32;

/** Within this distance of the end the reader counts as AT the end. */
export const AT_END_PX = 4;
/** Distance from the end past which the button shows. */
export const CHEVRON_PX = 120;
/** A turn-sized move shorter than this is a cut, not a glide. */
export const GLIDE_MIN_PX = 80;
/** A glide has landed once its scroll events stop for this long. */
export const GLIDE_QUIET_MS = 120;
/** Hard stop for a glide that never reports landing. Web's value. */
export const GLIDE_MAX_MS = 1200;
/** How long a send's armed glide waits for the layout that carries its turn. */
export const SEND_GLIDE_ARM_MS = 1000;
/**
 * How long after an instant programmatic scroll a scroll event still counts as
 * ours. Tightened from 300ms to 120ms so streaming auto-scroll does not swallow
 * an intentional user drag-up while still covering async native scroll delivery.
 */
export const OWN_SCROLL_MS = 120;

/** Web `mt-12` between turns: 12 × 0.23rem = 44.16px. */
export const TURN_GAP_PX = 44;
/** Web `mt-3` between back-to-back queued turns: 3 × 0.23rem = 11.04px. */
export const QUEUED_TURN_GAP_PX = 11;

export function distanceFromEnd(input: {
  offset: number;
  contentHeight: number;
  viewportHeight: number;
}): number {
  return input.contentHeight - input.offset - input.viewportHeight;
}

/** The largest valid scroll offset. */
export function scrollEnd(contentHeight: number, viewportHeight: number): number {
  return Math.max(0, contentHeight - viewportHeight);
}

/**
 * iOS (KRTX-4899): how far the native scroll extent (`nativeEvent.contentSize`)
 * ends above the laid-out content (`onContentSizeChange`). The list pads its
 * native `contentInset.bottom` by it, so the reader can reach the laid-out end.
 * A gap within AT_END_PX is rounding.
 */
export function extentShortfall(input: { laidOutHeight: number; nativeHeight: number }): number {
  const gap = input.laidOutHeight - input.nativeHeight;
  return gap > AT_END_PX ? Math.ceil(gap) : 0;
}

/** Negative distances (iOS rubber-band past the end) count as at the end. */
export function isAtEnd(distance: number): boolean {
  return distance <= AT_END_PX;
}

/**
 * Top gap of a turn — web `session-chat.tsx`: `turnIndex === 0 ? '' :
 * lastTurnWorking && pending(turn) && pending(previous turn) ? 'mt-3' : 'mt-12'`.
 */
export function turnTopGap(input: {
  index: number;
  working: boolean;
  pending: boolean;
  previousPending: boolean;
}): number {
  if (input.index === 0) return 0;
  if (input.working && input.pending && input.previousPending) return QUEUED_TURN_GAP_PX;
  return TURN_GAP_PX;
}

/** Does the scroll-to-bottom button show? Only for a reader who is not following. */
export function chevronVisible(input: {
  following: boolean;
  distanceFromEnd: number;
}): boolean {
  if (input.following) return false;
  return input.distanceFromEnd > CHEVRON_PX;
}

export type FollowEvent =
  /** The reader put a finger on the list and started a drag. */
  | { type: 'drag-begin' }
  /** The reader sent a prompt. */
  | { type: 'send' }
  /** The scroll-to-bottom button, or any explicit "go to the end". */
  | { type: 'jump-to-end' }
  /** A scroll event. `ours`: inside a programmatic-scroll window.
   *  `geometryChanged`: content or viewport height moved since the last event. */
  | {
      type: 'scroll';
      ours: boolean;
      geometryChanged: boolean;
      movedTowardEnd: boolean;
      dragging: boolean;
      distanceFromEnd: number;
    }
  /** A user scroll came to rest (drag end with no momentum, or momentum end). */
  | {
      type: 'rest';
      distanceFromEnd: number;
      /** True when the user dragged away from the end and never scrolled back
       *  down (prevents keyboard-dismiss layout shrink from re-latching follow). */
      draggedAwayFromEnd?: boolean;
    };

/**
 * THE RULE's transitions.
 *
 * - drag → off. Web reads touch/wheel intent; on a phone every reader scroll
 *   starts with a drag.
 * - send / jump-to-end → on.
 * - scroll → off only for a scroll that is not ours, is not a clamp, and left
 *   the end (web `shouldReleaseFollow`: the iOS status-bar tap is one).
 *   → on ONLY when a genuine user momentum scroll (not ours, not a layout
 *   clamp) ARRIVED at the end strictly moving toward it with no finger down.
 * - rest → on at the end, unless the user dragged away from the end and a
 *   layout/keyboard shrink clamped the list back to the new end.
 */
export function nextFollow(following: boolean, event: FollowEvent): boolean {
  switch (event.type) {
    case 'drag-begin':
      return false;
    case 'send':
    case 'jump-to-end':
      return true;
    case 'rest':
      if (following) return true;
      return !event.draggedAwayFromEnd && isAtEnd(event.distanceFromEnd);
    case 'scroll':
      if (following) {
        if (event.ours || event.geometryChanged) return true;
        return isAtEnd(event.distanceFromEnd);
      }
      return (
        !event.dragging &&
        !event.ours &&
        !event.geometryChanged &&
        event.movedTowardEnd &&
        isAtEnd(event.distanceFromEnd)
      );
  }
}

/**
 * Does a list that is not following follow its end again as the keyboard or a
 * taller composer covers more of it?
 *
 * Follow can be off while the end is on screen: a tap on an idle thread
 * releases it (so a card it expands opens in place), and a thread reopened at
 * its saved position starts without it. A list resting at its end keeps its
 * last message in view.
 */
export function followsAgainWhenCovered(input: {
  dragging: boolean;
  /** Content and viewport are measured. */
  laidOut: boolean;
  /** Height that covers the end of the list, before and after. */
  previousCover: number;
  nextCover: number;
  /** Measured before the end padding grows by the difference. */
  distanceFromEnd: number;
}): boolean {
  return (
    !input.dragging &&
    input.laidOut &&
    input.nextCover > input.previousCover &&
    isAtEnd(input.distanceFromEnd)
  );
}

/** Sub-pixel noise threshold for strict scroll direction detection. */
const SCROLL_DIRECTION_EPSILON = 0.5;

/**
 * True only when the offset strictly increased toward the end (ignores
 * stationary zero-delta events and sub-pixel rounding noise on Android).
 */
export function movedTowardEnd(prevOffset: number, offset: number): boolean {
  return offset > prevOffset + SCROLL_DIRECTION_EPSILON;
}

export type SettleMotion = 'none' | 'instant' | 'glide' | 'wait';

/**
 * How a FOLLOWING list gets to the end after a layout change (web
 * `settleMotion`, unchanged).
 *
 * - glide in flight: re-aim at a moved end, else let it land ('wait').
 * - a whole-turn move (a send's armed glide) over GLIDE_MIN_PX:
 *   glide.
 * - everything else (streaming content growth): instant.
 */
export function settleMotion(input: {
  distance: number;
  end: number;
  glideArmed: boolean;
  glideTarget: number | null;
  reduceMotion: boolean;
}): SettleMotion {
  if (input.glideTarget !== null) {
    return Math.abs(input.end - input.glideTarget) > 1 ? 'glide' : 'wait';
  }
  if (input.distance <= 0.5) return 'none';
  if (
    input.glideArmed &&
    input.distance > GLIDE_MIN_PX &&
    !input.reduceMotion
  ) {
    return 'glide';
  }
  return 'instant';
}

/** Drag-end velocities below this count as "no momentum follows". */
const MOMENTUM_VELOCITY_EPSILON = 0.01;

/**
 * At finger lift (`onScrollEndDrag`), does a momentum scroll follow? A non-zero
 * velocity means yes, so the "rest" decision waits for `onMomentumScrollEnd`.
 * iOS also reports where the scroll will come to rest (`targetOffsetY`): equal
 * to the current offset means no momentum, whatever the velocity.
 */
export function momentumFollows(input: {
  offset: number;
  velocityY: number | undefined;
  targetOffsetY: number | undefined;
}): boolean {
  return (
    input.velocityY !== undefined &&
    Math.abs(input.velocityY) > MOMENTUM_VELOCITY_EPSILON &&
    input.targetOffsetY !== input.offset
  );
}

/**
 * At finger lift (`onScrollEndDrag`), should rest handling wait for
 * `onMomentumScrollEnd`?
 *
 * On Android (`ReactScrollView.kt`), `onScrollEndDrag` fires BEFORE
 * `super.onTouchEvent(ACTION_UP)` starts `fling()`, and `velocityHelper` never
 * sees `onInterceptTouchEvent` samples — so quick upward flicks report
 * `velocityY === 0` while still at the bottom. Android also calls
 * `handlePostTouchScrolling` unconditionally on every drag end, guaranteeing
 * `onMomentumScrollEnd` once the scroll settles. Deferring on Android prevents
 * premature re-latching before the upward fling even begins.
 */
export function waitForMomentumEnd(input: {
  platform: string;
  offset: number;
  velocityY: number | undefined;
  targetOffsetY: number | undefined;
}): boolean {
  if (input.platform === 'android') return true;
  return momentumFollows(input);
}
