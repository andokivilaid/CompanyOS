/**
 * Where the reader left a thread, so it opens there again.
 *
 * Kept as a distance from the END, with the turn that was last. A list draws its
 * newest turns first and only guesses the height of the others, so an offset
 * from the top pointed somewhere else each time. A thread that has a newer turn
 * opens at its end: the new reply is what the reader came for.
 */
import { useTabStore } from '@/stores/tab-store';

export type ReadingPlace = { fromEnd: number; lastTurnId: string };

/** How long a reopened thread keeps its place while rows still settle to their height. */
export const RESTORE_MS = 1500;
/** Moves smaller than this are not worth a write. */
const MIN_CHANGE = 24;

export function saveReadingPlace(sessionId: string, place: ReadingPlace | null): void {
  const held = savedPlace(sessionId);
  if (place === null ? held === null : held?.lastTurnId === place.lastTurnId && Math.abs(held.fromEnd - place.fromEnd) < MIN_CHANGE) return;
  useTabStore.getState().setTabState(sessionId, { readingPlace: place });
}

function savedPlace(sessionId: string): ReadingPlace | null {
  const state = useTabStore.getState().tabStateById[sessionId] as { readingPlace?: ReadingPlace | null } | undefined;
  return state?.readingPlace ?? null;
}

/** How far above its end the thread opens. 0: at the end. */
export function openFromEnd(sessionId: string, turns: readonly { id: string }[]): number {
  const place = savedPlace(sessionId);
  return place && place.lastTurnId === turns[turns.length - 1]?.id ? Math.max(0, place.fromEnd) : 0;
}

/** The offset that puts the reader `fromEnd` above the end of what is laid out. */
export function placeOffset(fromEnd: number, contentHeight: number, viewportHeight: number): number {
  return Math.max(0, contentHeight - viewportHeight - fromEnd);
}
