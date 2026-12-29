'use client';

import { create } from 'zustand';

/**
 * Which sidebar row's card is showing (a session, an Agent, an item that waits),
 * for the whole sidebar at once.
 *
 * `HoverCard` has no group concept — each instance owns its own delays and
 * knows nothing about its siblings — so moving between two rows played out as
 * "row A closes after 100ms, row B opens after 200ms": the card vanished and
 * came back somewhere else. `Tooltip.Provider` solves this with
 * `skipDelayDuration`; HoverCard has no equivalent, and it exports no `Anchor`,
 * so a single repositioning instance is not available either. One store holding
 * the active row is what is left, and it is also the cheaper shape: exactly one
 * card is mounted at any time, by construction rather than by timing luck.
 *
 * The store also holds the active row's element and the one card's content
 * slot (`SessionBriefCardHost`): rows render their brief into that slot, and
 * the host glides to the row instead of a new card appearing at it.
 *
 * The delays live here rather than on the primitive for a performance reason.
 * If `openDelay` were a prop derived from `warm`, every row in the sidebar would
 * re-render each time the group warmed or cooled. Nothing selects `warm`, so it
 * changes without rendering anything; rows select the boolean
 * `activeSessionId === id`, which flips for exactly two rows per move.
 */

/** The first card costs a delay, so a pointer crossing the list on its way
 *  somewhere else does not flash open every row it passes over. */
export const HOVER_OPEN_DELAY_MS = 200;
/** While a card is open, a move to another row waits this long, and a newer
 *  row restarts the wait: a pointer sweeping down the list moves the card once,
 *  to where it stops, instead of re-rendering it for every row it crosses. */
export const HOVER_MOVE_DEBOUNCE_MS = 50;
/** Long enough for the pointer to cross the `sideOffset` gap into the card. */
export const HOVER_CLOSE_DELAY_MS = 100;
/** How long the group stays warm after its last card closes. */
export const HOVER_WARM_GRACE_MS = 300;

/**
 * Once one card is open the group is warm and the next row costs only the move
 * debounce, so the card reads as moving to the row under the pointer instead of
 * closing and reopening. This is the rule the design system already states for
 * tooltips: delay before the first, (almost) none for the rest.
 */
export function hoverOpenDelayMs(warm: boolean): number {
  return warm ? HOVER_MOVE_DEBOUNCE_MS : HOVER_OPEN_DELAY_MS;
}

/**
 * Compare-and-clear, the same guard `session-switch-store` uses: a close
 * scheduled for an older row must never close the card that has replaced it.
 */
export function clearIfActive(current: string | null, sessionId: string): string | null {
  return current === sessionId ? null : current;
}

interface Point {
  x: number;
  y: number;
}

/** Slack above and below the card for a pointer that aims at one of its corners. */
const AIM_SLACK_PX = 12;

/**
 * Is a pointer that went from `from` to `to` on its way to the card at its
 * right? The line it draws, carried on to the card's left edge, meets the card.
 * A card holds buttons (Merge, Dismiss), and the way to them crosses the rows
 * below: those rows must not swap the card, or the press lands on another item.
 */
export function headingToCard(from: Point, to: Point, card: { left: number; top: number; bottom: number }): boolean {
  const dx = to.x - from.x;
  if (dx < 3 || to.x >= card.left) return false;
  const y = from.y + ((to.y - from.y) * (card.left - from.x)) / dx;
  return y >= card.top - AIM_SLACK_PX && y <= card.bottom + AIM_SLACK_PX;
}

/** Answered by the card's host, which sees the pointer; asked when a move or a close is due. */
let isAiming: () => boolean = () => false;
export function setAimCheck(check: (() => boolean) | null): void {
  isAiming = check ?? (() => false);
}

interface SessionHoverState {
  activeSessionId: string | null;
  /** The active row's element: the card lines up with it. */
  anchor: HTMLElement | null;
  /** Keyboard focus moves the card without a glide. */
  via: 'pointer' | 'focus';
  /** The shared card's content slot, from `SessionBriefCardHost`. */
  slot: HTMLElement | null;
  setSlot: (slot: HTMLElement | null) => void;
  /** The mounted hosts. Two lists can each bring one; only the first draws the card. */
  hosts: readonly string[];
  addHost: (id: string) => () => void;
  /** The row whose card holds a text being written: it stays, whatever the pointer does. */
  heldId: string | null;
  /** Holds the row's card, or lets it go. Let go with the pointer elsewhere, it closes. */
  hold: (sessionId: string, held: boolean) => void;
  /** Deliberately unselected by any component — see the note above. */
  warm: boolean;
  openSession: (sessionId: string, anchor?: HTMLElement, via?: 'pointer' | 'focus') => void;
  closeSession: (sessionId: string) => void;
  /** Immediate, for a click that opens something else and for unmount. */
  dismiss: () => void;
  /**
   * The row whose session a click just opened. Its card would only describe
   * the page on screen, so it stays shut until the pointer leaves the row.
   * Unselected, like `warm`.
   */
  suppressedSessionId: string | null;
  suppress: (sessionId: string) => void;
  release: (sessionId: string) => void;
}

