'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createStore, type StoreApi } from 'zustand/vanilla';
import {
  BOTTOM_GAP_PX,
  OWN_SCROLL_MS,
  chevronVisible,
  holdsLiveTurn,
  isAtEnd,
  keyScrollIntentFor,
  prefersReducedMotion,
  roomFor,
  roomUnderSent,
  shouldReleaseFollow,
} from './use-auto-scroll-physics';

export {
  AT_END_PX,
  BOTTOM_GAP_PX,
  CHEVRON_PX,
  OWN_SCROLL_MS,
  SENT_TOP_PX,
  chevronVisible,
  classifyScrollKey,
  isAtEnd,
  isEditableTarget,
  isSpaceActivatedTarget,
  keyScrollIntentFor,
  roomUnderSent,
  shouldReleaseFollow,
} from './use-auto-scroll-physics';
export type { ScrollKeyIntent } from './use-auto-scroll-physics';

/**
 * useAutoScroll — the session transcript, the way ChatGPT and Claude.ai move it.
 *
 * THE SEND. A message the person sends glides to the top of the viewport, and the reply fills
 * the empty page under it. The room under the content (`spacerElRef`, `roomUnderSent`) is one
 * viewport minus everything from the sent message down: as the reply grows, the room shrinks by
 * the same amount, so nothing on screen moves until the reply fills the page. Where the glide
 * lands, the view stays, the way Claude.ai keeps it: a reply longer than the page runs on below
 * and the chevron offers its end; reaching the end follows again. The room belongs to the sent
 * message, not to the agent being busy:
 * a turn start, a turn end, a folded row or a report from another agent never adds or removes
 * it (KRTX-5238), and it lasts until the next send. A session opened from the list has no sent
 * message: its content ends with the bottom gap (`BOTTOM_GAP_PX`) and opens at the end.
 *
 * THE VIEW HOLDS STILL (KRTX-6049). Near the end, content that leaves makes the browser clamp
 * `scrollTop`, and every line on screen drops. Two changes keep the view instead, and the room
 * covers what the content no longer fills (`roomFor`):
 *   - The reader opens or closes a row (any `aria-expanded` control). The row stays under the
 *     pointer, whichever way the content grows, following or not. A row that opens past the end
 *     stops the follow: the reader is reading it.
 *   - The live turn gets shorter: its run of steps folds, its busy row leaves. The next words
 *     fill the space. A turn ABOVE the live one never adds room: it changes height as it scrolls
 *     out (`turn-viewport.tsx`), the clamp keeps the lines on screen where they are, and a room
 *     that grew by each change opened blank space with every scroll (KRTX-5238).
 * That room is never one the reader can scroll into: it only shrinks, by what the content fills
 * and by what the reader scrolls up.
 *
 * THE RULE — follow. `follow` is true when the reader is at the end. While it is true, every
 * layout change (content grew, the viewport resized) puts the viewport back at the end in the
 * same observer callback, after layout and before paint, so no frame shows the newest line under
 * the fold. (One animation frame later is one painted frame too late.) `follow`
 * becomes false on READER intent — a wheel, touch or keyboard scroll up — and true again when
 * the reader comes back to the end (wheel, touch, keys, the chevron) or sends. Keys are read on
 * `document`: the transcript is not focusable, so a key that scrolls it is never delivered to it.
 *
 * It also becomes false for a scroll AWAY from the end that this hook did not make and that no
 * layout change explains (`shouldReleaseFollow`): find-in-page, `scrollIntoView` and a test
 * driver move the viewport without an input event, and following through one of those puts the
 * reader straight back. Our own writes are tagged, and a scroll whose `scrollHeight` or
 * `clientHeight` changed in the same breath is a clamp, never intent.
 *
 * THE MOTION. Following is an instant write: a smooth one would lag streamed text. A send and
 * the chevron glide to the end, one `scrollTop` write per frame along an ease-out curve that
 * re-aims at the end every frame, so content that grows during the glide never stalls it or cuts
 * it short. (Native smooth scrolling restarts on every re-aim: under a streaming reply it stood
 * still, then the end of its window jumped the whole way in one frame.) A send's glide starts
 * when the sent message renders, not at the click.
 *
 * Direct DOM writes only (`el.scrollTop`) — never React state on the hot path. The chevron is a
 * store, not state: only the button reads it, so it never re-renders the chat around it.
 */

