/**
 * The aspect ratio (width / height) of each markdown image this app run has
 * loaded, keyed by its URI. An inline image reserves a guessed height until
 * it loads, then takes its own: the reply under it jumps. A remount (a turn
 * scrolled back into the list window, a reopened session) reads the ratio
 * here and lays out at the right height before the image loads again.
 *
 * It keeps the `ASPECT_CACHE_MAX` most recently used URIs. A miss only costs
 * the old behavior: the guessed height until the image loads.
 */
export const ASPECT_CACHE_MAX = 200;

const ratios = new Map<string, number>();

/** The saved ratio for `uri`, and marks it recently used. */
export function cachedImageAspect(uri: string): number | null {
  const ratio = ratios.get(uri);
  if (ratio === undefined) return null;
  // Map keeps insertion order: re-insert so the oldest key is the least recently used.
  ratios.delete(uri);
  ratios.set(uri, ratio);
  return ratio;
}

/** Saves the ratio of a loaded image. A non-finite or non-positive ratio is ignored. */
export function rememberImageAspect(uri: string, ratio: number): void {
  if (!Number.isFinite(ratio) || ratio <= 0) return;
  ratios.delete(uri);
  ratios.set(uri, ratio);
  if (ratios.size > ASPECT_CACHE_MAX) {
    const oldest = ratios.keys().next().value;
    if (oldest !== undefined) ratios.delete(oldest);
  }
}

/** Test only: forget every ratio. */
export function clearImageAspectCache(): void {
  ratios.clear();
}
