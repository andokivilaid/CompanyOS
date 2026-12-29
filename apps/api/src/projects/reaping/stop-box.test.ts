import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { logger } from '../../lib/logger';
import * as realSandboxProxyBackend from '../../sandbox-proxy/backend';
import { PlatinumHttpError, PlatinumSandboxNotRunningError } from '../../shared/platinum';

// T11: close the live turn on a box BEFORE `provider.stop()`
// powers it off, via `abortLiveTurnBeforeStop` (exported alongside
// `stopExpiredBox` in stop-box.ts, and reused by session-lifecycle/stop.ts —
// see its own coverage in session-lifecycle/__tests__/stop.test.ts).
//
// Every module `stopExpiredBox` touches is stubbed here so a test can assert
// call ORDER (abort strictly before provider.stop) and that a failed/timed-out/
// unreachable abort never blocks the stop it precedes.

let stopClaimGranted = true;
let stopClaimCalls: Array<{ sandboxId: string; token: string }> = [];
let stopClaimReleaseCalls: Array<{ sandboxId: string; token: string }> = [];
let providerStopCalls: string[] = [];
let providerStopOpts: Array<Record<string, unknown> | undefined> = [];
let loopbackExit: number | null = 0;
let execCalls: string[][] = [];
let providerStopError: Error | null = null;
let applyStoppedCalls: Array<Record<string, unknown>> = [];
let callOrder: string[] = [];

let abortServiceKey: string | null = 'daemon-service-key';
let abortFetchCalls: Array<{ url: string; init: Record<string, unknown> }> = [];
let abortFetchImpl: (url: string, init: Record<string, unknown>) => Promise<Response> = async () =>
  new Response(JSON.stringify({ ok: true }), { status: 200 });
let resolveIngressImpl: () => Promise<unknown> = async () => ({
  url: 'https://daemon.example.test',
  headers: {},
  effectivePort: 8000,
  websocket: false,
});
const originalFetch = globalThis.fetch;

mock.module('./box-queries', () => ({
  claimExpiredSandboxStop: async (sandboxId: string, token: string) => {
    stopClaimCalls.push({ sandboxId, token });
    return stopClaimGranted;
  },
  claimManualSandboxStop: async () => stopClaimGranted,
  releaseSandboxStopClaim: async (sandboxId: string, token: string) => {
    stopClaimReleaseCalls.push({ sandboxId, token });
  },
}));

mock.module('../../platform/providers', () => ({
  // Platinum is the only provider; a stored `daytona` / `e2b` row is not one.
  isProviderName: (name: string) => name === 'platinum',
  getProvider: (_name: string) => ({
    stop: async (externalId: string, opts?: Record<string, unknown>) => {
      callOrder.push('provider.stop');
      providerStopCalls.push(externalId);
      providerStopOpts.push(opts);
      if (providerStopError) throw providerStopError;
    },
    exec: async (_externalId: string, command: string[]) => {
      execCalls.push(command);
      if (loopbackExit === null) throw new Error('platinum exec timeout');
      return { exitCode: loopbackExit, stdout: '', stderr: '' };
    },
  }),
}));

mock.module('./sandbox-state-sync', () => ({
  applyStoppedState: async (input: Record<string, unknown>) => {
    applyStoppedCalls.push(input);
  },
}));

// Spread the real module: `mock.module` replaces it WHOLESALE, so a stub that
// lists exports by hand deletes every export it omits — the failure surfaces in
// whatever unrelated file imports the missing name next, attributed to no test.
// Only `resolveServiceKey` / `resolveSandboxIngress` are overridden — those are
// the two calls `abortLiveTurnBeforeStop` makes before its own `fetch`.
mock.module('../../sandbox-proxy/backend', () => ({
  ...realSandboxProxyBackend,
  resolveServiceKey: async (_externalId: string) => abortServiceKey,
  resolveSandboxIngress: async (_ref: string, _req: unknown) => resolveIngressImpl(),
}));

const { stopExpiredBox, __resetAbortMissSamplerForTests } = await import('./stop-box');

const row = {
  sandboxId: 'sb-1',
  sessionId: 'sess-1',
  externalId: 'ext-1',
  provider: 'platinum' as const,
};

const NOW = new Date('2026-08-15T00:05:00.000Z');

