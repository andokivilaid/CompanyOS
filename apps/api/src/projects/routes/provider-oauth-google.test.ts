/**
 * POST /v1/workspaces/:id/oauth/google/start and …/complete — the Google AI
 * Ultra plan sign-in through the HTTP routes: the `google_ai_ultra` flag gate,
 * the consent URL, and what a pasted address stores. Google's token endpoint
 * is an offline double. `mock.module` is process-global in bun:test, so this
 * runs in its own file.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';

const PROJECT_ID = '00000000-0000-4000-a000-00000057a001';
const ACCOUNT_ID = '00000000-0000-4000-a000-00000057a002';
const USER_ID = '00000000-0000-4000-a000-00000057a003';
const FLAG_ON = { experimental: { google_ai_ultra: true } };

let projectMetadata: unknown = FLAG_ON;
let written: Array<{ label: string; value: string; kind: { providerId: string; name: string }; sharing?: unknown }> = [];
const REVOKED_ID = '00000000-0000-4000-a000-00000057a004';
let storedConnections: unknown[] = [];
let reconnected: Array<{ secretId: string; value: string; kind: { providerId: string; name: string } }> = [];
let tokenAnswer: () => Response = () => new Response('{}', { status: 500 });

mock.module('../../shared/db', () => ({
  afterDbCommit: () => false,
  withDbTransaction: <T,>(action: () => Promise<T>): Promise<T> => action(),
  hasDatabase: true,
  // The one row read: the connection a reconnect names.
  db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => storedConnections }) }) }) },
}));

const realAccess = await import('../lib/access');
mock.module('../lib/access', () => ({
  ...realAccess,
  loadProjectForUser: async () => ({
    userId: USER_ID,
    row: { projectId: PROJECT_ID, accountId: ACCOUNT_ID, metadata: projectMetadata },
    projectRole: 'manager',
    effectiveRole: 'manager',
  }),
  assertProjectCapability: async () => undefined,
}));

const realMembership = await import('../../iam/membership-read');
mock.module('../../iam/membership-read', () => ({ ...realMembership, accountMemberRow: async () => [{ userId: USER_ID }] }));

const realAccountResource = await import('../../secrets/account-resource');
mock.module('../../secrets/account-resource', () => ({ ...realAccountResource, memberMayReadProject: async () => true }));

const realProviderAccounts = await import('../../secrets/provider-accounts');
mock.module('../../secrets/provider-accounts', () => ({
  ...realProviderAccounts,
  writeProviderAccount: async (input: (typeof written)[number] & { secretId: string }) => {
    written.push(input);
    return input.secretId;
  },
  reconnectProviderAccount: async (input: (typeof reconnected)[number]) => {
    reconnected.push(input);
    return { secretId: input.secretId, label: 'Google AI Ultra · Ada' };
  },
}));

const { config } = await import('../../config');
const savedClient = { id: config.GOOGLE_AI_ULTRA_CLIENT_ID, secret: config.GOOGLE_AI_ULTRA_CLIENT_SECRET };
const savedFetch = globalThis.fetch;
afterAll(() => {
  config.GOOGLE_AI_ULTRA_CLIENT_ID = savedClient.id;
  config.GOOGLE_AI_ULTRA_CLIENT_SECRET = savedClient.secret;
  globalThis.fetch = savedFetch;
});

const { GOOGLE_PLAN_REDIRECT_URI, parseGooglePlanLogin } = await import('../../llm-gateway/credentials/google-plan');
const { projectsApp } = await import('../lib/app');
(await import('./provider-oauth')).registerProviderOauthRoutes();

async function post(path: string, body: unknown) {
  const response = await projectsApp.request(`/${PROJECT_ID}/oauth/google/${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** A started sign-in: its flow id and the state Google would send back. */
async function started() {
  const answer = await post('start', { resource_label: 'Google AI Ultra · Ada', sharing: { mode: 'private' } });
  expect(answer.status).toBe(200);
  const url = new URL(String(answer.body.verification_url));
  return { flowId: String(answer.body.flow_id), state: url.searchParams.get('state') ?? '', body: answer.body, url };
}

beforeEach(() => {
  projectMetadata = FLAG_ON;
  written = [];
  reconnected = [];
  storedConnections = [];
  config.GOOGLE_AI_ULTRA_CLIENT_ID = 'synthetic-client.apps.googleusercontent.com';
  config.GOOGLE_AI_ULTRA_CLIENT_SECRET = 'synthetic-client-secret';
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input) !== 'https://oauth2.googleapis.com/token') throw new Error(`unexpected request to ${String(input)}`);
    return tokenAnswer();
  }) as typeof fetch;
  tokenAnswer = () => new Response(JSON.stringify({
    access_token: 'ya29.synthetic-access', refresh_token: '1//synthetic-refresh', expires_in: 3599,
    scope: 'https://www.googleapis.com/auth/generative-language.peruserquota',
  }), { status: 200 });
});

