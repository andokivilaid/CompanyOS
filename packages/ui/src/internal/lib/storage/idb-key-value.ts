// The device's one IndexedDB key-value store. Sign-out empties it
// (`clearSessionIDBCache`), so what the UI keeps here goes with it. IndexedDB
// is browser-only, so the isomorphic SDK root cannot export it. See
// CANONICAL_SDK_ENTRIES in apps/web/scripts/sdk-boundary.mjs.
export { indexedDBKeyValueStorage } from '@kortix/sdk/internal/idb-sync-cache'; // eslint-disable-line no-restricted-imports
