/**
 * A per-process budget of paths: the loads in flight of the config version
 * routes (a list's sample of a version's changes, a detail's changed paths
 * and its files and diff) hold paths against one ceiling, so the paths they
 * hold in one process together never pass it, however many requests run.
 * The routes hold through {@link SharedPathBudget}, which gives each
 * workspace a share of it.
 *
 * - `hold(n, signal)` resolves once `n` paths fit, with the function that
 *   gives them back; a second call of it gives back nothing.
 * - First come, first served: an ask waits while an ask before it waits, so
 *   small asks never pass a large one for ever.
 * - A wait stops when its signal aborts: it rejects with the signal's reason
 *   and leaves the queue, and an ask behind it that fits then is granted. A
 *   signal that aborted already holds nothing.
 * - An ask over the ceiling could never fit: a RangeError at once.
 */
export class PathBudget {
  private held = 0;
  private readonly queue: Array<{ n: number; grant: () => void }> = [];

  constructor(readonly max: number) {}

  /** The paths held now. */
  get inUse(): number {
    return this.held;
  }

  /** The asks that wait. */
  get waiting(): number {
    return this.queue.length;
  }

  /** Hold `n` paths once they fit; the function it resolves with gives them back. */
  hold(n: number, signal?: AbortSignal): Promise<() => void> {
    if (!Number.isInteger(n) || n < 0 || n > this.max) return Promise.reject(new RangeError(`An ask of ${n} paths never fits in a budget of ${this.max}.`));
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.queue.length === 0 && this.held + n <= this.max) {
      this.held += n;
      return Promise.resolve(this.giveBack(n));
    }
    return new Promise<() => void>((resolve, reject) => {
      const onAbort = () => {
        const at = this.queue.indexOf(ask);
        if (at < 0) return;
        this.queue.splice(at, 1);
        reject(signal!.reason);
        this.drain();
      };
      const ask = {
        n,
        grant: () => {
          signal?.removeEventListener('abort', onAbort);
          this.held += n;
          resolve(this.giveBack(n));
        },
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.queue.push(ask);
    });
  }

  private giveBack(n: number): () => void {
    let given = false;
    return () => {
      if (given) return;
      given = true;
      this.held -= n;
      this.drain();
    };
  }

  /** Grant the asks at the head of the queue while they fit. */
  private drain(): void {
    while (this.queue.length > 0 && this.held + this.queue[0]!.n <= this.max) this.queue.shift()!.grant();
  }
}

/**
 * A {@link PathBudget} of `max` paths that keys (workspaces) share, each key
 * at most `share` of it at once.
 *
 * - `hold(key, n, signal)` first holds `n` of the key's own share, then `n`
 *   of the shared budget. An ask past the key's share waits in the key's own
 *   queue, never in the shared one, so one key holds and asks at most
 *   `share` of the shared budget, waits included.
 * - The guarantee, with `share = max / k`: k − 1 keys hold at most
 *   `max − share` together, so the ask of any other key (at most `share`)
 *   fits at once. A key waits for the shared budget only while k or more
 *   other keys hold paths.
 * - First come, first served within a key and in the shared queue; a wait
 *   stops when its signal aborts, as {@link PathBudget} says.
 * - An ask over `share` could never fit: a RangeError at once.
 */
export class SharedPathBudget {
  private readonly shared: PathBudget;
  private readonly shares = new Map<string, PathBudget>();

  constructor(
    readonly max: number,
    readonly share: number,
  ) {
    this.shared = new PathBudget(max);
  }

  /** The paths held now, all keys together. */
  get inUse(): number {
    return this.shared.inUse;
  }

  /** The asks that wait, in the keys' queues and in the shared one. */
  get waiting(): number {
    let n = this.shared.waiting;
    for (const own of this.shares.values()) n += own.waiting;
    return n;
  }

  /** Hold `n` paths for `key` once they fit in its share and in the shared budget; the function it resolves with gives them back. */
  async hold(key: string, n: number, signal?: AbortSignal): Promise<() => void> {
    let own = this.shares.get(key);
    if (!own) {
      own = new PathBudget(this.share);
      this.shares.set(key, own);
    }
    let giveOwn: () => void;
    try {
      giveOwn = await own.hold(n, signal);
    } catch (err) {
      this.forget(key, own);
      throw err;
    }
    let giveShared: () => void;
    try {
      giveShared = await this.shared.hold(n, signal);
    } catch (err) {
      giveOwn();
      this.forget(key, own);
      throw err;
    }
    let given = false;
    return () => {
      if (given) return;
      given = true;
      giveShared();
      giveOwn();
      this.forget(key, own);
    };
  }

  /** Drop `key`'s share once it holds nothing and nothing waits in it. */
  private forget(key: string, own: PathBudget): void {
    if (own.inUse === 0 && own.waiting === 0 && this.shares.get(key) === own) this.shares.delete(key);
  }
}