let openTimer: ReturnType<typeof setTimeout> | null = null;
let closeTimer: ReturnType<typeof setTimeout> | null = null;
let warmTimer: ReturnType<typeof setTimeout> | null = null;
/** The row a pending open will show; its close must also close the card still showing. */
let pendingId: string | null = null;
/** The pointer left a held card. */
let leftHeld = false;

function cancel(timer: ReturnType<typeof setTimeout> | null): null {
  if (timer) clearTimeout(timer);
  return null;
}

export const useSessionHoverStore = create<SessionHoverState>((set, get) => ({
  activeSessionId: null,
  anchor: null,
  via: 'pointer',
  slot: null,
  warm: false,
  suppressedSessionId: null,

  setSlot: (slot) => set({ slot }),

  hosts: [],
  addHost: (id) => {
    set((state) => ({ hosts: [...state.hosts, id] }));
    return () => set((state) => ({ hosts: state.hosts.filter((host) => host !== id) }));
  },

  heldId: null,
  hold: (sessionId, held) => {
    if (held) {
      if (get().activeSessionId !== sessionId) return;
      openTimer = cancel(openTimer);
      closeTimer = cancel(closeTimer);
      leftHeld = false;
      set({ heldId: sessionId });
    } else if (get().heldId === sessionId) {
      set({ heldId: null });
      if (leftHeld) get().dismiss();
    }
  },

  openSession: (sessionId, anchor, via = 'pointer') => {
    if (get().suppressedSessionId === sessionId) return;
    closeTimer = cancel(closeTimer);
    warmTimer = cancel(warmTimer);
    // A pending open belongs to whichever row the pointer has just left.
    openTimer = cancel(openTimer);
    pendingId = null;

    const { heldId } = get();
    if (heldId) {
      if (heldId === sessionId) leftHeld = false;
      return;
    }

    // Re-entering the row that is already showing must not restart anything,
    // or crossing the gap back from the card would flicker it.
    if (get().activeSessionId === sessionId) return;

    const show = { activeSessionId: sessionId, anchor: anchor ?? null, via, warm: true };
    pendingId = sessionId;
    const land = () => {
      if (via === 'pointer' && get().activeSessionId && isAiming()) {
        openTimer = setTimeout(land, HOVER_MOVE_DEBOUNCE_MS);
        return;
      }
      openTimer = null;
      pendingId = null;
      set(show);
    };
    openTimer = setTimeout(land, hoverOpenDelayMs(get().warm));
  },

  closeSession: (sessionId) => {
    openTimer = cancel(openTimer);
    closeTimer = cancel(closeTimer);
    if (get().heldId) {
      leftHeld = true;
      return;
    }
    // Leaving a row whose move had not landed yet: the card still shows the
    // previous row, and that card is the one to close.
    const target = pendingId === sessionId ? get().activeSessionId : sessionId;
    pendingId = null;
    const close = () => {
      if (isAiming()) {
        closeTimer = setTimeout(close, HOVER_MOVE_DEBOUNCE_MS);
        return;
      }
      closeTimer = null;
      set((state) => ({ activeSessionId: target ? clearIfActive(state.activeSessionId, target) : state.activeSessionId }));
      warmTimer = setTimeout(() => {
        warmTimer = null;
        set({ warm: false });
      }, HOVER_WARM_GRACE_MS);
    };
    closeTimer = setTimeout(close, HOVER_CLOSE_DELAY_MS);
  },

  dismiss: () => {
    pendingId = null;
    openTimer = cancel(openTimer);
    closeTimer = cancel(closeTimer);
    warmTimer = cancel(warmTimer);
    set({ activeSessionId: null, warm: false, heldId: null });
  },

  suppress: (sessionId) => {
    set({ suppressedSessionId: sessionId });
    get().dismiss();
  },

  release: (sessionId) => {
    if (get().suppressedSessionId === sessionId) set({ suppressedSessionId: null });
  },
}));

type RowTarget = { matches?: (selector: string) => boolean };

/**
 * A session row's hover wiring (KRTX-2847). The press focuses the row and the
 * pointer rests on it, so without the click handler every switch showed the
 * card of the session just opened, 200 ms later, until the page took focus.
 * Focus leaving the row releases it only when the pointer is elsewhere: the
 * new page takes focus while the pointer still rests on the row.
 */
export function sessionRowHoverHandlers(id: string) {
  const store = () => useSessionHoverStore.getState();
  return {
    onPointerEnter: (event: { pointerType: string; currentTarget: RowTarget }) => {
      if (event.pointerType !== 'touch') store().openSession(id, event.currentTarget as HTMLElement, 'pointer');
    },
    onPointerLeave: () => {
      store().release(id);
      store().closeSession(id);
    },
    onFocus: (event: { currentTarget: RowTarget }) => store().openSession(id, event.currentTarget as HTMLElement, 'focus'),
    onBlur: (event: { currentTarget: RowTarget }) => {
      if (!event.currentTarget.matches?.(':hover')) store().release(id);
      // A press inside the card takes the focus from the row: the card stays.
      if (store().slot?.matches(':hover')) return;
      store().closeSession(id);
    },
    onClick: () => store().suppress(id),
  };
}
