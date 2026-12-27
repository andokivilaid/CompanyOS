import { beforeEach, expect, mock, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import { ApiError } from '../../http/api-client';
import { createWorkspace } from './workspaces';
import { getWorkspaceRegion, listWorkspaceRegions, setWorkspaceRegion, type WorkspaceRegion } from './workspace-region';

let calls: { url: string; method: string; body: unknown }[] = [];
let nextResponse: { status: number; body: unknown } = { status: 200, body: {} };

beforeEach(() => {
  calls = [];
  nextResponse = { status: 200, body: {} };
  globalThis.fetch = mock(async (url: unknown, opts: { method?: string; body?: string } = {}) => {
    calls.push({ url: String(url), method: opts.method ?? 'GET', body: opts.body ? JSON.parse(opts.body) : undefined });
    return new Response(JSON.stringify(nextResponse.body), {
      status: nextResponse.status,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
});

const last = () => calls[calls.length - 1]!;

const REGIONS = [
  { id: 'eu', name: 'Europe' },
  { id: 'us', name: 'United States' },
] as const;

const OPEN: WorkspaceRegion = { region: 'eu', regions: [...REGIONS], can_change: true, locked_by: null };

test('listWorkspaceRegions reads the regions this deployment offers and the default', async () => {
  nextResponse = { status: 200, body: { regions: REGIONS, default: 'eu' } };
  const offered = await listWorkspaceRegions();
  expect([last().url, last().method]).toEqual(['http://test.local/platform/regions', 'GET']);
  expect(offered).toEqual({ regions: [...REGIONS], default: 'eu' });
});

test('getWorkspaceRegion reads the region, the offered regions and the lock', async () => {
  nextResponse = { status: 200, body: { ...OPEN, can_change: false, locked_by: 'in_use' } };
  const view = await getWorkspaceRegion('W1');
  expect([last().url, last().method]).toEqual(['http://test.local/workspaces/W1/region', 'GET']);
  expect([view.region, view.can_change, view.locked_by]).toEqual(['eu', false, 'in_use']);
});

test('setWorkspaceRegion sends the region and answers the new view', async () => {
  nextResponse = { status: 200, body: { ...OPEN, region: 'us' } };
  const view = await setWorkspaceRegion('W1', 'us');
  expect([last().url, last().method, last().body]).toEqual(['http://test.local/workspaces/W1/region', 'PATCH', { region: 'us' }]);
  expect(view.region).toBe('us');
});

test('setWorkspaceRegion rejects with the API code when the workspace already holds data', async () => {
  nextResponse = { status: 409, body: { error: 'locked', code: 'workspace_region_locked' } };
  const error = await setWorkspaceRegion('W1', 'us').catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ApiError);
  expect([(error as ApiError).status, (error as ApiError).code]).toEqual([409, 'workspace_region_locked']);
});

test('createWorkspace sends region with the create', async () => {
  nextResponse = { status: 201, body: { workspace_id: 'W2', account_id: 'A2', name: 'Acme', state: 'active' } };
  await createWorkspace({ name: 'Acme', region: 'us' });
  const create = calls.find((c) => c.method === 'POST' && c.url === 'http://test.local/workspaces');
  expect((create?.body as { region?: string } | undefined)?.region).toBe('us');
});
