/** Where a video was stopped, by file, in seconds: it goes on from there. Until the app closes. */
const positions = new Map<string, number>();
const MAX_POSITIONS = 50;
/** Nearer than this to either end, a video starts over. */
const EDGE_SECONDS = 2;

export const playbackPosition = (key: string | undefined): number => (key && positions.get(key)) || 0;

export function rememberPlayback(key: string | undefined, at: number, duration: number): void {
  if (!key) return;
  positions.delete(key);
  if (!(at >= EDGE_SECONDS) || (duration > 0 && at > duration - EDGE_SECONDS)) return;
  positions.set(key, at);
  if (positions.size > MAX_POSITIONS) positions.delete(positions.keys().next().value!);
}