describe('the google_ai_ultra flag', () => {
  test('off, start and complete answer 403 feature_disabled and nothing is stored', async () => {
    projectMetadata = null;
    for (const path of ['start', 'complete']) {
      const answer = await post(path, { flow_id: 'x', callback_url: `${GOOGLE_PLAN_REDIRECT_URI}?code=c&state=s` });
      expect(answer.status).toBe(403);
      expect(answer.body).toMatchObject({ code: 'feature_disabled' });
    }
    expect(written).toEqual([]);
  });

  test('on in the project but no Google OAuth client on the deployment: still off', async () => {
    config.GOOGLE_AI_ULTRA_CLIENT_SECRET = '';
    expect((await post('start', {})).status).toBe(403);
  });
});

describe('the sign-in', () => {
  test('start answers Google\'s consent page and no device code; Google has no poll step', async () => {
    const { body, url } = await started();
    expect(url.origin).toBe('https://accounts.google.com');
    expect(url.searchParams.get('redirect_uri')).toBe(GOOGLE_PLAN_REDIRECT_URI);
    expect(body.user_code).toBeNull();
    expect((await post('poll', { flow_id: body.flow_id })).status).toBe(400);
  });

  test('a canceled consent fails with its reason and stores nothing', async () => {
    const { flowId, state } = await started();
    const answer = await post('complete', { flow_id: flowId, callback_url: `${GOOGLE_PLAN_REDIRECT_URI}?error=access_denied&state=${state}` });
    expect(answer).toEqual({ status: 200, body: { status: 'failed', error: 'You canceled the Google sign-in. Nothing was connected.' } });
    expect(written).toEqual([]);
  });

  test('an ineligible account fails with its reason and stores nothing', async () => {
    tokenAnswer = () => new Response(JSON.stringify({ error: 'access_denied' }), { status: 403 });
    const { flowId, state } = await started();
    const answer = await post('complete', { flow_id: flowId, callback_url: `${GOOGLE_PLAN_REDIRECT_URI}?code=synthetic-code&state=${state}` });
    expect(answer.body.status).toBe('failed');
    expect(String(answer.body.error)).toContain('Google blocked this sign-in');
    expect(written).toEqual([]);
  });

  test('Google unreachable at the code exchange: a failed result, not a 500, and nothing stored', async () => {
    const { flowId, state } = await started();
    tokenAnswer = () => { throw new TypeError('fetch failed'); };
    const answer = await post('complete', { flow_id: flowId, callback_url: `${GOOGLE_PLAN_REDIRECT_URI}?code=synthetic-code&state=${state}` });
    expect(answer).toEqual({ status: 200, body: { status: 'failed', error: 'Google sign-in is temporarily unavailable. Try again in a moment.' } });
    expect(written).toEqual([]);
    expect(reconnected).toEqual([]);
  });

  test('an approved sign-in stores one private Google connection holding the login, and answers no token', async () => {
    const { flowId, state } = await started();
    const answer = await post('complete', { flow_id: flowId, callback_url: `${GOOGLE_PLAN_REDIRECT_URI}?code=synthetic-code&state=${state}` });
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ status: 'success', credential: { provider_id: 'google', label: 'Google AI Ultra · Ada' } });
    expect(JSON.stringify(answer.body)).not.toContain('synthetic-access');
    expect(JSON.stringify(answer.body)).not.toContain('synthetic-refresh');
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ label: 'Google AI Ultra · Ada', kind: { providerId: 'google', name: 'GOOGLE_GENERATIVE_AI_API_KEY' }, sharing: { mode: 'private' } });
    expect(parseGooglePlanLogin(written[0]?.value ?? '')).toMatchObject({ access: 'ya29.synthetic-access', refresh: '1//synthetic-refresh' });
  });

  test('a reconnect signs the revoked connection in again in place: same resource id, no new connection', async () => {
    storedConnections = [{ projectId: PROJECT_ID, providerId: 'google', name: 'GOOGLE_GENERATIVE_AI_API_KEY', createdBy: USER_ID }];
    const start = await post('start', { resource_id: REVOKED_ID });
    expect(start.status).toBe(200);
    const state = new URL(String(start.body.verification_url)).searchParams.get('state');
    const answer = await post('complete', { flow_id: start.body.flow_id, callback_url: `${GOOGLE_PLAN_REDIRECT_URI}?code=synthetic-code&state=${state}` });
    expect(answer.body).toMatchObject({ status: 'success', credential: { provider_id: 'google', secret_id: REVOKED_ID } });
    expect(written).toEqual([]);
    expect(reconnected).toHaveLength(1);
    expect(reconnected[0]).toMatchObject({ secretId: REVOKED_ID, kind: { providerId: 'google', name: 'GOOGLE_GENERATIVE_AI_API_KEY' } });
    expect(parseGooglePlanLogin(reconnected[0]?.value ?? '')).toMatchObject({ access: 'ya29.synthetic-access' });
  });

  test('a flow id of another provider or a tampered one is expired', async () => {
    for (const flowId of ['not-a-sealed-flow', '']) {
      const answer = await post('complete', { flow_id: flowId, callback_url: `${GOOGLE_PLAN_REDIRECT_URI}?code=c&state=s` });
      expect(answer.body).toEqual(flowId ? { status: 'expired' } : { error: 'flow_id is required' });
    }
    expect(written).toEqual([]);
  });
});
