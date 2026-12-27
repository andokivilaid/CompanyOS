import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import { ApiError } from '../../http/api/errors';
import { getConfigExport, runConfigExport, setConfigExportPaused, type ConfigExportState } from './config-export';

// Config Volume P7.2: the SDK surface of the export settings routes. Synthetic ids only.
const WS = 'ws-1';
const V2 = 'vc_00000000000000000000000002';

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

const state: ConfigExportState = {
  status: 'ok',
  code: null,
  paused: false,
  paused_at: null,
  head_version_id: V2,
  last_version_id: V2,
  last_commit_sha: 'a'.repeat(40),
  up_to_date: true,
  next_attempt_at: null,
  updated_at: '2026-12-06T00:00:00.000Z',
  branch: 'kortix',
};

async function rejection(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (err) {
    return err as ApiError;
  }
  throw new Error('expected the call to reject');
}

describe('getConfigExport', () => {
  test('GETs /config/export and returns the export', async () => {
    next = { status: 200, body: state };
    expect(await getConfigExport(WS)).toEqual(state);
    expect(calls).toEqual([{ url: `http://test.local/workspaces/${WS}/config/export`, method: 'GET', body: undefined }]);
  });

  test('409 config_volume_off rejects with its code', async () => {
    next = { status: 409, body: { status: 'refused', http_status: 409, code: 'config_volume_off', error: 'git' } };
    expect((await rejection(getConfigExport(WS))).code).toBe('config_volume_off');
  });
});

describe('runConfigExport', () => {
  test('POSTs /config/export/run: 202 due, 200 up_to_date', async () => {
    next = { status: 202, body: { status: 'due' } };
    expect(await runConfigExport(WS)).toEqual({ status: 'due' });
    next = { status: 200, body: { status: 'up_to_date' } };
    expect(await runConfigExport(WS)).toEqual({ status: 'up_to_date' });
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ['POST', `http://test.local/workspaces/${WS}/config/export/run`],
      ['POST', `http://test.local/workspaces/${WS}/config/export/run`],
    ]);
  });

  test('409 config_export_paused rejects with its code', async () => {
    next = { status: 409, body: { status: 'refused', http_status: 409, code: 'config_export_paused', error: 'paused' } };
    expect((await rejection(runConfigExport(WS))).code).toBe('config_export_paused');
  });
});

describe('setConfigExportPaused', () => {
  test('PUTs { paused } to /config/export and returns the export', async () => {
    next = { status: 200, body: { ...state, paused: true, paused_at: '2026-12-06T01:00:00.000Z' } };
    expect((await setConfigExportPaused(WS, true)).paused).toBe(true);
    expect(calls).toEqual([{ url: `http://test.local/workspaces/${WS}/config/export`, method: 'PUT', body: { paused: true } }]);
  });
});
