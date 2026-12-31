import * as React from 'react';
import { Platform } from 'react-native';

import { completedTurnId, hiddenTurns, needsOlderTurns, revealFirstId, tailFirstId } from '@/lib/session/tail-window';

/**
 * `contentOffset` of a list that opens at its end. Android clamps it to what is laid
 * out before the first paint, so the reader never sees the list's top flash by. iOS
 * does not clamp, and scrolls before it paints anyway.
 */
export const OPENS_AT_END = Platform.OS === 'android' ? { x: 0, y: 1_000_000 } : undefined;

const NO_KEYS: ReadonlyMap<string, string> = new Map();

/** Between two groups of older turns joining the list. */
const REVEAL_STEP_MS = 150;

/**
 * Android picks the row it holds in place from the screen update BEFORE the one that
 * adds rows. Turned on in the same update, the hold kept nothing: the thread showed
 * another place for a few frames, then jumped back.
 */
const HOLD_LEAD_MS = Platform.OS === 'android' ? 32 : 0;

/** The most a group waits for the one before it to show in the geometry. */
const REVEAL_WAIT_MS = 900;

/**
 * The turns a thread's list holds: the newest few when it opens, older loaded
 * ones as the reader nears the top (`lib/session/tail-window.ts`). Call
 * `reveal` whenever the list scrolls or changes height.
 */
export function useTailTurns<T extends { id: string }>({
  turns,
  sessionId,
  showAll = false,
  geometry,
  onReveal,
  onRevealed,
}: {
  turns: T[];
  sessionId: string;
  showAll?: boolean;
  /** Pixels above the reader, and the list's height. */
  geometry: () => { above: number; viewportHeight: number };
  /** Before turns join above: hold the turn on screen in place. */
  onReveal: () => void;
  /** Once they are laid out. */
  onRevealed: () => void;
}): { listTurns: T[]; hiddenCount: number; reveal: () => void; keyOf: (turn: T) => string } {
  const [held, setHeld] = React.useState<{ sessionId: string; firstId: string | null } | null>(null);
  let start = held;
  if (turns.length > 0 && start?.sessionId !== sessionId) {
    start = { sessionId, firstId: tailFirstId(turns) };
    setHeld(start);
  }
  // A turn completed by an older page stays the same row: with a new key the row on
  // screen was another one, the list lost what it held in place and ran to its top.
  const [oldest, setOldest] = React.useState<{ sessionId: string; head: { id: string }[]; keys: ReadonlyMap<string, string> }>({
    sessionId,
    head: [],
    keys: NO_KEYS,
  });
  let keys = oldest.sessionId === sessionId ? oldest.keys : NO_KEYS;
  if (oldest.sessionId !== sessionId || oldest.head[0]?.id !== turns[0]?.id || oldest.head[1]?.id !== turns[1]?.id) {
    const id = oldest.sessionId === sessionId ? completedTurnId(oldest.head, turns) : null;
    if (id) {
      const oldId = oldest.head[0].id;
      keys = new Map(keys).set(id, keys.get(oldId) ?? oldId);
      if (start?.firstId === oldId) {
        start = { ...start, firstId: id };
        setHeld(start);
      }
    }
    setOldest({ sessionId, head: turns.slice(0, 2), keys });
  }
  const keyOf = React.useCallback((turn: T) => keys.get(turn.id) ?? turn.id, [keys]);
  const hiddenCount = showAll ? 0 : hiddenTurns(turns, start?.sessionId === sessionId ? start.firstId : null);
  const listTurns = React.useMemo(() => (hiddenCount > 0 ? turns.slice(hiddenCount) : turns), [turns, hiddenCount]);

  const latest = React.useRef({ turns, hiddenCount, geometry, onReveal, onRevealed });
  latest.current = { turns, hiddenCount, geometry, onReveal, onRevealed };
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  React.useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    },
    [],
  );
  const reveal = React.useCallback(() => {
    if (latest.current.hiddenCount === 0 || timer.current || !needsOlderTurns(latest.current.geometry())) return;
    latest.current.onReveal();
    let above = 0;
    let giveUpAt = 0;
    const join = () => {
      above = latest.current.geometry().above;
      giveUpAt = Date.now() + REVEAL_WAIT_MS;
      setHeld((now) => now && { ...now, firstId: revealFirstId(latest.current.turns, now.firstId) });
      timer.current = setTimeout(next, REVEAL_STEP_MS);
    };
    // One group at a time. Until the list reports the new height above the reader,
    // it draws the wrong rows for the place they are at, and one more group on top
    // of that left the screen blank.
    const next = () => {
      if (latest.current.geometry().above <= above && Date.now() < giveUpAt) {
        timer.current = setTimeout(next, REVEAL_STEP_MS);
        return;
      }
      timer.current = null;
      latest.current.onRevealed();
      reveal();
    };
    if (HOLD_LEAD_MS > 0) timer.current = setTimeout(join, HOLD_LEAD_MS);
    else join();
  }, []);
  return { listTurns, hiddenCount, reveal, keyOf };
}
