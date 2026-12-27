/**
 * A per-process memo of immutable reads (the config version routes keep what
 * they read of a version): a least recently used map of promises, bounded by
 * entries AND by bytes.
 *
 * - A load in flight weighs what its caller says it may hold (`loading`, 0
 *   by default); once it resolves, its value's own weight (`weigh`) replaces
 *   that. Both count against the byte bound, so the bound covers the loads in
 *   flight too.
 * - A load that rejects, or whose value `keep` refuses, leaves the memo and
 *   gives its weight back: the next request loads again.
 * - When either bound is passed, the least recently used entries leave first,
 *   loads in flight among them (their callers still get their value; it is not
 *   kept). A value heavier than the byte bound alone is never kept, and a load
 *   whose `loading` alone passes it is never shared.
 * - A load settles on its own entry only: a key that was evicted and loaded
 *   again while the first load was in flight keeps the second load.
 * - Requests share a load in flight, each with its own `signal` (its
 *   deadline). A caller whose signal aborts stops waiting at once, with the
 *   signal's reason. The load's own signal aborts when every caller that
 *   waits with a signal has stopped, unless a caller without a signal waits
 *   on it: one request's deadline never stops a load another request still
 *   waits for. A load that stops leaves the memo at once, so no later caller
 *   waits on it.
 */
interface Entry<T> {
  value: Promise<T>;
  bytes: number;
  settled: boolean;
  /** Callers that wait on the load in flight with a signal. */
  waiting: number;
  /** A caller without a signal waits on it: the load never stops. */
  pinned: boolean;
  stop: AbortController;
}

export class VersionMemo<T> {
  private readonly entries = new Map<string, Entry<T>>();
  private kept = 0;

  constructor(
    private readonly bounds: { entries: number; bytes: number },
    private readonly weigh: (value: T) => number,
  ) {}

  /**
   * The memoized value of `key`, else `load(signal)`'s; `keep` decides whether
   * a loaded value is kept (default: always). `signal` ends this caller's wait
   * (see the header); a caller whose signal aborted already starts no load.
   * `loading`: the weight of the load while it is in flight.
   */
  get(key: string, load: (signal: AbortSignal) => Promise<T>, keep: (value: T) => boolean = () => true, signal?: AbortSignal, loading = 0): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const hit = this.entries.get(key);
    if (hit) {
      this.entries.delete(key);
      this.entries.set(key, hit);
      return this.wait(key, hit, signal);
    }
    const stop = new AbortController();
    const entry: Entry<T> = { value: load(stop.signal), bytes: loading, settled: false, waiting: 0, pinned: false, stop };
    this.entries.set(key, entry);
    this.kept += loading;
    this.evict();
    entry.value.then(
      (value) => {
        entry.settled = true;
        if (this.entries.get(key) !== entry) return;
        // The value's own weight replaces what the load held.
        this.kept -= entry.bytes;
        entry.bytes = 0;
        let bytes = Number.POSITIVE_INFINITY;
        try {
          if (keep(value)) bytes = this.weigh(value);
        } catch {
          // A value it cannot weigh is not kept.
        }
        if (!(bytes <= this.bounds.bytes)) {
          this.entries.delete(key);
          return;
        }
        entry.bytes = bytes;
        this.kept += bytes;
        this.evict();
      },
      () => {
        entry.settled = true;
        this.drop(key, entry);
      },
    );
    return this.wait(key, entry, signal);
  }

  /** Entries kept or in flight. */
  get size(): number {
    return this.entries.size;
  }

  /** The bytes of the entries kept, and the `loading` weight of the loads in flight. */
  get bytes(): number {
    return this.kept;
  }

  /** Whether `key` is kept or in flight. */
  has(key: string): boolean {
    return this.entries.has(key);
  }

  clear(): void {
    this.entries.clear();
    this.kept = 0;
  }

  /** `entry`'s value for one caller, or its `signal`'s reason once that aborts first. */
  private wait(key: string, entry: Entry<T>, signal: AbortSignal | undefined): Promise<T> {
    if (entry.settled) return entry.value;
    if (!signal) {
      entry.pinned = true;
      return entry.value;
    }
    entry.waiting++;
    return new Promise<T>((resolve, reject) => {
      let waits = true;
      const leave = () => {
        if (!waits) return false;
        waits = false;
        entry.waiting--;
        signal.removeEventListener('abort', onAbort);
        return true;
      };
      const onAbort = () => {
        if (!leave()) return;
        if (entry.waiting === 0 && !entry.pinned && !entry.settled) {
          this.drop(key, entry);
          entry.stop.abort(signal.reason);
        }
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      entry.value.then(
        (value) => {
          leave();
          resolve(value);
        },
        (err: unknown) => {
          leave();
          reject(err);
        },
      );
    });
  }

  /** `entry` leaves the memo with its weight, unless another entry took its key. */
  private drop(key: string, entry: Entry<T>): void {
    if (this.entries.get(key) !== entry) return;
    this.entries.delete(key);
    this.kept -= entry.bytes;
  }

  /** Least recently used first, until both bounds hold. */
  private evict(): void {
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= this.bounds.entries && this.kept <= this.bounds.bytes) return;
      this.entries.delete(key);
      this.kept -= entry.bytes;
    }
  }
}
