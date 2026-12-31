/**
 * Which turns of a loaded thread the list holds.
 *
 * A `FlatList` draws its first rows, then walks down to the end the reader
 * opens at. With heavy turns (diagrams, tables, cards) the page stayed blank
 * for seconds while it drew turns nobody sees. So a thread opens with its
 * newest turns only, and older ones join above as the reader nears the top.
 */
export const TAIL_TURNS = 3;
export const REVEAL_TURNS = 5;

/** The turns above the list's first one. `firstId` null or gone (trimmed): none are held back. */
export function hiddenTurns(turns: readonly { id: string }[], firstId: string | null): number {
  if (firstId === null) return 0;
  return Math.max(0, turns.findIndex((turn) => turn.id === firstId));
}

/** The first turn of a thread that opens at its end. */
export function tailFirstId(turns: readonly { id: string }[]): string | null {
  return turns.length > TAIL_TURNS ? turns[turns.length - TAIL_TURNS].id : (turns[0]?.id ?? null);
}

/** The first turn after the next older turns join. */
export function revealFirstId(turns: readonly { id: string }[], firstId: string | null): string | null {
  const hidden = hiddenTurns(turns, firstId);
  return turns[Math.max(0, hidden - REVEAL_TURNS)]?.id ?? null;
}

/**
 * The page that is loaded can start in the middle of a turn. When the older page
 * brings the rest, that turn gets another id (its first message is another one).
 * The turn in `next` that completes the oldest one of `previous`, or null.
 */
export function completedTurnId(previous: readonly { id: string }[], next: readonly { id: string }[]): string | null {
  const oldest = previous[0];
  if (!oldest || next.some((turn) => turn.id === oldest.id)) return null;
  const after = previous.length > 1 ? next.findIndex((turn) => turn.id === previous[1].id) : next.length;
  return next[after - 1]?.id ?? null;
}

/** True while less than two screens stand above the reader. */
export function needsOlderTurns({ above, viewportHeight }: { above: number; viewportHeight: number }): boolean {
  return viewportHeight > 0 && above < viewportHeight * 2;
}
