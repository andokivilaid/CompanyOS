/**
 * The per-process memo of config version reads: bounded by entries AND bytes,
 * a load settles on its own entry only, and a load that requests share stops
 * only when the last caller that waits with a signal stops waiting.
 */
import { describe, expect, test } from 'bun:test';
import { VersionMemo } from './memo';

/** A load the test settles by hand. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('VersionMemo', () => {
  test('the least recently used entries leave once the bytes kept pass the byte bound, whatever the entry bound', async () => {
    const memo = new VersionMemo<string>({ entries: 100, bytes: 100 }, (value) => value.length);
    await memo.get('a', async () => 'a'.repeat(40));
    await memo.get('b', async () => 'b'.repeat(40));
    await flush();
    expect([memo.size, memo.bytes]).toEqual([2, 80]);
    await memo.get('c', async () => 'c'.repeat(40));
    await flush();
    // 120 bytes passed 100: `a`, the least recently used, left.
    expect([memo.has('a'), memo.has('b'), memo.has('c'), memo.bytes]).toEqual([false, true, true, 80]);
    let loads = 0;
    await memo.get('b', async () => {
      loads++;
      return 'reloaded';
    });
    expect(loads).toBe(0);
  });

  test('a value heavier than the byte bound alone is never kept', async () => {
    const memo = new VersionMemo<string>({ entries: 100, bytes: 100 }, (value) => value.length);
    await memo.get('small', async () => 'x');
    expect(await memo.get('huge', async () => 'h'.repeat(101))).toHaveLength(101);
    await flush();
    expect([memo.has('huge'), memo.has('small'), memo.bytes]).toEqual([false, true, 1]);
  });

  test('a value `keep` refuses is not kept: the next request loads again', async () => {
    const memo = new VersionMemo<{ complete: boolean }>({ entries: 10, bytes: 1_000 }, () => 1);
    let loads = 0;
    const load = async () => {
      loads++;
      return { complete: false };
    };
    await memo.get('v', load, (value) => value.complete);
    await flush();
    await memo.get('v', load, (value) => value.complete);
    expect(loads).toBe(2);
    expect(memo.has('v')).toBe(false);
  });

  test('the entry bound evicts least recently used first, and a hit counts as a use', async () => {
    const memo = new VersionMemo<number>({ entries: 2, bytes: 1_000 }, () => 1);
    await memo.get('a', async () => 1);
    await memo.get('b', async () => 2);
    await memo.get('a', async () => -1);
    await memo.get('c', async () => 3);
    await flush();
    expect([memo.has('a'), memo.has('b'), memo.has('c')]).toEqual([true, false, true]);
  });

  test('a load that rejects after its key was evicted and loaded again leaves the newer load in place', async () => {
    const memo = new VersionMemo<string>({ entries: 1, bytes: 1_000 }, (value) => value.length);
    const first = deferred<string>();
    const firstGet = memo.get('k', () => first.promise);
    // `other` evicts `k` (one entry at most); `k` loads again, and `other` leaves in turn.
    await memo.get('other', async () => 'o');
    const second = deferred<string>();
    const secondGet = memo.get('k', () => second.promise);
    first.reject(new Error('the first read failed'));
    await expect(firstGet).rejects.toThrow('the first read failed');
    await flush();
    expect(memo.has('k')).toBe(true);
    second.resolve('second');
    expect(await secondGet).toBe('second');
    await flush();
    let loads = 0;
    expect(
      await memo.get('k', async () => {
        loads++;
        return 'third';
      }),
    ).toBe('second');
    expect(loads).toBe(0);
  });

  test('a load that resolves after its key was evicted and loaded again does not count its bytes', async () => {
    const memo = new VersionMemo<string>({ entries: 1, bytes: 1_000 }, (value) => value.length);
    const first = deferred<string>();
    memo.get('k', () => first.promise);
    await memo.get('other', async () => 'o');
    await memo.get('k', async () => 'second');
    await flush();
    first.resolve('first, resolved late');
    await flush();
    expect(memo.bytes).toBe('second'.length);
    expect(await memo.get('k', async () => 'third')).toBe('second');
  });

  test('an entry weighs `loading` while it loads: the bytes count it and evict the least recently used for it; once it settles, its own weight replaces it', async () => {
    const memo = new VersionMemo<string>({ entries: 100, bytes: 100 }, (value) => value.length);
    await memo.get('a', async () => 'a'.repeat(40));
    await memo.get('b', async () => 'b'.repeat(40));
    await flush();
    const load = deferred<string>();
    const got = memo.get('c', () => load.promise, undefined, undefined, 50);
    // 40 + 40 + 50 passes 100: `a`, the least recently used, leaves while `c` loads.
    expect({ bytes: memo.bytes, a: memo.has('a'), b: memo.has('b'), c: memo.has('c') }).toEqual({ bytes: 90, a: false, b: true, c: true });
    load.resolve('c'.repeat(10));
    expect(await got).toBe('c'.repeat(10));
    await flush();
    expect({ bytes: memo.bytes, b: memo.has('b'), c: memo.has('c') }).toEqual({ bytes: 50, b: true, c: true });
  });

  test('a load that rejects, or that its last caller stops waiting for, gives its `loading` weight back', async () => {
    const memo = new VersionMemo<string>({ entries: 100, bytes: 1_000 }, (value) => value.length);
    await memo.get('kept', async () => 'k'.repeat(10));
    const failing = deferred<string>();
    const failed = memo.get('failing', () => failing.promise, undefined, undefined, 300);
    const stop = new AbortController();
    const stopped = memo.get('stopped', () => new Promise<string>(() => {}), undefined, stop.signal, 400);
    expect(memo.bytes).toBe(710);
    failing.reject(new Error('the read failed'));
    await expect(failed).rejects.toThrow('the read failed');
    stop.abort(new Error('deadline'));
    await expect(stopped).rejects.toThrow('deadline');
    await flush();
    expect({ bytes: memo.bytes, failing: memo.has('failing'), stopped: memo.has('stopped') }).toEqual({ bytes: 10, failing: false, stopped: false });
  });
});

describe('VersionMemo: a shared load and the signal of each caller', () => {
  /** A load that never resolves and rejects with its signal's reason when that aborts; `signal()` is the signal it got. */
  function stalledLoad() {
    let got: AbortSignal | undefined;
    const load = (signal: AbortSignal) => {
      got = signal;
      return new Promise<string>((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }));
    };
    return { load, signal: () => got };
  }

  /** How `promise` settled so far. A test reads it after `flush()`, so a promise that never settles fails the test instead of holding it. */
  function track<T>(promise: Promise<T>) {
    const seen: { status: 'pending' | 'resolved' | 'rejected'; value?: T; reason?: unknown } = { status: 'pending' };
    promise.then(
      (value) => Object.assign(seen, { status: 'resolved', value }),
      (reason: unknown) => Object.assign(seen, { status: 'rejected', reason }),
    );
    return seen;
  }

  test('a caller whose signal aborts gets its reason at once; the load goes on for a caller that still waits, and its value is kept', async () => {
    const memo = new VersionMemo<string>({ entries: 10, bytes: 1_000 }, (value) => value.length);
    const value = deferred<string>();
    let loadSignal: AbortSignal | undefined;
    const [a, b] = [new AbortController(), new AbortController()];
    const first = track(
      memo.get(
        'v',
        (signal) => {
          loadSignal = signal;
          return value.promise;
        },
        undefined,
        a.signal,
      ),
    );
    let loads = 0;
    const second = track(
      memo.get(
        'v',
        async () => {
          loads++;
          return 'another load';
        },
        undefined,
        b.signal,
      ),
    );
    const reason = new Error('the first request passed its deadline');
    a.abort(reason);
    await flush();
    expect(first).toEqual({ status: 'rejected', reason });
    expect([loadSignal?.aborted, second.status]).toEqual([false, 'pending']);
    value.resolve('read once');
    await flush();
    expect(second).toEqual({ status: 'resolved', value: 'read once' });
    expect([loads, memo.has('v')]).toEqual([0, true]);
  });

  test('the load stops when the last caller that waits with a signal stops: its signal aborts with that reason, it leaves the memo at once, and the next caller loads again', async () => {
    const memo = new VersionMemo<string>({ entries: 10, bytes: 1_000 }, (value) => value.length);
    const stalled = stalledLoad();
    const [a, b] = [new AbortController(), new AbortController()];
    const first = track(memo.get('v', stalled.load, undefined, a.signal));
    const second = track(memo.get('v', stalled.load, undefined, b.signal));
    const early = new Error('a passed its deadline');
    a.abort(early);
    await flush();
    expect(first).toEqual({ status: 'rejected', reason: early });
    expect([stalled.signal()?.aborted, memo.has('v'), second.status]).toEqual([false, true, 'pending']);
    const last = new Error('b passed its deadline');
    b.abort(last);
    expect([stalled.signal()?.aborted, stalled.signal()?.reason, memo.has('v')]).toEqual([true, last, false]);
    await flush();
    expect(second).toEqual({ status: 'rejected', reason: last });
    expect(await memo.get('v', async () => 'loaded again')).toBe('loaded again');
  });

  test('a caller without a signal keeps the load going: the abort of every caller with one does not stop it', async () => {
    const memo = new VersionMemo<string>({ entries: 10, bytes: 1_000 }, (value) => value.length);
    const value = deferred<string>();
    let loadSignal: AbortSignal | undefined;
    const a = new AbortController();
    const first = track(
      memo.get(
        'v',
        (signal) => {
          loadSignal = signal;
          return value.promise;
        },
        undefined,
        a.signal,
      ),
    );
    const unbounded = track(memo.get('v', async () => 'another load'));
    const reason = new Error('a passed its deadline');
    a.abort(reason);
    await flush();
    expect(first).toEqual({ status: 'rejected', reason });
    expect([loadSignal?.aborted, unbounded.status]).toEqual([false, 'pending']);
    value.resolve('read once');
    await flush();
    expect(unbounded).toEqual({ status: 'resolved', value: 'read once' });
  });

  test('a caller whose signal aborted already starts no load', async () => {
    const memo = new VersionMemo<string>({ entries: 10, bytes: 1_000 }, (value) => value.length);
    let loads = 0;
    const reason = new Error('passed its deadline');
    const load = async () => {
      loads++;
      return 'x';
    };
    const got = track(memo.get('v', load, undefined, AbortSignal.abort(reason)));
    await flush();
    expect(got).toEqual({ status: 'rejected', reason });
    expect([loads, memo.has('v')]).toEqual([0, false]);
  });

  test('a kept value answers a caller with a signal; that signal aborting later changes nothing', async () => {
    const memo = new VersionMemo<string>({ entries: 10, bytes: 1_000 }, (value) => value.length);
    await memo.get('v', async () => 'kept');
    await flush();
    const a = new AbortController();
    const got = track(memo.get('v', async () => 'another load', undefined, a.signal));
    a.abort(new Error('late'));
    await flush();
    expect(got).toEqual({ status: 'resolved', value: 'kept' });
    expect(memo.has('v')).toBe(true);
  });
});
