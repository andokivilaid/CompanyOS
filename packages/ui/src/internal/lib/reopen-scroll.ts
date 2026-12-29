/**
 * The desktop app reopens where the person stopped reading: after a quit, a
 * restart or an update, a chat or a file that opens again stands at the same
 * line. The shell brings the page back (`last-place.js`) and the tabs and the
 * panel persist by themselves; this is the scroll position inside them.
 *
 * A surface opts in with `data-reopen-scroll`: `chat:<id>` on the list that
 * scrolls, `file:<path>` around a file's view. What is stored is that
 * key, a message's key and a distance: never text. A chat read to its end
 * stores nothing, because it opens at its end anyway.
 *
 * Only the first time a surface shows after a launch: later visits in the same
 * run behave as they always did.
 */

const STORAGE_KEY = 'kortix:desktop-reopen-scroll';
const MAX_SPOTS = 30;
/** Older than this, the person starts fresh. */
const MAX_AGE_MS = 7 * 24 * 60 * 60_000;
/** A chat loads its messages, a file its bytes: keep looking this long. */
const RESTORE_WINDOW_MS = 15_000;
const SAVE_DELAY_MS = 250;
/** This close to the end counts as the end. */
const END_PX = 48;
/** Two ways a chat marks one message or turn. */
const ANCHOR = '[data-item-key],[data-turn-id]';

export interface Spot {
  key: string;
  /** The message at the top of the view; null for a file. */
  anchor: string | null;
  /** A chat: from the view's top to the message's top. A file: `scrollTop`. */
  offset: number;
  at: number;
}

const isChat = (scope: Element) => scope.getAttribute('data-reopen-scroll')!.startsWith('chat:');
const anchorKey = (node: Element) => node.getAttribute('data-item-key') ?? node.getAttribute('data-turn-id');

/** The saved spots after one more, newest first. Null forgets the key. Pure. */
export function withSpot(spots: readonly Spot[], key: string, spot: Spot | null): Spot[] {
  const rest = spots.filter((one) => one.key !== key);
  return (spot ? [spot, ...rest] : rest).slice(0, MAX_SPOTS);
}

export function readSpots(storage: Pick<Storage, 'getItem'>, now = Date.now()): Spot[] {
  try {
    const saved: unknown = JSON.parse(storage.getItem(STORAGE_KEY) ?? '[]');
    if (!Array.isArray(saved)) return [];
    return saved.filter(
      (one): one is Spot =>
        typeof one?.key === 'string' && Number.isFinite(one.offset) && now - one.at < MAX_AGE_MS && (one.anchor === null || typeof one.anchor === 'string'),
    );
  } catch {
    return [];
  }
}

/** Where `scroller` stands inside `scope`. Null: at its start (a file) or its end (a chat), which needs no memory. */
export function spotOf(scope: Element, scroller: HTMLElement, now = Date.now()): Spot | null {
  const key = scope.getAttribute('data-reopen-scroll')!;
  if (!isChat(scope)) return scroller.scrollTop > END_PX ? { key, anchor: null, offset: scroller.scrollTop, at: now } : null;
  if (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= END_PX) return null;
  const top = scroller.getBoundingClientRect().top;
  for (const node of scroller.querySelectorAll(ANCHOR)) {
    const box = node.getBoundingClientRect();
    if (box.bottom > top) return { key, anchor: anchorKey(node), offset: box.top - top, at: now };
  }
  return null;
}

/** The part of a file's view that scrolls: the tallest one that can. */
function fileScroller(scope: HTMLElement): HTMLElement | null {
  let best: HTMLElement | null = null;
  for (const node of [scope, ...scope.querySelectorAll<HTMLElement>('*')]) {
    if (node.scrollHeight <= node.clientHeight + 1 || node.clientHeight < scope.clientHeight / 2) continue;
    if (!/auto|scroll/.test(getComputedStyle(node).overflowY)) continue;
    if (!best || node.scrollHeight > best.scrollHeight) best = node;
  }
  return best;
}

