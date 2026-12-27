// A failed keyed create with no session is retryable under the same key
// (KRTX-6019): the sandbox capacity queue reuses one idempotency key across
// attempts, so the replay must reclaim the dead row instead of replaying a 500.
//
// Same mocking caveat as the sibling session-lifecycle test files:
// `mock.module` is process-global in bun:test, so this file runs on its own
// under `--isolate`.
import { beforeEach, expect, mock, test } from 'bun:test';
import type { SessionLifecycleCommandRow } from '../store';
import type { CreateSessionCommand } from '../types';
import type { ProjectRow } from '../../lib/serializers';

const ACCOUNT_ID = 'acct-1';
const PROJECT_ID = 'proj-1';
const KEY = 'key-1';
const COMMAND_ID = 'cmd-existing-1';
const SESSION_ID = 'sess-1';

let existingRows: SessionLifecycleCommandRow[] = [];
const insertedRows: SessionLifecycleCommandRow[] = [];
let reclaimedRows: SessionLifecycleCommandRow[] = [];
let updates: Array<Record<string, unknown>> = [];

mock.module('../../../shared/db', () => ({
  db: {
    insert: () => ({
      values: () => ({
        onConflictDoNothing: () => ({ returning: async () => insertedRows }),
        returning: async () => insertedRows,
      }),
    }),
    select: () => ({
      from: () => ({
        where: () => ({ limit: async () => existingRows }),
      }),
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => {
        updates.push(values);
        return { where: () => ({ returning: async () => reclaimedRows }) };
      },
    }),
  },
}));

const { claimCreateSessionCommand } = await import('../enqueue-commands');

function rowFor(overrides: Partial<SessionLifecycleCommandRow> = {}): SessionLifecycleCommandRow {
  const now = new Date();
  return {
    commandId: COMMAND_ID,
    commandType: 'create_session',
    source: 'ui',
    artifactId: null,
    status: 'dead_lettered',
    projectId: PROJECT_ID,
    accountId: ACCOUNT_ID,
    sessionId: null,
    actorUserId: null,
    idempotencyKey: KEY,
    payload: { body: {} },
    result: {},
    attempts: 1,
    availableAt: now,
    lockedBy: null,
    lockedUntil: null,
    lastError: 'synthetic provider error',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function projectRow(): ProjectRow {
  const now = new Date();
  return {
    projectId: PROJECT_ID,
    accountId: ACCOUNT_ID,
    name: 'Replay Project',
    repoUrl: 'https://github.com/kortix-managed/replay-project.git',
    defaultBranch: 'main',
    manifestPath: 'kortix.yaml',
    status: 'active',
    secretDefaultStrategy: 'runtime',
    metadata: {},
    idempotencyKey: null,
    sandboxProviderGeneration: 0,
    splitPending: false,
    lastOpenedAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

function commandFor(): CreateSessionCommand {
  return {
    source: 'ui',
    project: projectRow(),
    userId: 'user-1',
    requestingPrincipalType: 'human',
    body: {},
    idempotencyKey: KEY,
  };
}

beforeEach(() => {
  existingRows = [];
  insertedRows.length = 0;
  reclaimedRows = [];
  updates = [];
});

test('a dead-lettered keyed create with no session is reclaimed and runs again', async () => {
  const dead = rowFor({ status: 'dead_lettered' });
  const reclaimed = rowFor({ status: 'running', lastError: null, lockedBy: 'session-lifecycle-inline:1:abc' });
  existingRows = [dead];
  reclaimedRows = [reclaimed];

  const claimed = await claimCreateSessionCommand(commandFor(), { initialStatus: 'running' });

  expect(claimed.existing).toBe(false);
  expect(claimed.row).toBe(reclaimed);
  expect(updates).toHaveLength(1);
  expect(updates[0]).toMatchObject({ status: 'running', lastError: null });
  expect(String(updates[0]!.lockedBy)).toStartWith('session-lifecycle-inline:');
  expect(updates[0]!.lockedUntil).toBeInstanceOf(Date);
});

test('a failed keyed create with no session is reclaimed too', async () => {
  const dead = rowFor({ status: 'failed' });
  existingRows = [dead];
  reclaimedRows = [rowFor({ status: 'running', lastError: null })];

  const claimed = await claimCreateSessionCommand(commandFor(), { initialStatus: 'running' });

  expect(claimed.existing).toBe(false);
  expect(updates).toHaveLength(1);
});

test('a dead-lettered create that made a session is replayed as-is, never reclaimed', async () => {
  existingRows = [rowFor({ status: 'dead_lettered', sessionId: SESSION_ID })];

  const claimed = await claimCreateSessionCommand(commandFor(), { initialStatus: 'running' });

  expect(claimed.existing).toBe(true);
  expect(claimed.row.sessionId).toBe(SESSION_ID);
  expect(updates).toHaveLength(0);
});

test('a dead-lettered row whose result names a session is not reclaimed', async () => {
  existingRows = [rowFor({ status: 'dead_lettered', result: { status: 'created', session_id: SESSION_ID } })];

  const claimed = await claimCreateSessionCommand(commandFor(), { initialStatus: 'running' });

  expect(claimed.existing).toBe(true);
  expect(updates).toHaveLength(0);
});

test('a succeeded row, and one another request is still running, replay as-is', async () => {
  existingRows = [rowFor({ status: 'succeeded', sessionId: SESSION_ID })];
  expect((await claimCreateSessionCommand(commandFor(), { initialStatus: 'running' })).existing).toBe(true);
  existingRows = [rowFor({ status: 'running', lockedBy: 'session-lifecycle-inline:1:other' })];
  expect((await claimCreateSessionCommand(commandFor(), { initialStatus: 'running' })).existing).toBe(true);
  expect(updates).toHaveLength(0);
});

test('a failed row colliding under another account or project is never reclaimed', async () => {
  for (const overrides of [{ accountId: 'acct-other' }, { projectId: 'proj-other' }]) {
    existingRows = [rowFor({ status: 'dead_lettered', ...overrides })];
    reclaimedRows = [rowFor({ status: 'running', lastError: null })];

    const claimed = await claimCreateSessionCommand(commandFor(), { initialStatus: 'running' });

    expect(claimed.existing).toBe(true);
    expect(claimed.row).toMatchObject(overrides);
    expect(updates).toHaveLength(0);
  }
});

test('a lost reclaim race replays the row as-is', async () => {
  existingRows = [rowFor({ status: 'dead_lettered' })];
  reclaimedRows = [];

  const claimed = await claimCreateSessionCommand(commandFor(), { initialStatus: 'running' });

  expect(claimed.existing).toBe(true);
  expect(claimed.row.status).toBe('dead_lettered');
});
