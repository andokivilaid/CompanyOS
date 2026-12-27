import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import { ApiError } from '../../http/api/errors';
import { confirmGitSyncDeletes, getGitSync, runGitSync, setGitSyncEnabled, type GitSyncState } from './git-sync';

// GitHub sync: the SDK surface of the `/git/sync` routes. Synthetic ids only.
const WS = 'ws-1';
const URL_OF = `http://test.local/workspaces/${WS}/git/sync`;

let calls: { url: string; method: string; body: unknown }[] = [];
let next: { status: number; body: unknown } = { status: 200, body: {} };

beforeEach(() => {
  calls = [];
  next = { status: 200, body: {} };
  globalThis.fetch = mock(async (url: unknown, opts: { method?: string; body?: string } = {}) => {
    calls.push({ url: String(url), method: opts.method ?? 'GET', body: opts.body ? JSON.parse(opts.body) : undefined });
    return new Response(JSON.stringify(next.body), { status: next.status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
});

configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });

const state: GitSyncState = {
  enabled: true,
  status: 'in_sync',
  repository: 'https://github.com/example-org/synthetic',
  branch: 'main',
  commit_sha: 'a'.repeat(40),
  config_version_id: 'vc_00000000000000000000000002',
  enabled_at: '2026-12-19T00:00:00.000Z',
  last_checked_at: '2026-12-19T00:00:20.000Z',
  last_synced_at: '2026-12-19T00:00:20.000Z',
  problem: null,
  deletes: null,
  conflicts: [],
  left_out: { total: 0, files: [] },
  can_manage: true,
};

async function rejection(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (err) {
    return err as ApiError;
  }
  throw new Error('expected the call to reject');
}

const refused = (code: string) => ({ status: 409, body: { status: 'refused', http_status: 409, code, error: code } });

describe('GitHub sync', () => {
  test('getGitSync GETs /git/sync and returns the sync', async () => {
    next = { status: 200, body: state };
    expect(await getGitSync(WS)).toEqual(state);
    expect(calls).toEqual([{ url: URL_OF, method: 'GET', body: undefined }]);
    next = refused('config_volume_off');
    expect((await rejection(getGitSync(WS))).code).toBe('config_volume_off');
  });

  test('setGitSyncEnabled PUTs { enabled } and returns the sync', async () => {
    next = { status: 200, body: { ...state, status: 'starting' } };
    expect((await setGitSyncEnabled(WS, true)).status).toBe('starting');
    expect(calls).toEqual([{ url: URL_OF, method: 'PUT', body: { enabled: true } }]);
    next = refused('git_sync_no_repository');
    expect((await rejection(setGitSyncEnabled(WS, true))).code).toBe('git_sync_no_repository');
  });

  test('runGitSync POSTs /git/sync/run: 202 due, 409 git_sync_off while the sync is off', async () => {
    next = { status: 202, body: { status: 'due' } };
    expect(await runGitSync(WS)).toEqual({ status: 'due' });
    expect(calls).toEqual([{ url: `${URL_OF}/run`, method: 'POST', body: undefined }]);
    next = refused('git_sync_off');
    expect((await rejection(runGitSync(WS))).code).toBe('git_sync_off');
  });

  test('confirmGitSyncDeletes POSTs the digest, and rejects when another delete waits', async () => {
    next = { status: 200, body: state };
    expect(await confirmGitSyncDeletes(WS, 'd1')).toEqual(state);
    expect(calls).toEqual([{ url: `${URL_OF}/deletes/confirm`, method: 'POST', body: { digest: 'd1' } }]);
    next = refused('git_sync_deletes_changed');
    expect((await rejection(confirmGitSyncDeletes(WS, 'd1'))).code).toBe('git_sync_deletes_changed');
  });
});
