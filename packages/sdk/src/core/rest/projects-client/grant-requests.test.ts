import { beforeEach, expect, mock, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import { ApiError } from '../../http/api-client';
import { decideGrantRequest, listGrantRequests, requestAccess, requestAccessOf } from './grant-requests';

let calls: { url: string; method: string; body: unknown }[] = [];
let nextResponse: { status: number; body: unknown } = { status: 200, body: {} };

beforeEach(() => {
  calls = [];
  nextResponse = { status: 200, body: {} };
  globalThis.fetch = mock(async (url: unknown, opts: { method?: string; body?: string } = {}) => {
    calls.push({ url: String(url), method: opts.method ?? 'GET', body: opts.body ? JSON.parse(opts.body) : undefined });
    return new Response(JSON.stringify(nextResponse.body), { status: nextResponse.status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
});

configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
const last = () => calls[calls.length - 1]!;

const OPEN = {
  request_id: 'r1', ask_id: 'grant:r1', requester_type: 'agent', agent_name: 'outreach', requester_user_id: 'u1', session_id: 's1',
  resource_type: 'app', resource_id: 'sales', level: 'use', reason: 'write leads', title: 'Agent outreach asks for app sales',
  status: 'open', asked_at: '2026-12-13T00:00:00Z', expires_at: '2026-12-14T00:00:00Z',
};

test('requestAccess POSTs one resource and level, and returns the open request', async () => {
  nextResponse = { status: 202, body: OPEN };
  const open = await requestAccess('P1', { resourceType: 'app', resourceId: 'sales', reason: 'write leads' });
  expect(last().url).toBe('http://test.local/workspaces/P1/grant-requests');
  expect(last().method).toBe('POST');
  expect(last().body).toEqual({ resource_type: 'app', resource_id: 'sales', level: 'use', reason: 'write leads' });
  expect(open).toEqual(OPEN as never);

  await requestAccess('P1', { resourceType: 'folder', resourceId: 'd1:/Sales', level: 'write' });
  expect(last().body).toEqual({ resource_type: 'folder', resource_id: 'd1:/Sales', level: 'write' });
});

test('listGrantRequests GETs the open requests', async () => {
  nextResponse = { status: 200, body: { requests: [OPEN] } };
  expect((await listGrantRequests('P1')).requests).toEqual([OPEN] as never);
  expect(last().url).toBe('http://test.local/workspaces/P1/grant-requests');
});

test('decideGrantRequest POSTs the decision; a refusal of the granting route throws with its status', async () => {
  nextResponse = { status: 200, body: { ok: true, request_id: 'r1', decision: 'allow', outcome: 'granted', delivery: 'queued' } };
  expect(await decideGrantRequest('P1', 'r1', 'allow')).toMatchObject({ outcome: 'granted' });
  expect(last().url).toBe('http://test.local/workspaces/P1/grant-requests/r1/decide');
  expect(last().body).toEqual({ decision: 'allow' });

  nextResponse = { status: 403, body: { error: 'no', code: 'grant_exceeds_own_access' } };
  const refused = await decideGrantRequest('P1', 'r1', 'allow').catch((e) => e);
  expect(refused).toBeInstanceOf(ApiError);
  expect((refused as ApiError).status).toBe(403);
});

test('requestAccessOf reads the ask a refusal carries, and null for one no grant fixes', async () => {
  nextResponse = {
    status: 403,
    body: { error: true, code: 'agent_scope_insufficient', request_access: { resource_type: 'skill', resource_id: 'pdf', level: 'use' }, ask: 'kortix access ask skill pdf' },
  };
  const refused = await listGrantRequests('P1').catch((e: unknown) => e);
  expect(requestAccessOf(refused)).toEqual({ resourceType: 'skill', resourceId: 'pdf', level: 'use' });

  // A session a member may not read is a 404 that carries the same ask.
  nextResponse = { status: 404, body: { error: 'Not found', request_access: { resource_type: 'session', resource_id: 's1', level: 'read' } } };
  expect(requestAccessOf(await listGrantRequests('P1').catch((e: unknown) => e))).toEqual({ resourceType: 'session', resourceId: 's1', level: 'read' });

  nextResponse = { status: 403, body: { error: true, code: 'agent_human_only_action' } };
  expect(requestAccessOf(await listGrantRequests('P1').catch((e: unknown) => e))).toBeNull();
  expect(requestAccessOf(new Error('plain'))).toBeNull();
  expect(requestAccessOf(undefined)).toBeNull();
});

test('requestAccess asks for every resource type, a role included', async () => {
  nextResponse = { status: 202, body: OPEN };
  for (const resourceType of ['skill', 'command', 'extension', 'tool', 'role'] as const) {
    await requestAccess('P1', { resourceType, resourceId: resourceType === 'role' ? 'manager' : 'x' });
    expect(last().body).toEqual({ resource_type: resourceType, resource_id: resourceType === 'role' ? 'manager' : 'x', level: 'use' });
  }
});
