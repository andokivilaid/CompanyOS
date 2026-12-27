/**
 * The slice of IndexedDB the SDK's key-value storage uses, in memory. Every
 * callback fires on a later task, as in a browser. Assign the result to
 * `globalThis.indexedDB`; `rows` is what the device holds,
 * `delayMs()` how long each request takes.
 */
export function fakeIndexedDB(delayMs: () => number = () => 0) {
  const rows = new Map<string, unknown>();
  const later = (fn: () => void) => void setTimeout(fn, delayMs());
  const database = {
    objectStoreNames: { contains: () => true },
    close: () => {},
    transaction: () => {
      const tx: { oncomplete?: () => void } = {};
      const run = (operation: () => unknown) => {
        const request: { result?: unknown } = {};
        later(() => {
          request.result = operation();
          tx.oncomplete?.();
        });
        return request;
      };
      return Object.assign(tx, {
        objectStore: () => ({
          get: (key: string) => run(() => rows.get(key)),
          put: (value: unknown, key: string) => run(() => void rows.set(key, value)),
          delete: (key: string) => run(() => void rows.delete(key)),
          clear: () => run(() => rows.clear()),
        }),
      });
    },
  };
  const factory = {
    open: () => {
      const request: { result?: unknown; onsuccess?: () => void } = {};
      later(() => {
        request.result = database;
        request.onsuccess?.();
      });
      return request;
    },
  };
  return { factory: factory as unknown as IDBFactory, rows };
}