/** Fresh spy for one log channel (bun:test mock with call counts). */
const makeLogSpy = () => mock(() => {});

/** Swap spies into the two channels an abort miss ships on; restore on exit. */
async function withLogSpies(
  run: (spies: {
    info: ReturnType<typeof makeLogSpy>;
    warn: ReturnType<typeof makeLogSpy>;
  }) => Promise<void> | void,
): Promise<void> {
  const info = makeLogSpy();
  const warn = makeLogSpy();
  const origInfo = logger.info;
  const origWarn = console.warn;
  logger.info = info as unknown as typeof logger.info;
  console.warn = warn as unknown as typeof console.warn;
  try {
    await run({ info, warn });
  } finally {
    logger.info = origInfo;
    console.warn = origWarn;
  }
}

beforeEach(() => {
  stopClaimGranted = true;
  stopClaimCalls = [];
  stopClaimReleaseCalls = [];
  providerStopCalls = [];
  providerStopError = null;
  applyStoppedCalls = [];
  callOrder = [];
  __resetAbortMissSamplerForTests();

  abortServiceKey = 'daemon-service-key';
  abortFetchCalls = [];
  abortFetchImpl = async () => new Response(JSON.stringify({ ok: true }), { status: 200 });
  resolveIngressImpl = async () => ({
    url: 'https://daemon.example.test',
    headers: {},
    effectivePort: 8000,
    websocket: false,
  });
  globalThis.fetch = (async (url: unknown, init: unknown) => {
    callOrder.push('abort');
    const record = { url: String(url), init: (init ?? {}) as Record<string, unknown> };
    abortFetchCalls.push(record);
    return abortFetchImpl(record.url, record.init);
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

describe('stopExpiredBox — pre-stop abort', () => {
  test('a deadline that is no longer expired skips reaping and never attempts the abort', async () => {
    stopClaimGranted = false;

    const outcome = await stopExpiredBox(row, NOW, 'deadline_expired');

    expect(outcome).toBe('skipped');
    expect(abortFetchCalls).toEqual([]);
    expect(providerStopCalls).toEqual([]);
  });

  test('issues the daemon abort BEFORE provider.stop() for an expired box', async () => {
    const outcome = await stopExpiredBox(row, NOW, 'deadline_expired');

    expect(outcome).toBe('stopped');
    expect(stopClaimCalls).toEqual([{ sandboxId: 'sb-1', token: expect.any(String) }]);
    expect(abortFetchCalls).toHaveLength(1);
    expect(abortFetchCalls[0]?.url).toBe('https://daemon.example.test/kortix/abort');
    expect(abortFetchCalls[0]?.init.method).toBe('POST');
    // Ordering: the abort call happens strictly before provider.stop().
    expect(callOrder).toEqual(['abort', 'provider.stop']);
    expect(applyStoppedCalls).toHaveLength(1);
    expect(applyStoppedCalls[0]?.stopReason).toBe('deadline_expired');
  });

  test('a row on a removed provider stops locally without a provider call', async () => {
    const outcome = await stopExpiredBox({ ...row, provider: 'daytona' as never }, NOW, 'deadline_expired');

    expect(outcome).toBe('stopped');
    expect(providerStopCalls).toEqual([]);
    expect(applyStoppedCalls).toHaveLength(1);
    expect(applyStoppedCalls[0]?.stopReason).toBe('deadline_expired');
  });

  // The abort is best-effort, never a gate: every way it can fail still stops
  // the box. The same helper runs before the manual stop
  // (session-lifecycle/stop.ts), so this table is its one owner.
  test.each([
    {
      name: 'a timed-out abort',
      setup: () => {
        abortFetchImpl = async () => {
          throw new DOMException('The operation timed out.', 'TimeoutError');
        };
      },
      aborts: 1,
    },
    {
      name: 'a non-2xx abort response',
      setup: () => {
        abortFetchImpl = async () => new Response('{"ok":false}', { status: 502 });
      },
      aborts: 1,
    },
    {
      name: 'no service key on record (no fetch at all)',
      setup: () => {
        abortServiceKey = null;
      },
      aborts: 0,
    },
  ])('$name still stops the box', async ({ setup, aborts }) => {
    setup();

    const outcome = await stopExpiredBox(row, NOW, 'deadline_expired');

    expect(outcome).toBe('stopped');
    expect(abortFetchCalls).toHaveLength(aborts);
    expect(callOrder).toEqual([...(aborts ? ['abort'] : []), 'provider.stop']);
    expect(providerStopCalls).toEqual(['ext-1']);
  });

  // KRTX-619: a bulk idle-reap stops a cohort at once; each box whose daemon is
  // already going down rejects with `TimeoutError: The operation timed out.`.
  // That is an expected miss (the abort never gates the stop), so it ships at
  // info. A warn per box turned a routine reaper backlog into a log spike.
  test('an unreachable daemon (timeout) is an expected miss: info, never warn', async () => {
    abortFetchImpl = async () => {
      throw new DOMException('The operation timed out.', 'TimeoutError');
    };
    await withLogSpies(async ({ info, warn }) => {
      const outcome = await stopExpiredBox(row, NOW, 'deadline_expired');

      expect(outcome).toBe('stopped');
      expect(info).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
    });
  });

  // KRTX-2126: a daemon or platform edge that ANSWERS the abort with a
  // non-2xx (the storm was 502, plus 401/409/503/404) is the same expected
  // miss as the timeout above — every observed decline rode a stop that
  // completed 200. The abort never gates the stop, so a refusal ships at
  // info, never warn.
  test('a declined abort (non-2xx) is an expected miss: info, never warn', async () => {
    abortFetchImpl = async () => new Response('{"ok":false}', { status: 502 });
    await withLogSpies(async ({ info, warn }) => {
      const outcome = await stopExpiredBox(row, NOW, 'deadline_expired');

      expect(outcome).toBe('stopped');
      expect(info).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
    });
  });

  // KRTX-2297: Platinum's org write budget (20/s sustained) throttles the
  // POST /v1/sandboxes/:id/expose the abort's ingress resolve needs; under a
  // stop burst that 429 is the provider working as designed — the reaper's
  // own classifier already treats the same provider message as transient. A
  // best-effort call the provider throttles is a miss, not a fault.
  test('a throttled ingress resolve (Platinum 429 expose) is an expected miss: info, never warn', async () => {
    resolveIngressImpl = async () => {
      throw new PlatinumHttpError(
        'platinum POST /v1/sandboxes/sbx_1/expose -> 429 {"error":"too many write requests for this org (20/s sustained) — retry shortly","code":"rate_limited","bucket":"org_mutation"} retry-after=1',
        429,
        '{"code":"rate_limited"}',
      );
    };
    await withLogSpies(async ({ info, warn }) => {
      const outcome = await stopExpiredBox(row, NOW, 'deadline_expired');

      expect(outcome).toBe('stopped');
      expect(info).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
    });
  });

  // A Platinum box auto-stopped before the abort reaches it answers expose
  // with the typed 409 sandbox_not_running — the designed idle-stop state,
  // not a fault.
  test('an already-stopped Platinum box (typed 409) is an expected miss: info, never warn', async () => {
    resolveIngressImpl = async () => {
      throw new PlatinumSandboxNotRunningError();
    };
    await withLogSpies(async ({ info, warn }) => {
      const outcome = await stopExpiredBox(row, NOW, 'deadline_expired');

      expect(outcome).toBe('stopped');
      expect(info).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
    });
  });

  // A dial that cannot reach the daemon at all — edge up, daemon gone —
  // surfaces as a network-level fetch failure, not a timeout. Same
  // unreachable class: the box is being powered off either way.
  test('a dial the daemon refuses (fetch failed) is an expected miss: info, never warn', async () => {
    abortFetchImpl = async () => {
      throw new TypeError('fetch failed');
    };
    await withLogSpies(async ({ info, warn }) => {
      const outcome = await stopExpiredBox(row, NOW, 'deadline_expired');

      expect(outcome).toBe('stopped');
      expect(info).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
    });
  });

  // The miss line is SAMPLED (the KRTX-614 rate-limit learning): the first
  // miss reports, then at most one line per interval — a burst of misses on
  // one best-effort call must not become the next log spike.
  test('misses are sampled: one line per interval, never one per box', async () => {
    abortFetchImpl = async () => new Response('{"ok":false}', { status: 502 });
    await withLogSpies(async ({ info, warn }) => {
      await stopExpiredBox(row, NOW, 'deadline_expired');
      await stopExpiredBox(row, NOW, 'deadline_expired');
      await stopExpiredBox(row, NOW, 'deadline_expired');

      expect(info).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
    });
  });

  // Sampling covers the EXPECTED misses only. An unexpected failure stays a
  // per-occurrence warn even while a sampled-miss window is open.
  test('an unexpected failure still warns per occurrence, past a sampled miss', async () => {
    abortFetchImpl = async () => new Response('{"ok":false}', { status: 502 });
    await withLogSpies(async ({ info, warn }) => {
      await stopExpiredBox(row, NOW, 'deadline_expired'); // sampled miss consumed
      abortFetchImpl = async () => {
        throw new Error('ingress resolution exploded');
      };
      await stopExpiredBox(row, NOW, 'deadline_expired');

      expect(info).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(1);
    });
  });

  test('a non-timeout abort failure stays a warning', async () => {
    abortFetchImpl = async () => {
      throw new Error('ingress resolution exploded');
    };
    await withLogSpies(async ({ info, warn }) => {
      const outcome = await stopExpiredBox(row, NOW, 'deadline_expired');

      expect(outcome).toBe('stopped');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(info).not.toHaveBeenCalled();
    });
  });

  test('a genuine provider.stop failure still reports errors, independent of the abort outcome', async () => {
    providerStopError = new Error('provider unreachable');
    const warn = console.error;
    console.error = () => {};
    try {
      const outcome = await stopExpiredBox(row, NOW, 'deadline_expired');
      expect(outcome).toBe('errors');
    } finally {
      console.error = warn;
    }

    expect(abortFetchCalls).toHaveLength(1);
    expect(applyStoppedCalls).toEqual([]);
    expect(stopClaimReleaseCalls).toEqual([{ sandboxId: 'sb-1', token: stopClaimCalls[0]?.token }]);
  });

  test('a typed Platinum stop throttle releases the claim and retries on the next pass', async () => {
    providerStopError = new PlatinumHttpError(
      'platinum POST /v1/sandboxes/sbx_synthetic/stop -> 429 retry-after=2',
      429,
      '{"code":"rate_limited"}',
    );
    const errorSpy = mock(() => {});
    const originalError = console.error;
    console.error = errorSpy;
    try {
      expect(await stopExpiredBox(row, NOW, 'deadline_expired')).toBe('skipped');
      expect(errorSpy).not.toHaveBeenCalled();
      expect(applyStoppedCalls).toEqual([]);
      expect(stopClaimReleaseCalls).toEqual([{ sandboxId: 'sb-1', token: stopClaimCalls[0]?.token }]);
      providerStopError = null;
      expect(await stopExpiredBox(row, NOW, 'deadline_expired')).toBe('stopped');
      expect(applyStoppedCalls).toHaveLength(1);
    } finally {
      console.error = originalError;
    }
  });

  test.each([403, 500])('a Platinum stop HTTP %i remains an error', async (status) => {
    providerStopError = new PlatinumHttpError('stop refused', status, '{}');
    const errorSpy = mock(() => {});
    const originalError = console.error;
    console.error = errorSpy;
    try {
      expect(await stopExpiredBox(row, NOW, 'deadline_expired')).toBe('errors');
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(applyStoppedCalls).toEqual([]);
      expect(stopClaimReleaseCalls).toHaveLength(1);
    } finally {
      console.error = originalError;
    }
  });

  // KRTX-667: Platinum's own `stopping` transition outlasts stop()'s 10s
  // confirm bound. The stop was accepted and the VM is on its way down, so this
  // is the lifecycle transition, not a failure: release the claim, retry next
  // pass, and do NOT page an error per box in an idle-reap cohort.
  test('a Platinum stop-confirm timeout while still stopping is a transition, not an error', async () => {
    providerStopError = new Error(
      'Platinum stop for sbx_1 did not reach stopped within 10000ms (last state: stopping)',
    );
    const errorSpy = mock(() => {});
    const origError = console.error;
    console.error = errorSpy as unknown as typeof console.error;
    try {
      const outcome = await stopExpiredBox(row, NOW, 'deadline_expired');
      expect(outcome).toBe('skipped');
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      console.error = origError;
    }

    expect(applyStoppedCalls).toEqual([]);
    expect(stopClaimReleaseCalls).toEqual([{ sandboxId: 'sb-1', token: stopClaimCalls[0]?.token }]);
  });

  // A last state of `running` means the stop did not take. That is a real
  // failure, so the classifier must not swallow it.
  test('a Platinum stop-confirm timeout with the VM still running stays an error', async () => {
    providerStopError = new Error(
      'Platinum stop for sbx_1 did not reach stopped within 10000ms (last state: running)',
    );
    const errorSpy = mock(() => {});
    const origError = console.error;
    console.error = errorSpy as unknown as typeof console.error;
    try {
      const outcome = await stopExpiredBox(row, NOW, 'deadline_expired');
      expect(outcome).toBe('errors');
    } finally {
      console.error = origError;
    }

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(applyStoppedCalls).toEqual([]);
  });

  // KRTX-4687: with Platinum's control plane slow, the stop POST itself times
  // out at the 20s default budget. The stop may already have run — nothing was
  // confirmed either way — so this is "no answer this pass": release the claim
  // and let the next pass's getStatus reconcile the real state, exactly like a
  // transition in progress. An error line here repeats once per box per pass
  // for as long as the provider stays slow.
  test('a Platinum stop POST transport timeout is a next-pass settle, not an error line', async () => {
    providerStopError = new Error(
      'platinum POST /v1/sandboxes/sbx_synthetic/stop timed out after 20000ms (default)',
    );
    providerStopError.name = 'TimeoutError';
    const errorSpy = mock(() => {});
    const origError = console.error;
    console.error = errorSpy as unknown as typeof console.error;
    try {
      const outcome = await stopExpiredBox(row, NOW, 'deadline_expired');
      expect(outcome).toBe('skipped');
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      console.error = origError;
    }

    expect(applyStoppedCalls).toEqual([]);
    expect(stopClaimReleaseCalls).toEqual([{ sandboxId: 'sb-1', token: stopClaimCalls[0]?.token }]);
  });
});

// Prod 2026-11-28: the reaper stopped a box at its 4 h turn deadline while 40
// runaway processes held its memory and the daemon did not answer. The stop
// saved a memory image, and every later start resumed the same stall. A
// deadline stop of a box whose daemon is silent on the box's own loopback now
// keeps only the disk; a daemon silent only through the ingress keeps memory
// (the 2026-09-29 rule: an ingress miss is not a lifecycle fact).
describe('stopExpiredBox: a box whose daemon is dead stops without memory', () => {
  const silentIngress = async () => {
    const err = new Error('The operation timed out.');
    err.name = 'TimeoutError';
    throw err;
  };
  beforeEach(() => {
    providerStopOpts = [];
    execCalls = [];
    loopbackExit = 0;
    stopClaimGranted = true;
    providerStopError = null;
    abortServiceKey = 'daemon-service-key';
    __resetAbortMissSamplerForTests();
  });
  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  test('silent through the ingress and on the box loopback: the provider is asked to drop memory', async () => {
    globalThis.fetch = silentIngress as unknown as typeof fetch;
    loopbackExit = 28;
    await stopExpiredBox(row, NOW, 'deadline_expired');
    expect(execCalls).toHaveLength(1);
    expect(execCalls[0]!.join(' ')).toContain('127.0.0.1:8000/kortix/health');
    expect(providerStopOpts.at(-1)).toEqual({ discardMemory: true });
  });

  test('an exec that cannot reach the box counts as silent too', async () => {
    globalThis.fetch = silentIngress as unknown as typeof fetch;
    loopbackExit = null;
    await stopExpiredBox(row, NOW, 'deadline_expired');
    expect(providerStopOpts.at(-1)).toEqual({ discardMemory: true });
  });

  test('silent only through the ingress: the box keeps its memory', async () => {
    globalThis.fetch = silentIngress as unknown as typeof fetch;
    loopbackExit = 0;
    await stopExpiredBox(row, NOW, 'deadline_expired');
    expect(providerStopOpts.at(-1)?.discardMemory).not.toBe(true);
  });

  test('a daemon that answers the abort keeps memory, and the loopback is never asked', async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as unknown as typeof fetch;
    await stopExpiredBox(row, NOW, 'deadline_expired');
    expect(execCalls).toHaveLength(0);
    expect(providerStopOpts.at(-1)?.discardMemory).not.toBe(true);
  });
});
