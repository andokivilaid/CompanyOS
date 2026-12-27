// Cancelling a keyed create whose session does not exist yet: a queued row is
// dead-lettered so the drain never starts it; a row that already made its
// session returns that session id so the caller can stop it.
//
// Same mocking caveat as the sibling session-lifecycle test files:
// `mock.module` is process-global in bun:test, so this file runs on its own
// under `--isolate`.
import { beforeEach, expect, mock, test } from 'bun:test';

const ACCOUNT_ID = 'acct-1';
const PROJECT_ID = 'proj-1';
const KEY = 'key-1';
const COMMAND_ID = 'cmd-create-1';
const SESSION_ID = 'sess-1';
const USER_ID = 'user-1';

let rows: Array<Record<string, unknown>> = [];
let updates: Array<Record<string, unknown>> = [];
let updatedRows: Array<Record<string, unknown>> = [];

mock.module('../../../shared/db', () => ({
  afterDbCommit: () => false,
  hasDatabase: () => true,
  withDbTransaction: async (_db: unknown, fn: (tx: unknown) => unknown) => fn(undefined),
  db: {
    select: () => ({
      from: () => ({
        where: () => ({ limit: async () => rows }),
      }),
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => {
        updates.push(values);
        return { where: () => ({ returning: async () => updatedRows }) };
      },
    }),
  },
}));

const { CANCELLED_CREATE_ERROR, cancelCreateSessionCommand, createCommandCancelled } = await import('../create-session');

beforeEach(() => {
  rows = [];
  updates = [];
  updatedRows = [];
});

test('a queued keyed create is dead-lettered with the cancellation marker', async () => {
  rows = [{ commandId: COMMAND_ID, accountId: ACCOUNT_ID, projectId: PROJECT_ID, actorUserId: USER_ID, idempotencyKey: KEY, commandType: 'create_session', status: 'queued', sessionId: null, payload: {} }];
  updatedRows = [{ sessionId: null }];
  const result = await cancelCreateSessionCommand({ accountId: ACCOUNT_ID, projectId: PROJECT_ID, idempotencyKey: KEY, userId: USER_ID });
  expect(result).toEqual({ cancelled: true, sessionId: null });
  expect(updates[0]).toMatchObject({ status: 'dead_lettered', lastError: CANCELLED_CREATE_ERROR, result: { status: 'cancelled' } });
});

test('a keyed create that already has its session returns the session id instead of updating', async () => {
  rows = [{ commandId: COMMAND_ID, accountId: ACCOUNT_ID, projectId: PROJECT_ID, actorUserId: USER_ID, idempotencyKey: KEY, commandType: 'create_session', status: 'running', sessionId: SESSION_ID, payload: {} }];
  const result = await cancelCreateSessionCommand({ accountId: ACCOUNT_ID, projectId: PROJECT_ID, idempotencyKey: KEY, userId: USER_ID });
  expect(result).toEqual({ cancelled: false, sessionId: SESSION_ID });
  expect(updates).toHaveLength(0);
});

test('an unknown key cancels nothing', async () => {
  const result = await cancelCreateSessionCommand({ accountId: ACCOUNT_ID, projectId: PROJECT_ID, idempotencyKey: KEY, userId: USER_ID });
  expect(result).toEqual({ cancelled: false, sessionId: null });
  expect(updates).toHaveLength(0);
});

test('another actor cannot cancel a pending create without manager standing', async () => {
  rows = [{ commandId: COMMAND_ID, accountId: ACCOUNT_ID, projectId: PROJECT_ID, actorUserId: USER_ID, idempotencyKey: KEY, commandType: 'create_session', status: 'queued', sessionId: null, payload: {} }];
  updatedRows = [{ sessionId: null }];
  const result = await cancelCreateSessionCommand({ accountId: ACCOUNT_ID, projectId: PROJECT_ID, idempotencyKey: KEY, userId: 'user-2' });
  expect(result).toEqual({ cancelled: false, sessionId: null });
  expect(updates).toHaveLength(0);
});

test('a project manager may cancel another actor\'s pending create', async () => {
  rows = [{ commandId: COMMAND_ID, accountId: ACCOUNT_ID, projectId: PROJECT_ID, actorUserId: USER_ID, idempotencyKey: KEY, commandType: 'create_session', status: 'queued', sessionId: null, payload: {} }];
  updatedRows = [{ sessionId: null }];
  const result = await cancelCreateSessionCommand({ accountId: ACCOUNT_ID, projectId: PROJECT_ID, idempotencyKey: KEY, userId: 'manager-1', allowForeign: true });
  expect(result).toEqual({ cancelled: true, sessionId: null });
  expect(updates).toHaveLength(1);
});

test('createCommandCancelled reads the cancellation marker only for a dead-lettered row', async () => {
  rows = [{ status: 'dead_lettered', lastError: CANCELLED_CREATE_ERROR }];
  expect(await createCommandCancelled(COMMAND_ID)).toBe(true);
  rows = [{ status: 'dead_lettered', lastError: 'provider failed' }];
  expect(await createCommandCancelled(COMMAND_ID)).toBe(false);
});