/** Put `scope` back at `spot`. False: what it needs has not loaded yet. */
export function restoreSpot(scope: HTMLElement, spot: Spot): boolean {
  if (spot.anchor === null) {
    const scroller = fileScroller(scope);
    if (!scroller || scroller.scrollHeight - scroller.clientHeight < spot.offset - 1) return false;
    scroller.scrollTop = spot.offset;
    return true;
  }
  for (const node of scope.querySelectorAll(ANCHOR)) {
    if (anchorKey(node) !== spot.anchor) continue;
    scope.scrollTop += node.getBoundingClientRect().top - scope.getBoundingClientRect().top - spot.offset;
    return true;
  }
  return false;
}

/** Remember and restore, for this page's life. Returns the stop. Desktop app only. */
export function keepReopenScroll(storage: Pick<Storage, 'getItem' | 'setItem'>): () => void {
  let spots = readSpots(storage);
  /** What the last run left, each used once. */
  const left = new Map(spots.map((spot) => [spot.key, spot]));
  /** Surfaces being put back: their own scrolls are not the reader's. */
  const restoring = new Map<string, { until: number; settled: number }>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const dirty = new Map<Element, HTMLElement>();

  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    for (const [scope, scroller] of dirty) {
      if (scope.isConnected) spots = withSpot(spots, scope.getAttribute('data-reopen-scroll')!, spotOf(scope, scroller));
    }
    dirty.clear();
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(spots));
    } catch {
      /* full storage: the position is lost, nothing else */
    }
  };

  const onScroll = (event: Event) => {
    const scroller = event.target as HTMLElement;
    const scope = scroller.closest?.('[data-reopen-scroll]');
    if (!scope) return;
    const key = scope.getAttribute('data-reopen-scroll')!;
    if (left.has(key)) return;
    // A code block or a table inside a chat is not the chat.
    if (scope !== scroller && (isChat(scope) || scroller.clientHeight < scope.clientHeight / 2)) return;
    dirty.set(scope, scroller);
    timer ??= setTimeout(flush, SAVE_DELAY_MS);
  };

  const restore = () => {
    if (left.size === 0) return;
    for (const scope of document.querySelectorAll<HTMLElement>('[data-reopen-scroll]')) {
      const key = scope.getAttribute('data-reopen-scroll')!;
      const spot = left.get(key);
      if (!spot || scope.clientHeight === 0) continue;
      const now = Date.now();
      const state = restoring.get(key) ?? { until: now + RESTORE_WINDOW_MS, settled: 0 };
      restoring.set(key, state);
      // A few times, a moment apart: the first layout still moves as pictures and code settle.
      if (restoreSpot(scope, spot)) state.settled += 1;
      if (state.settled >= 4 || now > state.until) left.delete(key);
    }
  };
  /** The reader takes over: nothing moves under them again. */
  const onReader = (event: Event) => {
    const scope = (event.target as Element | null)?.closest?.('[data-reopen-scroll]');
    if (scope) left.delete(scope.getAttribute('data-reopen-scroll')!);
  };

  const poll = setInterval(() => {
    restore();
    if (left.size === 0) clearInterval(poll);
  }, 250);
  document.addEventListener('scroll', onScroll, { capture: true, passive: true });
  document.addEventListener('wheel', onReader, { capture: true, passive: true });
  document.addEventListener('pointerdown', onReader, { capture: true, passive: true });
  document.addEventListener('keydown', onReader, { capture: true });
  window.addEventListener('pagehide', flush);
  return () => {
    clearInterval(poll);
    clearTimeout(timer);
    document.removeEventListener('scroll', onScroll, { capture: true });
    document.removeEventListener('wheel', onReader, { capture: true });
    document.removeEventListener('pointerdown', onReader, { capture: true });
    document.removeEventListener('keydown', onReader, { capture: true });
    window.removeEventListener('pagehide', flush);
  };
}
