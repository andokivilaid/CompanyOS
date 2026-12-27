/** The gap (px) under the last turn, so streaming text never sits flush against the composer.
 *  It is the transcript's ONLY bottom gap — `session-chat.tsx` adds no bottom padding under
 *  the last turn. */
export const BOTTOM_GAP_PX = 24;
/** The space (px) above a sent message once it sits at the top of the viewport. */
export const SENT_TOP_PX = 16;
/** Within this many px of the end the reader counts as AT the end (scrollbar
 *  drags and wheel ticks rarely land on the exact pixel). */
export const AT_END_PX = 4;
/** How far from the end (in px of CONTENT, the bottom gap excluded) the chevron
 *  appears once the reader has left the end. */
export const CHEVRON_PX = 120;
/** How long after one of our own `scrollTop` writes a `scroll` event still
 *  counts as ours — one frame's slack, since the event lands later. */
export const OWN_SCROLL_MS = 80;

/**
 * Pure: the room under the content, so the sent message can sit at the top of the viewport.
 *
 * `tail` is the height from the sent message's top to the end of the content. The room fills
 * the rest of one viewport and never goes below the bottom gap: as the reply grows, the room
 * shrinks by the same amount, so the content's total height, and every line on screen, stays
 * put until the reply fills the viewport. With no sent message, the room is the bottom gap.
 */
export function roomUnderSent(input: { viewport: number; tail: number | null }): number {
  if (input.tail === null || input.viewport <= 0) return BOTTOM_GAP_PX;
  // Not rounded: the room absorbs the reply's growth to the sub-pixel, so a line never steps by 1 px.
  return Math.max(BOTTOM_GAP_PX, input.viewport - SENT_TOP_PX - input.tail);
}

/**
 * Pure: the room for a view with `blank` px under the last line, never less than its own size.
 * Rounded up: a browser rounds `scrollHeight`, and a room a fraction short moves the view 1 px.
 */
export function roomFor(blank: number, baseRoom: number): number {
  return blank - baseRoom < 0.5 ? baseRoom : Math.ceil(blank);
}

/**
 * Pure: does the view stay where it is when the live turn gets shorter by itself? At most half a
 * page of blank space: past that the reader would look at an empty screen, and the end of the
 * content is the better place to be. A viewport that changed size (the composer shrank, a panel
 * closed) took no content away: it opens no blank space. (A row the reader toggles is on screen,
 * so it always holds.) One pixel of slack: a browser rounds `scrollHeight`, so a sent message lands
 * up to half a pixel past its place, and that is not blank space the turn opened.
 */
export function holdsLiveTurn(input: { blank: number; viewport: number; baseRoom: number; resized: boolean }): boolean {
  return input.blank - 1 <= (input.resized ? input.baseRoom : Math.max(input.baseRoom, input.viewport / 2));
}

/** Pure: is the reader at the end? */
export function isAtEnd(distanceFromEnd: number): boolean {
  return distanceFromEnd <= AT_END_PX;
}

/** Pure: does the chevron show for a reader who is NOT following? */
export function chevronVisible(distanceFromContentEnd: number): boolean {
  return distanceFromContentEnd > CHEVRON_PX;
}

/**
 * Pure: does a `scroll` event mean the viewport left the end for good?
 *
 * Three gates, and every one of them exists because of a real regression:
 *
 * - `ours` — this hook writes `scrollTop` itself on every settle. Reading our
 *   own write as "the reader left" would drop follow the instant it started.
 * - `geometryChanged` — the browser clamps `scrollTop` when the content
 *   shrinks or the viewport grows, and that arrives as a scroll event with no
 *   reader behind it (a composer growing by 24px was the one that used to kill
 *   follow mid-send). A scroll event whose `scrollHeight`/`clientHeight` moved
 *   since the previous one is that clamp, not intent.
 * - `distanceFromEnd` — a scroll that is still AT the end changes nothing.
 *
 * What is left is a viewport that someone else moved away from the end while
 * the layout stood still: find-in-page, an anchor jump, the minimap, an
 * assistive tool, a test driver. Follow yields to it.
 */
export function shouldReleaseFollow(input: {
  following: boolean;
  ours: boolean;
  geometryChanged: boolean;
  distanceFromEnd: number;
}): boolean {
  if (!input.following || input.ours || input.geometryChanged) return false;
  return !isAtEnd(input.distanceFromEnd);
}

export type ScrollKeyIntent = 'up' | 'down' | 'end' | null;

/**
 * Pure: which way a key scrolls the transcript, or null when it does not
 * scroll it.
 *
 * Up is one intent — Cmd+ArrowUp, Ctrl+Home and bare Home all mean "the reader
 * took over" — so modifiers are deliberately not inspected. Down splits in two,
 * because resuming is the direction that can go wrong:
 *   'end'  — End / Cmd+ArrowDown. A discrete, unambiguous "go to the end", the
 *            keyboard form of the chevron, so it goes to the end and follows.
 *   'down' — PageDown / ArrowDown / Space. Ordinary movement: it resumes only
 *            if it actually lands at the end (isAtEnd), like a wheel-down.
 * Alt/Option is excluded: on macOS that is a caret move, not a scroll.
 */
export function classifyScrollKey(event: {
  key: string;
  shiftKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
}): ScrollKeyIntent {
  if (event.altKey) return null;
  switch (event.key) {
    case 'ArrowUp':
    case 'PageUp':
    case 'Home':
      return 'up';
    case 'End':
      return 'end';
    case 'ArrowDown':
      return event.metaKey ? 'end' : 'down';
    case 'PageDown':
      return 'down';
    case ' ':
    case 'Spacebar':
      return event.shiftKey ? 'up' : 'down';
    default:
      return null;
  }
}

/** Pure: an editable target owns its own caret and its own scrollport, so a
 *  key typed in the composer is never transcript intent. */
export function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.closest !== 'function') return false;
  if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return true;
  if (el.isContentEditable) return true;
  return el.closest('[contenteditable="true"], [role="textbox"], [role="combobox"]') !== null;
}

/** Pure: Space activates the focused control instead of scrolling. Every other
 *  scroll key still scrolls while a button holds focus, so only Space is
 *  filtered on this one. */
export function isSpaceActivatedTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.closest !== 'function') return false;
  return (
    el.closest(
      'button, summary, a[href], [role="button"], [role="menuitem"], [role="option"], [role="tab"], [role="checkbox"], [role="switch"]',
    ) !== null
  );
}

/** Pure: the whole keyboard decision — key plus where focus is. Kept pure so
 *  the matrix (modifiers, editable focus, Space-on-a-button) is testable
 *  without a DOM. */
export function keyScrollIntentFor(event: {
  key: string;
  shiftKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  target: EventTarget | null;
}): ScrollKeyIntent {
  if (isEditableTarget(event.target)) return null;
  const intent = classifyScrollKey(event);
  if (!intent) return null;
  if ((event.key === ' ' || event.key === 'Spacebar') && isSpaceActivatedTarget(event.target)) {
    return null;
  }
  return intent;
}

// The OS setting or the "Reduce motion" switch (`use-reduced-motion.ts`).
export { prefersReducedMotion } from './use-reduced-motion';
