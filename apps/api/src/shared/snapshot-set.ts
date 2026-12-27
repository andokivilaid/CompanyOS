/**
 * A set read from the database at most once per 2 s: for anonymous checks
 * that must answer any rate of made-up names without a query each and
 * without a rate limit a flood could use up (the on-demand TLS gate,
 * edge/tls-check.ts).
 */
const RELOAD_MS = 2_000;

type Time = { clock?: () => number; sleep?: (ms: number) => Promise<void> };

/**
 * The value `load` returns for a key, or undefined: createSnapshotSet, with a
 * value per key (for example the account that owns a host).
 *
 * - Loads start at least 2 s apart, and asks that wait share one load: any
 *   rate of asks costs one query per 2 s.
 * - A value found by a load that started in the last 2 s answers at once.
 * - Any other ask waits for a load that starts after it arrived (up to 2 s).
 *   So the set never refuses a value that existed when the ask arrived, and a
 *   removed value is gone within 2 s.
 * - A failed load fails the asks that waited for it; the next ask loads again.
 */
export function createSnapshotMap<V>(load: () => Promise<Iterable<readonly [string, V]>>, time: Time = {}) {
  const clock = time.clock ?? Date.now;
  const sleep = time.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let snapshot: { values: Map<string, V>; startedAt: number } | null = null;
  // The newest load, waiting for its start or running. Each one starts after the one before.
  let upcoming: { startsAt: number; done: Promise<void> } | null = null;

  /** A load that starts at or after `askedAt`. */
  function loadFrom(askedAt: number): Promise<void> {
    if (upcoming && upcoming.startsAt >= askedAt) return upcoming.done;
    const previous = upcoming;
    const startsAt = Math.max(
      askedAt,
      (snapshot?.startedAt ?? -Infinity) + RELOAD_MS,
      (previous?.startsAt ?? -Infinity) + RELOAD_MS,
    );
    const entry: { startsAt: number; done: Promise<void> } = { startsAt, done: Promise.resolve() };
    entry.done = (async () => {
      await previous?.done.catch(() => undefined);
      const wait = startsAt - clock();
      if (wait > 0) await sleep(wait);
      const startedAt = clock();
      const values = await load();
      snapshot = { values: new Map(values), startedAt };
    })().finally(() => {
      if (upcoming === entry) upcoming = null;
    });
    upcoming = entry;
    return entry.done;
  }

  return async (key: string): Promise<V | undefined> => {
    const askedAt = clock();
    if (snapshot && askedAt - snapshot.startedAt < RELOAD_MS && snapshot.values.has(key)) return snapshot.values.get(key);
    await loadFrom(askedAt);
    return snapshot?.values.get(key);
  };
}

/** Whether a value is in the set that `load` returns. The rules are createSnapshotMap's. */
export function createSnapshotSet(load: () => Promise<string[]>, time: Time = {}) {
  const get = createSnapshotMap(async () => (await load()).map((value) => [value, true] as const), time);
  return async (value: string): Promise<boolean> => (await get(value)) !== undefined;
}
