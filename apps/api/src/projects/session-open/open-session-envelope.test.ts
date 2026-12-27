/**
 * Characterization tests for the session-open orchestrator (`openSession`).
 *
 * These pin the response ENVELOPE of each orchestration branch at the handler
 * level — the payload `/start` serves a polling client — so a structural split
 * of `routes/shared.ts` (KRTX-274) is provably behavior-preserving. The file
 * imports `openSession` through `./index` (the facade path every consumer
 * uses) before and after the split; if an envelope field moves, these fail.
 *
 * The six branches are the ones `runOpenSession` serves without touching a
 * real provider or database: a stopped-wake replay, a wake cooldown, a
 * terminal stamped failure, a hibernated resume, an in-place recovery claim
 * on a removed box, the runtime booting, and the ready hand-off. `db`,
 * `getProvider`, `ensureRuntimeSessionPin`, and the recovery collaborators
 * are scripted per test; the projection/fence modules under test stay real.
 */
import type { sessionSandboxes } from '@kortix/db';
import { beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { logger } from '../../lib/logger';
import * as realRuntimeMapping from '../runtime-session-mapping';
import * as realRuntimeFetch from '../session-lifecycle/runtime-fetch';
import * as realProviders from '../../platform/providers';
import * as realRuntimeIdentity from '../runtime-identity';
import * as realRuntimeWakeFence from '../session-lifecycle/runtime-wake-fence';
import * as realAdmitRunningSandbox from '../../runtime-convergence/admit-running-sandbox';

/** Scriptable statement results, shifted in program order. */
let selectQueue: unknown[][] = [];
let updateQueue: unknown[][] = [];
let updateCalls = 0;

/**
 * A thenable drizzle chain: `.where()` returns the builder (`.limit()` may
 * follow), an awaited bare chain resolves the next scripted result, and
 * `.returning()` resolves its own. Shifts happen in program order.
 */
function statement(queue: unknown[][]): {
  from: () => ReturnType<typeof statement>;
  where: () => ReturnType<typeof statement>;
  limit: () => ReturnType<typeof statement>;
  set: () => ReturnType<typeof statement>;
  returning: () => Promise<unknown[]>;
  then: <T>(onFulfilled: (value: unknown[]) => T) => Promise<T>;
} {
  const builder = {
    from: () => builder,
    where: () => builder,
    limit: () => builder,
    set: () => builder,
    returning: () => Promise.resolve(queue.shift() ?? []),
    then: <T>(onFulfilled: (value: unknown[]) => T) =>
      Promise.resolve(queue.shift() ?? []).then(onFulfilled),
  } as ReturnType<typeof statement>;
  return builder;
}

mock.module('../../shared/db', () => ({
  db: {
    select: () => statement(selectQueue),
    update: () => {
      updateCalls += 1;
      return statement(updateQueue);
    },
    delete: () => statement(updateQueue),
    insert: () => statement(updateQueue),
    execute: async () => [],
  },
  transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({}),
  afterCommit: async (fn: () => unknown) => fn(),
  hasDatabase: true,
}));

/** A provider whose `getStatus` answers from a per-test queue. */
let providerStatuses: string[] = [];
let recoverInPlaceResult: 'running' | 'recovering' | 'unavailable' = 'unavailable';
/** When set, the provider's `recoverInPlace` call itself fails — a thrown probe. */
let recoverInPlaceThrows = false;
mock.module('../../platform/providers', () => ({
  ...realProviders,
  getProvider: (name: string) => ({
    getStatus: async () => providerStatuses.shift() ?? 'unknown',
    recoverInPlace: async () => {
      if (recoverInPlaceThrows) throw new Error('gateway 429');
      return recoverInPlaceResult;
    },
    start: async () => {},
    stop: async () => {},
    name,
  }),
}));

let recoveryClaims: Array<Record<string, unknown>> = [];
let recoveryAcceptedRows: Array<Record<string, unknown>> = [];
/** Rows handed to the preserve path, for asserting what the report guard sees. */
let preservedRows: Array<typeof sessionSandboxes.$inferSelect> = [];
mock.module('../runtime-identity', () => ({
  ...realRuntimeIdentity,
  claimInPlaceRuntimeRecovery: async (row: Record<string, unknown>) =>
    recoveryClaims.shift() ?? null,
  markInPlaceRuntimeRecoveryAccepted: async (
    claim: Record<string, unknown>,
    recovery: string,
  ) => recoveryAcceptedRows.shift() ?? null,
  retireUnmaterializedRuntime: async () => {},
  parkEstablishedRuntime: async (row: Record<string, unknown>) => ({ ...row, status: 'stopped' }),
  preserveEstablishedRuntime: async (row: typeof sessionSandboxes.$inferSelect) => {
    preservedRows.push(row);
    return { ...row, status: 'stopped' as const };
  },
}));

/** The detached wake fence is stubbed: the resume test pins the CLAIM, not the poll. */
let wakeStarted = 0;
mock.module('../session-lifecycle/runtime-wake-fence', () => ({
  ...realRuntimeWakeFence,
  executeClaimedRuntimeWake: async () => {
    wakeStarted += 1;
    return 'cancelled';
  },
}));

/** The daemon round trip is scripted; every branch below decides off its answer. */
let pinResults: Array<Record<string, unknown>> = [];
mock.module('../runtime-session-mapping', () => ({
  ...realRuntimeMapping,
  ensureRuntimeSessionPin: async () => pinResults.shift() ?? { pin: null, changed: false, reason: 'not_ready' },
  /** The floor's fresh health read routes to the scripted transport below. */
  sandboxRuntimeEndpoint: async () => ({ url: 'http://ext.test:8000', headers: {} }),
}));

/** Scripted `/kortix/health` bodies for the runtime floor's own read (the capability read is stubbed to null above). */
let healthBodies: Array<Record<string, unknown>> = [];
mock.module('../session-lifecycle/runtime-fetch', () => ({
  ...realRuntimeFetch,
  runtimeCapabilities: async () => null,
  sessionRuntimeFetch: async () => {
    const body = healthBodies.shift();
    if (!body) throw new Error('offline');
    return new Response(JSON.stringify(body), { status: 200 });
  },
}));

/** Runtime admission runs on every open of a running box; it admits every box here. */
mock.module('../../runtime-convergence/admit-running-sandbox', () => ({
  ...realAdmitRunningSandbox,
  admitRunningSandbox: async () => ({ admitted: true }),
}));

/** The guarantee wiring pulls sandbox-proxy/backend into the module graph; never load it here. */
mock.module('../lib/legacy-runtime-bootstrap-wiring', () => ({
  guaranteeCurrentRuntimeOnOpen: async () => ({ action: 'proceed', classification: null }),
}));

/** The ready-stage model repair must not touch anything. */
mock.module('../lib/session-model-repair', () => ({
  pinNeedsRepair: () => false,
  repairRetiredSessionModelOnOpen: async () => {},
}));

const { openSession } = await import('./index');

/** The envelope's `observedAt` is the real clock; fixtures are relative to it. */
const NOW_MS = () => Date.now();

function row(
  status: string,
  metadata: Record<string, unknown>,
  overrides: Partial<Record<string, unknown>> = {},
): typeof sessionSandboxes.$inferSelect {
  return {
    sandboxId: 'sess-1',
    sessionId: 'sess-1',
    projectId: 'proj-1',
    accountId: 'acct-1',
    provider: 'platinum',
    externalId: 'ext-1',
    baseUrl: null,
    status,
    config: {},
    metadata,
    lastUsedAt: null,
    deadlineAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as unknown as typeof sessionSandboxes.$inferSelect;
}

const VISIBLE = {
  row: {
    status: 'active',
    sandboxProvider: 'platinum',
    baseRef: null,
    agentName: 'default',
    runtimeSessionId: null,
    accountId: 'acct-1',
    metadata: null,
  },
};
const LOADED = { row: {} as never, userId: 'user-1' };

const args = (agentName = 'default', runtimeSessionId: string | null = null) => ({
  loaded: LOADED,
  visible: { ...VISIBLE, row: { ...VISIBLE.row, agentName, runtimeSessionId: runtimeSessionId } },
  projectId: 'proj-1',
  sessionId: 'sess-1',
});

beforeEach(() => {
  selectQueue = [];
  updateQueue = [];
  updateCalls = 0;
  providerStatuses = [];
  pinResults = [];
  recoveryClaims = [];
  recoveryAcceptedRows = [];
  preservedRows = [];
  wakeStarted = 0;
  recoverInPlaceResult = 'unavailable';
  recoverInPlaceThrows = false;
  healthBodies = [];
});

describe('openSession response envelope — one pin per orchestration branch', () => {
  test('a stopped row with a wake in flight replays starting/runtime_waking without a provider call', async () => {
    const nowMs = NOW_MS();
    const wakingAt = new Date(nowMs - 10_000).toISOString();
    selectQueue = [
      [
        row('stopped', {
          runtimeWakeId: 'wake-1',
          runtimeWakeStartedAt: wakingAt,
          runtimeWakeLeaseExpiresAt: new Date(nowMs + 200_000).toISOString(),
          runtimeWakeProviderStatus: 'starting',
        }),
      ],
    ];

    const result = await openSession(args());

    expect(result.stage).toBe('starting');
    expect(result.retriable).toBe(true);
    expect(result.reason).toBe('runtime_waking');
    expect(result.agent_name).toBe('default');
    expect(result.runtime_session_id).toBeNull();
    expect(result.runtime_url).toBe('/p/ext-1/8000');
    expect(result.sandbox?.sandbox_id).toBe('sess-1');
    expect(result.sandbox?.external_id).toBe('ext-1');
    expect(result.sandbox?.status).toBe('stopped');
    // The envelope says what THIS call did: it replayed a live wake.
    expect(result.action).toBe('awaited_wake');
    expect(typeof result.observed_at).toBe('string');
    expect(result.observation).toBeDefined();
    // No provider was contacted and no wake was claimed.
    expect(providerStatuses).toEqual([]);
    expect(wakeStarted).toBe(0);
    expect(updateCalls).toBe(0);
  });

  test('a failed wake inside its cooldown answers starting/runtime_wake_cooldown, honestly retriable', async () => {
    const nowMs = NOW_MS();
    const failedAt = new Date(nowMs - 30_000).toISOString();
    selectQueue = [
      [
        row('stopped', {
          stopReason: 'runtime_wake_failed',
          runtimeWakeError: 'provider_not_running',
          runtimeWakeFailedAt: failedAt,
          runtimeStartFailedAt: failedAt,
          runtimeStartFailureCount: 1,
          runtimeStartRetryAfterAt: new Date(nowMs + 90_000).toISOString(),
        }),
      ],
    ];

    const result = await openSession(args());

    expect(result.stage).toBe('starting');
    expect(result.retriable).toBe(true);
    expect(result.reason).toBe('runtime_wake_cooldown');
    expect(result.runtime_url).toBe('/p/ext-1/8000');
    expect(result.failure?.retryable).toBe(true);
    expect(result.failure?.evidence?.attempts).toBe(1);
    expect(result.failure?.evidence?.check).toBe('provider_not_running');
    expect(result.action).toBe('cooling_down');
  });

  test('a spent attempt budget answers a terminal failed payload naming the check', async () => {
    const failedAt = new Date(NOW_MS() - 60_000).toISOString();
    selectQueue = [
      [
        row('stopped', {
          stopReason: 'runtime_wake_failed',
          runtimeWakeError: 'provider_not_running',
          runtimeStartFailedAt: failedAt,
          runtimeStartFailureCount: 5,
          runtimeStartRetryAfterAt: failedAt,
        }),
      ],
    ];

    const result = await openSession(args('agent-x'));

    expect(result.stage).toBe('failed');
    expect(result.retriable).toBe(false);
    expect(result.reason).toBe('runtime_wake_failed');
    expect(result.agent_name).toBe('agent-x');
    expect(result.failure?.evidence?.attempts).toBe(5);
    expect(result.failure?.message).toContain('5 attempts');
    // A terminal replay is still a replay: no provider call, awaited_wake.
    expect(result.action).toBe('awaited_wake');
    expect(providerStatuses).toEqual([]);
  });

  test('a hibernated box with a provider answer resumes in place and answers runtime_waking', async () => {
    const nowMs = NOW_MS();
    selectQueue = [
      [row('stopped', {})],
      // The post-resume re-read: the claim was won, the row is waking.
      [
        row('stopped', {
          runtimeWakeId: 'wake-claimed',
          runtimeWakeStartedAt: new Date(nowMs - 1_000).toISOString(),
          runtimeWakeLeaseExpiresAt: new Date(nowMs + 200_000).toISOString(),
        }),
      ],
    ];
    updateQueue = [[{ sandboxId: 'sess-1' }]]; // the claim CAS won
    providerStatuses = ['stopped'];

    const result = await openSession(args());

    expect(result.stage).toBe('starting');
    expect(result.reason).toBe('runtime_waking');
    expect(result.retriable).toBe(true);
    expect(result.sandbox?.status).toBe('stopped');
    expect(result.runtime_url).toBe('/p/ext-1/8000');
    // The claim, the detached fence, and the resumed action are all pinned.
    expect(updateCalls).toBe(1);
    expect(wakeStarted).toBe(1);
    expect(result.action).toBe('resumed');
  });

  test('an errored row with an existing box reopens and resumes instead of returning the failure card', async () => {
    // An established session whose sandbox row was left `error` (legacy proxy
    // traffic marked a stopped box dead): its box and workspace volume are
    // intact, so opening it must resume in place, never answer the terminal
    // start-failure card with "No saved prompt is available".
    const nowMs = NOW_MS();
    selectQueue = [
      [row('error', {})],
      // The post-resume re-read: the claim was won, the row is waking.
      [
        row('stopped', {
          runtimeWakeId: 'wake-claimed',
          runtimeWakeStartedAt: new Date(nowMs - 1_000).toISOString(),
          runtimeWakeLeaseExpiresAt: new Date(nowMs + 200_000).toISOString(),
        }),
      ],
    ];
    updateQueue = [
      [row('stopped', {})], // reopenErrored: error -> stopped
      [{ sandboxId: 'sess-1' }], // the wake claim CAS won
    ];
    providerStatuses = ['stopped'];

    const result = await openSession({
      ...args(),
      visible: { ...VISIBLE, row: { ...VISIBLE.row, status: 'stopped' } },
    });

    expect(result.stage).toBe('starting');
    expect(result.reason).toBe('runtime_waking');
    expect(result.retriable).toBe(true);
    expect(result.failure ?? null).toBeNull();
    expect(result.sandbox?.status).toBe('stopped');
    expect(result.action).toBe('resumed');
    expect(updateCalls).toBe(2);
    expect(wakeStarted).toBe(1);
  });

  test('a removed box recovers in place when the claim is won and the provider restores', async () => {
    const removedAt = new Date(NOW_MS() - 10 * 60_000).toISOString();
    const recovered = row('provisioning', { runtimeIdentityState: 'recovering' });
    selectQueue = [[row('active', { initSucceededAt: removedAt })]];
    providerStatuses = ['removed'];
    recoverInPlaceResult = 'recovering';
    recoveryClaims = [{ row: row('active', { initSucceededAt: removedAt }), id: 'claim-1' }];
    recoveryAcceptedRows = [recovered];

    const result = await openSession(args('default', 'oc-current'));

    expect(result.stage).toBe('starting');
    expect(result.retriable).toBe(true);
    expect(result.reason).toBe('runtime_restoring_in_place');
    expect(result.runtime_session_id).toBe('oc-current');
    expect(result.runtime_url).toBe('/p/ext-1/8000');
    expect(result.sandbox?.metadata).toEqual({ runtimeIdentityState: 'recovering' });
    expect(result.action).toBe('restored');
  });

  test('a thrown in-place recovery probe answers the retryable recovery card, never a loss report', async () => {
    // The probe THREW — a failed round-trip (a 429, a 5xx, a network error),
    // never a provider verdict. The shared background gate (KRTX-4567) maps a
    // throw to "indeterminate"; the open path must too: only an explicit
    // `unavailable` answer authorizes the loss.
    const removedAt = new Date(NOW_MS() - 10 * 60_000).toISOString();
    selectQueue = [[row('active', { initSucceededAt: removedAt })]];
    providerStatuses = ['removed'];
    recoverInPlaceThrows = true;
    recoveryClaims = [{ row: row('active', { initSucceededAt: removedAt }), id: 'claim-1' }];

    const result = await openSession(args('default', 'oc-current'));

    expect(result.stage).toBe('starting');
    expect(result.retriable).toBe(true);
    expect(result.reason).toBe('runtime_recovery_in_progress');
    expect(result.runtime_url).toBe('/p/ext-1/8000');
    expect(result.sandbox?.external_id).toBe('ext-1');
    // No loss write happened: the preserve path was never reached.
    expect(preservedRows).toEqual([]);
    // The recovery lease ends nothing: no accepted-recovery row either.
    expect(recoveryAcceptedRows).toEqual([]);
  });

  test('a removed box whose recovery probe answers unavailable preserves-and-reports the loss once', async () => {
    // The provider SPOKE: its explicit `unavailable` is the sole loss
    // authority. The open path preserves the identity and reports exactly
    // once — this is the branch a thrown probe must not piggyback onto.
    const removedAt = new Date(NOW_MS() - 10 * 60_000).toISOString();
    selectQueue = [[row('active', { initSucceededAt: removedAt })]];
    providerStatuses = ['removed'];
    recoverInPlaceResult = 'unavailable';
    recoveryClaims = [{ row: row('active', { initSucceededAt: removedAt }), id: 'claim-1' }];

    const result = await openSession(args('default', 'oc-current'));

    expect(result.stage).toBe('failed');
    expect(result.retriable).toBe(false);
    expect(result.reason).toBe('runtime_identity_unavailable');
    expect(result.runtime_url).toBe('/p/ext-1/8000');
    expect(preservedRows).toHaveLength(1);
  });

  test('a recovery claim another caller owns answers the retryable recovery card', async () => {
    // The claim was lost to a concurrent owner: the row is already under a
    // live recovery lease, so the answer is the same retryable card.
    const removedAt = new Date(NOW_MS() - 10 * 60_000).toISOString();
    selectQueue = [[row('active', { initSucceededAt: removedAt })]];
    providerStatuses = ['removed'];
    recoveryClaims = [];

    const result = await openSession(args('default', 'oc-current'));

    expect(result.stage).toBe('starting');
    expect(result.retriable).toBe(true);
    expect(result.reason).toBe('runtime_recovery_in_progress');
    expect(preservedRows).toEqual([]);
  });

  test('a recovery this open claimed but lost mid-mark answers the same retryable card', async () => {
    // The claim was won and the provider answered, but the accept-write was
    // raced by another writer: the row is recovering somewhere else, so the
    // answer is the retryable card, not a terminal one and not a loss.
    const removedAt = new Date(NOW_MS() - 10 * 60_000).toISOString();
    selectQueue = [[row('active', { initSucceededAt: removedAt })]];
    providerStatuses = ['removed'];
    recoverInPlaceResult = 'recovering';
    recoveryClaims = [{ row: row('active', { initSucceededAt: removedAt }), id: 'claim-1' }];
    recoveryAcceptedRows = [];

    const result = await openSession(args('default', 'oc-current'));

    expect(result.stage).toBe('starting');
    expect(result.retriable).toBe(true);
    expect(result.reason).toBe('runtime_recovery_in_progress');
    expect(preservedRows).toEqual([]);
    // The provider still recovered: nothing must undo or report it.
    expect(recoveryAcceptedRows).toEqual([]);
  });

  test('a removed box already parked as lost skips the recovery claim and answers the terminal card', async () => {
    // The row was preserved as lost on an earlier open (its report already
    // fired once). Re-claiming would overwrite runtimeIdentityState before the
    // once-per-identity guard reads it — the 2026-10-16 loop (163 duplicate
    // runtime.lost reports). The open must preserve silently instead.
    const parkedAt = new Date(NOW_MS() - 30 * 60_000).toISOString();
    selectQueue = [
      [
        row('stopped', {
          runtimeIdentityState: 'unavailable',
          preservedExternalId: 'ext-1',
          runtimeUnavailableReason: 'runtime_removed',
          runtimeUnavailableAt: parkedAt,
          stopReason: 'provider_removed',
          stoppedAt: parkedAt,
        }),
      ],
    ];
    providerStatuses = ['removed'];
    // Sentinels: if the claim were attempted, these get consumed and the
    // provider would be asked for an in-place restore again.
    recoveryClaims = [{ row: row('stopped', { runtimeIdentityState: 'recovery_claimed' }), id: 'claim-1' }];
    recoveryAcceptedRows = [row('provisioning', { runtimeIdentityState: 'recovering' })];

    const result = await openSession(args('default', 'oc-current'));

    // The same terminal lost card the FIRST open after the loss served.
    expect(result.stage).toBe('failed');
    expect(result.retriable).toBe(false);
    expect(result.reason).toBe('runtime_identity_unavailable');
    expect(result.runtime_url).toBe('/p/ext-1/8000');
    // The claim was not attempted (the sentinels survive) and no restore was
    // requested — the only provider contact is the status probe, consumed by
    // the stopped-row pre-probe and reused downstream.
    expect(recoveryClaims).toHaveLength(1);
    expect(recoveryAcceptedRows).toHaveLength(1);
    expect(providerStatuses).toEqual([]);
    // The preserve path ran against the row AS PARKED, so the report guard
    // inside the real preserveEstablishedRuntime sees 'unavailable' and stays
    // silent — the mocked stub here receives exactly that row.
    const [preserved] = preservedRows;
    expect(preservedRows).toHaveLength(1);
    expect(preserved).toBeDefined();
    expect(preserved?.metadata).toMatchObject({
      runtimeIdentityState: 'unavailable',
      preservedExternalId: 'ext-1',
    });
  });

  test('a provider-running box whose OpenCode is still booting answers starting/not_ready', async () => {
    selectQueue = [[row('active', {})]];
    providerStatuses = ['running'];
    pinResults = [{ pin: null, changed: false, reason: 'not_ready', bootPhase: 'opencode-start' }];

    const result = await openSession(args());

    expect(result.stage).toBe('starting');
    expect(result.retriable).toBe(true);
    expect(result.reason).toBe('not_ready');
    expect(result.runtime_session_id).toBeNull();
    expect(result.sandbox?.external_id).toBe('ext-1');
    expect(result.runtime_url).toBe('/p/ext-1/8000');
    // Booting answers skip the guarantee and admission phases entirely.
    expect(result.action).toBe('checked_provider');
  });

  test('a provider-running box with a resolved pin hands the runtime over ready', async () => {
    selectQueue = [[row('active', {})]];
    providerStatuses = ['running'];
    pinResults = [{ pin: 'oc-pin-1', changed: false, reason: 'unchanged', sessions: [] }];

    const result = await openSession(args());

    expect(result.stage).toBe('ready');
    expect(result.retriable).toBe(false);
    expect(result.reason).toBe('unchanged');
    expect(result.runtime_session_id).toBe('oc-pin-1');
    expect(result.runtime_url).toBe('/p/ext-1/8000');
    expect(result.sandbox?.status).toBe('active');
    expect(result.action).toBe('checked_provider');
    expect(typeof result.observed_at).toBe('string');
  });

  test('a pinned box below the runtime floor is refused; its retry opens stay silent in the logs', async () => {
    // Prod 2026-11-07 (KRTX-4457): the supervisor latched the box's updates off
    // after a rollback, and a box that cannot reach the floor refuses on every
    // open of its session (retry bursts every ~10 min for days) — one naming
    // per box+reason in the log window: the envelope is served every time, the
    // log names it once.
    const pinnedHealth = { runtime: { pinned: true } };
    healthBodies = [pinnedHealth];
    selectQueue = [[row('active', {})]];
    providerStatuses = ['running'];
    pinResults = [{ pin: 'oc-pin-1', changed: false, reason: 'unchanged', sessions: [] }];

    const floorLogs: string[] = [];
    const stash = (level: string, message: string) => {
      floorLogs.push(`${level}: ${message}`);
    };
    const infoSpy = spyOn(logger, 'info').mockImplementation((message: string) => {
      stash('info', message);
    });
    const warnSpy = spyOn(logger, 'warn').mockImplementation((message: string) => {
      stash('warn', message);
    });
    try {
      const first = await openSession(args());
      expect(first.stage).toBe('failed');
      expect(first.retriable).toBe(false);
      expect(first.reason).toBe('runtime_below_floor');
      expect(first.failure?.evidence?.check).toContain('runtime_below_floor:pinned');
      expect(first.sandbox?.external_id).toBe('ext-1');

      healthBodies = [pinnedHealth];
      selectQueue = [[row('active', {})]];
      providerStatuses = ['running'];
      pinResults = [{ pin: 'oc-pin-1', changed: false, reason: 'unchanged', sessions: [] }];
      const retry = await openSession(args());
      expect(retry.stage).toBe('failed');
      expect(retry.reason).toBe('runtime_below_floor');
      expect(retry.retriable).toBe(false);
    } finally {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
    }
    // The refusal is named once: no repeat for the retry open in the same window.
    expect(floorLogs).toEqual([
      'info: [runtime-floor] box below the runtime floor',
      'warn: [runtime-floor] refusing a box that cannot reach the runtime floor',
    ]);
  });
});
