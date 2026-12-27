import { indexedDBKeyValueStorage } from '../../../internal/lib/storage/idb-key-value';
import { withTimeBudget } from '../../../internal/lib/utils/time-budget';

/**
 * The text of every paste in an unsent draft, on this device, in IndexedDB.
 *
 * The draft itself is in localStorage, one ~5 MB bucket for the whole origin,
 * so it names a large paste and never holds it. The server cannot give it back
 * either: an uploaded attachment is readable only by the session's sandbox.
 * Keys carry the user id, and sign-out empties the store.
 */
const NAMESPACE = 'kortix.pasted-text';

/** A draft that is never opened again leaves its texts behind: past this many, the oldest go. */
const MAX_TEXTS = 60;

/** A blocked IndexedDB can stay silent forever; a card must not wait on it. */
const READ_BUDGET_MS = 5_000;

const textKey = (userId: string, id: string) => `${NAMESPACE}:${userId}:${id}`;
const indexKey = (userId: string) => `${NAMESPACE}:${userId}:index`;

/** One change at a time: each one rewrites the index. */
// replica-local: one browser tab's queue, never shared.
let queue: Promise<unknown> = Promise.resolve();

function change(userId: string, apply: (ids: string[], storage: NonNullable<ReturnType<typeof indexedDBKeyValueStorage>>) => Promise<string[]>) {
  const run = async () => {
    const storage = indexedDBKeyValueStorage();
    if (!storage) return;
    const raw = await storage.getItem(indexKey(userId));
    const ids = await apply(raw ? (JSON.parse(raw) as string[]) : [], storage);
    if (ids.length > 0) await storage.setItem(indexKey(userId), JSON.stringify(ids));
    else await storage.removeItem(indexKey(userId));
  };
  // No room, or storage is blocked: the card then says it could not load its text.
  queue = queue.then(run).catch(() => undefined);
}

export function keepPastedText(userId: string, id: string, text: string): void {
  change(userId, async (ids, storage) => {
    const next = [...ids.filter((held) => held !== id), id];
    for (const old of next.splice(0, next.length - MAX_TEXTS)) await storage.removeItem(textKey(userId, old));
    await storage.setItem(textKey(userId, id), text);
    return next;
  });
}

export function forgetPastedTexts(userId: string, ids: readonly string[]): void {
  if (ids.length === 0) return;
  change(userId, async (held, storage) => {
    for (const id of ids) await storage.removeItem(textKey(userId, id));
    return held.filter((id) => !ids.includes(id));
  });
}

/** The text of paste `id`, or null when this device does not have it. */
export async function readPastedText(userId: string, id: string): Promise<string | null> {
  const storage = indexedDBKeyValueStorage();
  if (!storage) return null;
  // After this tab's own writes: a session switch reads what the last one just kept.
  const read = queue.then(() => storage.getItem(textKey(userId, id)));
  const outcome = await withTimeBudget(read, READ_BUDGET_MS);
  return outcome.status === 'settled' ? outcome.value : null;
}
