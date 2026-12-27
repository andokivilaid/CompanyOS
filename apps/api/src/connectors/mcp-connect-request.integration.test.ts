/**
 * Real-Postgres contract for a session's MCP sign-in request on an account that
 * an earlier sign-in already left a token on: only THIS request's sign-in
 * settles its Connect card and both finalize routes, never the older token.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { accountMembers, connectionOAuthSessions, connectorConnections, connectors, sessionLifecycleCommands } from '@kortix/db';
import { eq, like } from 'drizzle-orm';
import { insertIntoView } from '../__tests__/helpers/compat-views';
import { type SeededProject, removeSeeded, seedProject, seedSession } from '../__tests__/helpers/integration-fixtures';
import { app } from '../index';
import { encryptProjectSecret } from '../projects/secrets';
import { createAccountToken } from '../repositories/account-tokens';
import { db } from '../shared/db';
import { ensureDefaultConnection, upsertConnectionCredential, upsertCredential } from './credentials';
import { dbConnectorRouterDeps } from './db-deps';
import { mergeRequestingSession, readRequestingSessionId } from './connect-request';
import { createStoredDelegatedCredential } from './oauth2-delegated';
import {
  completeAuthorizationCodeSession,
  createAuthorizationCodeSession,
  loadOAuth2Application,
  pollDeviceAuthorizationSession,
  registerConnectionOAuth2Client,
} from './oauth2-store';

const USER = crypto.randomUUID();
const CONNECTOR = crypto.randomUUID();
const CONNECTION = crypto.randomUUID();
const CALLBACK = 'https://api.kortix.test/v1/connectors/oauth2/callback';
/** A name that resolves (the egress guard looks it up); no request reaches it. */
const PROVIDER_HOST = 'example.com';
const realFetch = globalThis.fetch;
let project: SeededProject;
let token = '';
/** Whether the provider publishes its sign-in metadata, so a sign-in can start. */
let discoverable = false;