/** How long a glide to the end takes (a send, the chevron). */
const GLIDE_MS = 450;
/** A sent message that never renders (a failed paint) does not hold its glide longer than this. */
const SENT_WAIT_MS = 1000;
/** A control that opens or closes content in place. A menu or popover floats: it moves nothing. */
const TOGGLE_SELECTOR = '[aria-expanded]:not([aria-haspopup]), summary';

interface UseAutoScrollOptions {
  /** True once the scroll area is mounted with content — the refs are null until then (the
   *  area is conditionally rendered), so the observers and listeners attach on this edge. */
  hasContent?: boolean;
}

interface UseAutoScrollReturn {
  scrollRef: React.RefObject<HTMLDivElement | null>;
  contentRef: React.RefObject<HTMLDivElement | null>;
  /** The room under the last turn: one page under a sent message, else the bottom gap. */
  spacerElRef: React.RefObject<HTMLDivElement | null>;
  /** The chevron shows: the end is out of view and the view does not follow it. */
  chevron: StoreApi<boolean>;
  /** Go to the end now (instant) and follow from here. */
  scrollToBottom: () => void;
  /** The chevron: glide to the end and follow from here. */
  smoothScrollToAbsoluteBottom: () => void;
  /** A send: the message glides to the top of the viewport, its reply fills the page under it,
   *  and the view stays where the glide lands. */
  anchorTurn: (turnId: string) => void;
  /** Open at the TOP and stay there (a sub-session viewed from its start): follow is off until
   *  the reader comes to the end themselves. */
  startAtTop: () => void;
}

function distanceFromEnd(el: HTMLElement): number {
  return el.scrollHeight - el.scrollTop - el.clientHeight;
}

/** `scrollTop` at the end with `room` under the content. Not read from `scrollHeight`: a browser
 *  never reports less than the viewport, so a chat shorter than the page would seem to scroll. */
const endWith = (at: { scrollTop: number; blank: number }, room: number): number => Math.max(0, at.scrollTop - at.blank + room);

/** Open or closed, as the control says it: `aria-expanded`, or its `<details>`. */
const toggleState = (trigger: Element): string => trigger.getAttribute('aria-expanded') ?? String(trigger.closest('details')?.open);

/** The last turn of the transcript: the live one while the agent works. The spacer follows the
 *  column the turns sit in. */
function lastTurnBefore(spacer: HTMLElement): Element | null {
  let node = spacer.previousElementSibling;
  if (node && !node.hasAttribute('data-turn-id')) node = node.lastElementChild;
  while (node && !node.hasAttribute('data-turn-id')) node = node.previousElementSibling;
  return node;
}

