/**
 * Captured Library previews (`components/artifacts/library-thumbnail.tsx`),
 * by preview key, oldest first: a decoded card-wide picture each. In memory for
 * the app session; sign-out clears them (`resetUserStores`). Its own module so
 * the auth hook can clear it without loading the thumbnail's WebView.
 */
import type { ImageRef } from 'expo-image';

const snapshots = new Map<string, ImageRef>();
/** A picture is up to about 2 MB at 3x: at most about 45 MB. An older card loads its page again. */
const MAX_SNAPSHOTS = 24;

export function librarySnapshot(key: string): ImageRef | undefined {
  return snapshots.get(key);
}

export function rememberLibrarySnapshot(key: string, picture: ImageRef) {
  snapshots.delete(key);
  snapshots.set(key, picture);
  if (snapshots.size > MAX_SNAPSHOTS) snapshots.delete(snapshots.keys().next().value!);
}

export function clearLibrarySnapshots() {
  snapshots.clear();
}