beforeAll(async () => {
  project = await seedProject('mcp-connect-request');
  const { account_id: accountId, project_id: projectId } = project;
  await insertIntoView(db, accountMembers, { accountId, userId: USER, accountRole: 'owner' });
  token = (await createAccountToken({ accountId, userId: USER, projectId, name: 'person', agentGrant: null })).secretKey;
  await db.insert(connectors).values({
    connectorId: CONNECTOR, accountId, projectId, slug: 'cloudflare', name: 'Cloudflare', providerType: 'mcp',
    config: { url: `https://${PROVIDER_HOST}/mcp`, transport: 'http', auth: { type: 'bearer' } },
  });
  await db.insert(connectorConnections).values({
    connectionId: CONNECTION, accountId, projectId, connectorId: CONNECTOR, ownerType: 'member', ownerId: USER, label: 'Private connection',
  });
  await registerConnectionOAuth2Client(
    {
      identity: { accountId, projectId, connectorId: CONNECTOR, connectionId: CONNECTION },
      registration: {
        registration_endpoint: `https://${PROVIDER_HOST}/register`,
        authorization_url: `https://${PROVIDER_HOST}/authorize`,
        token_url: `https://${PROVIDER_HOST}/token`,
      },
      callbackUrl: CALLBACK,
      clientMetadataUrl: 'https://api.kortix.test/v1/connectors/oauth2/client-metadata.json',
      createdBy: USER,
    },
    { fetchImpl: async () => Response.json({ client_id: 'synthetic-client', token_endpoint_auth_method: 'none' }, { status: 201 }) },
  );
  // The provider: a token for every redeemed code, 401 for the MCP server itself, sign-in metadata once `discoverable`.
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const host = new Headers(init?.headers).get('host') ?? url.host;
    if (host !== PROVIDER_HOST) return realFetch(input, init);
    const origin = `https://${PROVIDER_HOST}`;
    if (discoverable && url.pathname.startsWith('/.well-known/oauth-protected-resource'))
      return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
    if (discoverable && url.pathname.startsWith('/.well-known/'))
      return Response.json({
        issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`, code_challenge_methods_supported: ['S256'],
      });
    if (discoverable && url.pathname === '/register')
      return Response.json({ client_id: 'synthetic-client', token_endpoint_auth_method: 'none' }, { status: 201 });
    if (url.pathname !== '/token') return new Response('{}', { status: 401 });
    return Response.json({ token_type: 'bearer', expires_in: 3600, access_token: 'new-access', refresh_token: 'new-refresh' });
  }) as typeof fetch;
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await removeSeeded([project]);
});

/** What the session's Connect card reads. */
async function cardConnected(sessionId: string) {
  const rows = await dbConnectorRouterDeps.listSessionConnectRequests?.(project.project_id, sessionId, USER);
  return rows?.map((row) => row.connected);
}

/** What Connect asks before it opens a sign-in page and polls after: the account's own route, then the connector's. */
async function finalizeConnected() {
  const post = async (path: string, body: Record<string, string>) => {
    const response = await app.request(path, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return ((await response.json()) as { connected: boolean }).connected;
  };
  return [
    await post(`/v1/projects/${project.project_id}/connections/${CONNECTION}/connect/finalize`, {}),
    await post(`/v1/connectors/projects/${project.project_id}/connectors/cloudflare/connect/finalize`, { owner: 'me', connection_id: CONNECTION }),
  ];
}

/** Open the provider's page. The returned step ends that trip: consent, or the person cancels there. */
async function openSignIn() {
  const started = await createAuthorizationCodeSession({ connectionId: CONNECTION, initiatedBy: USER, callbackUrl: CALLBACK, browserBinding: 'browser' });
  const state = new URL(started.authorizationUrl).searchParams.get('state') ?? '';
  return (outcome: { code: string } | { providerError: string }) =>
    completeAuthorizationCodeSession({
      stateHash: createHash('sha256').update(state).digest('hex'),
      browserBinding: 'browser',
      callbackUrl: CALLBACK,
      ...outcome,
    });
}

/** Start a device-code sign-in. The returned step is one poll; the provider has already approved it. */
async function openDeviceSignIn() {
  const loaded = await loadOAuth2Application(CONNECTION);
  if (!loaded) throw new Error('no application');
  const [device] = await db.insert(connectionOAuthSessions).values({
    applicationId: loaded.applicationId, accountId: project.account_id, projectId: project.project_id, connectionId: CONNECTION,
    initiatedBy: USER, flow: 'device_authorization', deviceCodeEnc: encryptProjectSecret(project.project_id, 'synthetic-device-code'),
    expiresAt: new Date(Date.now() + 600_000),
  }).returning({ sessionId: connectionOAuthSessions.sessionId });
  if (!device) throw new Error('no device session');
  return () => pollDeviceAuthorizationSession({ connectionId: CONNECTION, sessionId: device.sessionId, initiatedBy: USER });
}

async function openRequest() {
  const [row] = await db.select({ metadata: connectorConnections.metadata }).from(connectorConnections).where(eq(connectorConnections.connectionId, CONNECTION));
  return readRequestingSessionId(row?.metadata);
}

/** The "connected" messages queued for the session's agent. */
const told = (sessionId: string) =>
  db.select({ key: sessionLifecycleCommands.idempotencyKey }).from(sessionLifecycleCommands)
    .where(like(sessionLifecycleCommands.idempotencyKey, `connector-connected:${sessionId}:%`));

test('an older token never settles a new sign-in request: not before, not after a cancel, only its own success', async () => {
  const earlier = await seedSession(project, USER);
  const current = await seedSession(project, USER);
  const loaded = await loadOAuth2Application(CONNECTION);
  if (!loaded) throw new Error('no application');

  // An earlier session asked, and its sign-in landed.
  await mergeRequestingSession(CONNECTION, earlier);
  await upsertConnectionCredential({
    projectId: project.project_id, connectorId: CONNECTOR, connectionId: CONNECTION, kind: 'oauth2_delegated', startedAt: new Date(),
    value: createStoredDelegatedCredential(loaded.application, { access_token: 'old-access', token_type: 'bearer', expires_at: Date.now() + 3_600_000, scopes: [] }),
  });
  expect(await cardConnected(earlier)).toEqual([true]);
  expect(await finalizeConnected()).toEqual([true, true]);

  // A new session asks for the same account: its card offers Connect.
  await mergeRequestingSession(CONNECTION, current);
  expect(await cardConnected(current)).toEqual([false]);
  expect(await finalizeConnected()).toEqual([false, false]);
  expect(await cardConnected(earlier)).toEqual([true]);

  // The person cancels at the provider: still nothing to settle on.
  expect((await (await openSignIn())({ providerError: 'access_denied' })).ok).toBe(false);
  expect(await cardConnected(current)).toEqual([false]);
  expect(await finalizeConnected()).toEqual([false, false]);
  expect(await told(current)).toHaveLength(0);

  // The retry succeeds: all read connected, the request is spent, and the agent is told once.
  expect((await (await openSignIn())({ code: 'fresh-code' })).ok).toBe(true);
  expect(await cardConnected(current)).toEqual([true]);
  expect(await finalizeConnected()).toEqual([true, true]);
  expect(await openRequest()).toBeNull();
  expect(await told(current)).toHaveLength(1);
});

test('only a sign-in that starts opens a request: one that cannot leaves a working account as it was', async () => {
  const session = await seedSession(project, USER);
  const start = () =>
    dbConnectorRouterDeps.connectorConnect?.(project.project_id, 'cloudflare', USER, undefined, session, 'me').catch(() => null);
  expect(await start()).toBeNull();
  expect(await openRequest()).toBeNull();
  expect(await finalizeConnected()).toEqual([true, true]);

  discoverable = true;
  expect(await start()).toMatchObject({ provider: 'mcp', connectionId: CONNECTION });
  expect(await openRequest()).toBe(session);
  expect(await finalizeConnected()).toEqual([false, false]);
});

test('a token the person pastes settles the request, on their own account and on the shared one', async () => {
  const session = await seedSession(project, USER);
  const target = { projectId: project.project_id, connectorId: CONNECTOR };
  await mergeRequestingSession(CONNECTION, session);
  expect(await cardConnected(session)).toEqual([false]);
  await upsertConnectionCredential({ ...target, connectionId: CONNECTION, value: 'pasted', connectNow: true });
  expect(await cardConnected(session)).toEqual([true]);

  const other = await seedSession(project, USER);
  await mergeRequestingSession(await ensureDefaultConnection(target), other);
  expect(await cardConnected(other)).toEqual([false]);
  await upsertCredential({ ...target, userId: null, value: 'pasted' });
  expect(await cardConnected(other)).toEqual([true]);
});

test('a device-code sign-in settles the request too, and tells the agent once per sign-in', async () => {
  const session = await seedSession(project, USER);
  await mergeRequestingSession(CONNECTION, session);
  expect(await cardConnected(session)).toEqual([false]);
  const poll = await openDeviceSignIn();
  expect((await poll()).status).toBe('active');
  expect((await poll()).status).toBe('active');
  expect(await cardConnected(session)).toEqual([true]);
  expect(await told(session)).toHaveLength(1);

  await mergeRequestingSession(CONNECTION, session);
  expect((await (await openDeviceSignIn())()).status).toBe('active');
  expect(await told(session)).toHaveLength(2);
});

test('a sign-in that was already open when the session asked never settles its request', async () => {
  const older = await seedSession(project, USER);
  const newer = await seedSession(project, USER);
  await mergeRequestingSession(CONNECTION, older);
  const finishOlder = await openSignIn();
  const pollOlder = await openDeviceSignIn();
  await Bun.sleep(5); // Both times are kept to the millisecond.
  await mergeRequestingSession(CONNECTION, newer);

  // Both older sign-ins land: their token is stored, and the newer request stays open.
  expect((await finishOlder({ code: 'older-code' })).ok).toBe(true);
  expect(await openRequest()).toBe(newer);
  expect((await pollOlder()).status).toBe('active');
  expect(await openRequest()).toBe(newer);
  expect(await cardConnected(newer)).toEqual([false]);
  expect(await finalizeConnected()).toEqual([false, false]);
  expect(await told(newer)).toHaveLength(0);

  // Its own sign-in settles it.
  expect((await (await openSignIn())({ code: 'newer-code' })).ok).toBe(true);
  expect(await cardConnected(newer)).toEqual([true]);
  expect(await finalizeConnected()).toEqual([true, true]);
  expect(await told(newer)).toHaveLength(1);
});

test('an agent that asks again while its person signs in keeps the same request', async () => {
  const session = await seedSession(project, USER);
  await mergeRequestingSession(CONNECTION, session);
  const finish = await openSignIn();
  await mergeRequestingSession(CONNECTION, session);
  expect((await finish({ code: 'fresh-code' })).ok).toBe(true);
  expect(await cardConnected(session)).toEqual([true]);
  expect(await told(session)).toHaveLength(1);
});