export function useAutoScroll({ hasContent = false }: UseAutoScrollOptions = {}): UseAutoScrollReturn {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const spacerElRef = useRef<HTMLDivElement>(null);
  const [chevron] = useState(() => createStore(() => false));

  /** THE RULE's one bit. Starts true: a session opens at its end. */
  const followRef = useRef(true);
  /** The message sent from here: the room under the content keeps it at the top. Found by its
   *  `data-turn-id` once it renders, then held by element, so a re-minted id keeps it. */
  const sentIdRef = useRef<string | null>(null);
  const sentElRef = useRef<HTMLElement | null>(null);
  /** The glide in flight: where it started and when (the first frame's time), or null. */
  const glideRef = useRef<{ from: number; start: number | null } | null>(null);
  const glideFrameRef = useRef(0);
  /** A send waits to glide until its message renders: since when, or null. */
  const sendWaitRef = useRef<number | null>(null);
  /** Until when a `scroll` event is OUR OWN write rather than something that moved the viewport
   *  out from under us (`shouldReleaseFollow`). A window, not a boolean: a `scrollTop` write is
   *  delivered as an event on a later frame. */
  const ownScrollUntilRef = useRef(0);
  const markOwnScroll = useCallback((ms: number) => {
    ownScrollUntilRef.current = Math.max(ownScrollUntilRef.current, performance.now() + ms);
  }, []);

  /** The room last written to `spacerElRef`, and whether it holds the view past its own size. */
  const roomRef = useRef({ height: BOTTOM_GAP_PX, holds: false });
  /** What the reader sees: the last `scrollTop`, where the last turn started in the content, and
   *  the viewport's size. A lower `scrollTop` after a layout change is the browser's clamp. Also what a session view
   *  hidden in an `<Activity>` gets back when it is shown again: `display: none` drops its offset. */
  const viewRef = useRef<{ top: number; turn: Element | null; turnTop: number; size: string }>({ top: 0, turn: null, turnTop: 0, size: '' });
  /** The control the reader just pressed, its state then, and where its row and its turn stood in
   *  the viewport. The turn stands in for a control that leaves once pressed ("Show all"). */
  const holdRef = useRef<{ trigger: Element; state: string; places: { el: Element; top: number }[] } | null>(null);
  /** The follow stopped for a row opened past the end: closing it again resumes the follow. */
  const openedPastEndRef = useRef(false);
  /** The one bit, with its reason, mirrored onto the scroll element as `data-follow` /
   *  `data-follow-why`, so "why did it stop following?" is never a guess. */
  const setFollow = useCallback((next: boolean, why: string) => {
    followRef.current = next;
    openedPastEndRef.current = !next && why === 'toggle';
    const el = scrollRef.current;
    if (el) {
      el.dataset.follow = String(next);
      el.dataset.followWhy = why;
    }
  }, []);

  /** The sent message's element, or null when none is on screen. */
  const sentElement = useCallback((): HTMLElement | null => {
    const held = sentElRef.current;
    if (held?.isConnected) return held;
    const id = sentIdRef.current;
    const turns = id ? contentRef.current?.querySelectorAll<HTMLElement>('[data-turn-id]') : undefined;
    sentElRef.current = Array.from(turns ?? []).find((turn) => turn.dataset.turnId === id) ?? null;
    return sentElRef.current;
  }, []);

  /** READ ONLY: where everything is after this layout. Null while there is nothing to place:
   *  not mounted, or hidden (`display: none` measures 0). */
  const measure = useCallback(() => {
    const el = scrollRef.current;
    const spacer = spacerElRef.current;
    if (!el || !spacer || el.clientHeight === 0) return null;
    const viewport = el.clientHeight;
    const viewTop = el.getBoundingClientRect().top;
    const end = spacer.getBoundingClientRect().top;
    // Only `place` sizes the spacer.
    const prevRoom = Number.parseFloat(spacer.style.height) || 0;
    const sent = sentElement();
    const turn = lastTurnBefore(spacer);
    return {
      el,
      spacer,
      sent,
      viewport,
      size: `${el.clientWidth}x${viewport}`,
      viewTop,
      scrollTop: el.scrollTop,
      /** The part of the viewport under the last line. */
      blank: viewTop + viewport - end,
      room: prevRoom,
      baseRoom: roomUnderSent({ viewport, tail: sent ? end - sent.getBoundingClientRect().top : null }),
      turn,
      turnTop: turn ? turn.getBoundingClientRect().top - viewTop + el.scrollTop : 0,
    };
  }, [sentElement]);

  /** WRITE ONLY: size the room, then move the view. */
  const place = useCallback((at: NonNullable<ReturnType<typeof measure>>, room: number, top: number) => {
    const height = `${room}px`;
    if (at.spacer.style.height !== height) at.spacer.style.height = height;
    roomRef.current = { height: room, holds: room > at.baseRoom };
    viewRef.current = { top, turn: at.turn, turnTop: at.turnTop, size: at.size };
    if (Math.abs(at.scrollTop - top) <= 0.5) return;
    markOwnScroll(OWN_SCROLL_MS);
    at.el.scrollTop = top;
  }, [markOwnScroll]);

  const stopGlide = useCallback(() => {
    glideRef.current = null;
    sendWaitRef.current = null;
    if (glideFrameRef.current) cancelAnimationFrame(glideFrameRef.current);
    glideFrameRef.current = 0;
  }, []);

  /** Glide to the end over `GLIDE_MS`, re-aiming every frame; reduced motion goes at once. A
   *  send's glide (`pin`) leaves the sent message where it lands: the view stops following. */
  const glide = useCallback((pin = false) => {
    const el = scrollRef.current;
    stopGlide();
    if (!el) return;
    if (prefersReducedMotion()) {
      markOwnScroll(OWN_SCROLL_MS);
      el.scrollTop = el.scrollHeight - el.clientHeight;
      if (pin) setFollow(false, 'sent');
      return;
    }
    const current = { from: el.scrollTop, start: null as number | null };
    glideRef.current = current;
    const step = (now: number) => {
      if (glideRef.current !== current) return;
      current.start ??= now;
      const progress = Math.min(1, (now - current.start) / GLIDE_MS);
      const eased = 1 - (1 - progress) ** 3;
      const end = el.scrollHeight - el.clientHeight;
      markOwnScroll(OWN_SCROLL_MS);
      el.scrollTop = current.from + (end - current.from) * eased;
      if (progress < 1) glideFrameRef.current = requestAnimationFrame(step);
      else {
        glideRef.current = null;
        if (pin) setFollow(false, 'sent');
      }
    };
    glideFrameRef.current = requestAnimationFrame(step);
  }, [stopGlide, markOwnScroll, setFollow]);

  /** A layout change: keep what the reader looks at still, else put a following view at the end. */
  const settle = useCallback(() => {
    const at = measure();
    if (!at) return;
    const { baseRoom, scrollTop } = at;
    const waitedSince = sendWaitRef.current;
    if (glideRef.current || (waitedSince !== null && at.sent)) {
      // The sent message is on screen: only its page of room is left, and the glide owns the view.
      place(at, baseRoom, scrollTop);
      if (waitedSince !== null) glide(true);
      return;
    }
    const pressed = holdRef.current;
    holdRef.current = null;
    // A press that opened and closed nothing holds nothing.
    const hold =
      pressed && (!pressed.trigger.isConnected || toggleState(pressed.trigger) !== pressed.state)
        ? pressed.places.find(({ el }) => el.isConnected)
        : undefined;
    // How far the view must move for the lines the reader looks at to stay where they were.
    let shift = 0;
    if (hold) shift = hold.el.getBoundingClientRect().top - at.viewTop - hold.top;
    else if (viewRef.current.turn === at.turn && endWith(at, at.room) - scrollTop <= 1) {
      // The browser's clamp, less what left above the live turn: what the live turn itself gave up.
      const clamped = viewRef.current.top - scrollTop;
      if (clamped > 1) shift = Math.max(0, Math.min(clamped, clamped + at.turnTop - viewRef.current.turnTop));
      const resized = viewRef.current.size !== at.size;
      if (!holdsLiveTurn({ blank: at.blank + shift, viewport: at.viewport, baseRoom, resized })) shift = 0;
    }
    // At the top there is nothing to hold: a chat shorter than the page is blank under its end.
    const wanted = scrollTop + shift > 0 ? roomFor(at.blank + shift, baseRoom) : baseRoom;
    // With nothing to hold, the room only shrinks, by what the content fills.
    const room = hold || shift > 0 ? wanted : Math.max(baseRoom, Math.min(at.room, wanted));
    const end = endWith(at, room);
    // The reader opened a row past the end: they read it, the view stops following until it is closed.
    if (hold && (followRef.current || openedPastEndRef.current)) setFollow(isAtEnd(end - scrollTop - shift), 'toggle');
    // A send that has not rendered yet moves nothing: its glide starts from here.
    const follows = followRef.current && waitedSince === null && !hold && room === baseRoom;
    const top = follows ? end : scrollTop + shift;
    place(at, room, top);
    chevron.setState(!followRef.current && chevronVisible(end - top - room));
    if (waitedSince !== null && performance.now() - waitedSince > SENT_WAIT_MS) glide(true);
  }, [measure, place, glide, setFollow, chevron]);

  const goToEnd = useCallback(
    (behavior: ScrollBehavior, why: string) => {
      setFollow(true, why);
      chevron.setState(false);
      holdRef.current = null;
      const at = measure();
      if (!at) return;
      if (behavior === 'smooth') {
        place(at, at.baseRoom, at.scrollTop);
        glide();
        return;
      }
      stopGlide();
      place(at, at.baseRoom, endWith(at, at.baseRoom));
    },
    [setFollow, measure, place, glide, stopGlide, chevron],
  );

  const scrollToBottom = useCallback(() => goToEnd('auto', 'end'), [goToEnd]);
  const smoothScrollToAbsoluteBottom = useCallback(() => goToEnd('smooth', 'chevron'), [goToEnd]);
  const anchorTurn = useCallback(
    (turnId: string) => {
      sentIdRef.current = turnId;
      sentElRef.current = null;
      stopGlide();
      setFollow(true, 'send');
      chevron.setState(false);
      sendWaitRef.current = performance.now();
      // Already rendered (a retry of a bubble on screen): glide now.
      settle();
    },
    [stopGlide, setFollow, settle, chevron],
  );
  const startAtTop = useCallback(() => {
    const el = scrollRef.current;
    setFollow(false, 'start-at-top');
    if (el) {
      stopGlide();
      markOwnScroll(OWN_SCROLL_MS);
      el.scrollTop = 0;
    }
  }, [setFollow, markOwnScroll, stopGlide]);

  useEffect(() => stopGlide, [stopGlide]);

  // ── Layout observers: content + viewport → settle, before paint ───────
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    // The callback runs after layout and before paint, once for every target that resized: the
    // reads are free and no frame shows the content moved but the view not. The column of turns,
    // not the content around it: the room is written here, and observing it would loop.
    const ro = new ResizeObserver(settle);
    ro.observe(spacerElRef.current?.previousElementSibling ?? content);
    ro.observe(el);
    // Shown again after a hidden `<Activity>` (a kept session view): a reader above the end is put
    // back where they were; a following view settles at the end below.
    if (!followRef.current && el.scrollTop === 0 && viewRef.current.top > 0) {
      markOwnScroll(OWN_SCROLL_MS);
      el.scrollTop = viewRef.current.top;
    }
    settle();
    return () => ro.disconnect();
  }, [settle, hasContent, markOwnScroll]);

  // ── Reader intent ─────────────────────────────────────────────────────
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const leaveEnd = (why: string) => {
      if (!followRef.current) return;
      stopGlide();
      setFollow(false, why);
    };
    const updateChevron = (dist?: number) => {
      chevron.setState(!followRef.current && chevronVisible((dist ?? distanceFromEnd(el)) - roomRef.current.height));
    };
    const maybeResume = (why: string) => {
      if (isAtEnd(distanceFromEnd(el))) {
        setFollow(true, why);
        chevron.setState(false);
      }
    };
    // The reader opens or closes a row: remember where it stands, before React changes it. A
    // "Show more" under the text it opens holds the text: the control itself moves down with it.
    const onToggle = (e: Event) => {
      const target = e.target as HTMLElement | null;
      const trigger = target?.closest?.(TOGGLE_SELECTOR);
      if (!trigger || glideRef.current || sendWaitRef.current !== null) return;
      const state = toggleState(trigger);
      const region = state === 'false' && el.ownerDocument.getElementById(trigger.getAttribute('aria-controls') ?? '');
      const row = region && region.compareDocumentPosition(trigger) & Node.DOCUMENT_POSITION_FOLLOWING ? region : trigger;
      const viewTop = el.getBoundingClientRect().top;
      const places = [row, trigger.closest('[data-turn-id]')].flatMap((node) =>
        node ? [{ el: node, top: node.getBoundingClientRect().top - viewTop }] : [],
      );
      const hold = { trigger, state, places };
      holdRef.current = hold;
      // Its layout lands in the next frame. A press that changed nothing holds nothing after it.
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (holdRef.current === hold) holdRef.current = null;
        }),
      );
    };
    // A `DisclosureTrigger` toggles on the key itself; a native button's key is also a click.
    const onToggleKey = (e: KeyboardEvent) => {
      if (e.key === 'Enter' || e.key === ' ') onToggle(e);
    };

    // Wheel: up = intent to leave; down = intent, and resumes at the end.
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0) leaveEnd('wheel-up');
      requestAnimationFrame(() => {
        if (e.deltaY > 0) maybeResume('wheel-down');
        updateChevron();
      });
    };
    // Touch: any move is intent; a downward swipe that reaches the end resumes.
    let touchStartY = 0;
    const onTouchStart = (e: TouchEvent) => {
      touchStartY = e.touches[0]?.clientY ?? 0;
    };
    const onTouchMove = (e: TouchEvent) => {
      const dy = touchStartY - (e.touches[0]?.clientY ?? 0);
      if (dy < -6) leaveEnd('touch-up');
      requestAnimationFrame(() => {
        if (dy > 6) maybeResume('touch-down');
        updateChevron();
      });
    };
    // Keyboard scrolling, on `document` in the capture phase: the transcript carries no
    // tabindex, so the browser delivers the key to <body> or to whatever holds focus.
    const onKeyDown = (e: KeyboardEvent) => {
      // A session tab kept mounted but off-screen (`hidden`) must not react to a key aimed at
      // the visible transcript.
      if (el.clientHeight === 0) return;
      const intent = keyScrollIntentFor(e);
      if (!intent) return;
      if (intent === 'end') {
        // "Go to the end": a transcript that is still growing moves the end away from the
        // browser's own animation, so the reader would press End and never get follow back.
        goToEnd('auto', 'key-end');
        return;
      }
      if (intent === 'up') leaveEnd('key-up');
      requestAnimationFrame(() => {
        if (intent === 'down') maybeResume('key-down');
        updateChevron();
      });
    };
    // Scroll: NOT an intent signal. The transcript hides its scrollbar, so every reader scroll
    // arrives as wheel, touch or keys above; what reaches this listener is our own writes, the
    // browser clamping `scrollTop` when content shrinks, and tools that move the viewport.
    let lastTop = el.scrollTop;
    let lastScrollHeight = el.scrollHeight;
    let lastClientHeight = el.clientHeight;
    let scrollRaf = 0;
    const flushScroll = () => {
      scrollRaf = 0;
      // Hidden (`display: none`): the offset reads 0 and says nothing about the reader.
      if (el.clientHeight === 0) return;
      const top = el.scrollTop;
      const scrollHeight = el.scrollHeight;
      const clientHeight = el.clientHeight;
      const dist = scrollHeight - top - clientHeight;
      const movedTowardEnd = top >= lastTop;
      const geometryChanged = scrollHeight !== lastScrollHeight || clientHeight !== lastClientHeight;
      lastTop = top;
      // At the very end and lower than before: the browser clamped a layout this frame's observer
      // has not placed yet. The view to keep is still the one from before it.
      if (!(top < viewRef.current.top && dist <= 1)) viewRef.current.top = top;
      lastScrollHeight = scrollHeight;
      lastClientHeight = clientHeight;
      // A glide writes every frame, and a busy main thread can deliver one of its scroll events
      // after the write's window: the glide's frames are ours while it runs.
      const ours = performance.now() < ownScrollUntilRef.current || glideRef.current !== null || sendWaitRef.current !== null;
      // Never fight a scroll we did not make. See `shouldReleaseFollow`.
      if (shouldReleaseFollow({ following: followRef.current, ours, geometryChanged, distanceFromEnd: dist })) {
        setFollow(false, 'scroll-away');
      }
      // Re-arm only when the viewport ARRIVED at the end moving toward it: the first frame of a
      // keyboard scroll up is 2-3px off the end, inside AT_END_PX. Holding the view in place is
      // our own write: a sent message at the top of its page stays pinned through it.
      if (!followRef.current && !ours && movedTowardEnd && isAtEnd(dist)) {
        setFollow(true, 'scroll-to-end');
      }
      updateChevron(dist);
      // The room that holds the view goes as it scrolls off the screen: never one to scroll into.
      if (roomRef.current.holds) settle();
    };
    const onScroll = () => {
      if (scrollRaf) return;
      scrollRaf = requestAnimationFrame(flushScroll);
    };
    el.dataset.follow = String(followRef.current);

    el.addEventListener('wheel', onWheel, { passive: true });
    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: true });
    document.addEventListener('keydown', onKeyDown, { capture: true, passive: true });
    el.addEventListener('scroll', onScroll, { passive: true });
    el.addEventListener('click', onToggle, { capture: true, passive: true });
    el.addEventListener('keydown', onToggleKey, { capture: true, passive: true });
    return () => {
      if (scrollRaf) cancelAnimationFrame(scrollRaf);
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      document.removeEventListener('keydown', onKeyDown, { capture: true });
      el.removeEventListener('scroll', onScroll);
      el.removeEventListener('click', onToggle, { capture: true });
      el.removeEventListener('keydown', onToggleKey, { capture: true });
    };
  }, [goToEnd, hasContent, setFollow, settle, stopGlide, chevron]);

  return {
    scrollRef,
    contentRef,
    spacerElRef,
    chevron,
    scrollToBottom,
    smoothScrollToAbsoluteBottom,
    anchorTurn,
    startAtTop,
  };
}
