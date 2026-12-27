/**
 * Real-Postgres contract for a connect link (`/connect/<token>`) of an MCP
 * connector whose account already holds an older token: only a sign-in begun
 * after the link was minted settles it, and the asking agent is told once per
 * sign-in. Runs the public routes, the OAuth callback and the prompt queue.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { connectionOAuthSessions, connectorConnections, connectors, sessionLifecycleCommands } from '@kortix/db';
import { eq, like } from 'drizzle-orm';
import { type SeededProject, removeSeeded, seedProject, seedSession } from '../__tests__/helpers/integration-fixtures';
import { config } from '../config';
import { resolveConnectionCredentialValue } from '../connectors/credentials';
import { mergeRequestingSession } from '../connectors/connect-request';
import {
  completeAuthorizationCodeSession,
  createAuthorizationCodeSession,
  registerConnectionOAuth2Client,
} from '../connectors/oauth2-store';
import { app } from '../index';
import { db } from '../shared/db';
import { mintSetupLink } from './token';

const USER = crypto.randomUUID();
const CONNECTOR = crypto.randomUUID();
const CALLBACK = 'https://api.kortix.test/v1/connectors/oauth2/callback';
const realFetch = globalThis.fetch;
const realClients = config.KORTIX_OAUTH_CLIENTS;
let project: SeededProject;
let slot = '';

async function account(label: string, row: Partial<typeof connectorConnections.$inferInsert> = {}) {
  const connectionId = crypto.randomUUID();
  const identity = { accountId: project.account_id, projectId: project.project_id, connectorId: CONNECTOR, connectionId };
  await db.insert(connectorConnections).values({ ...identity, ownerType: 'member', ownerId: USER, label, ...row });
  await registerConnectionOAuth2Client({
    identity, registration: {}, callbackUrl: CALLBACK, createdBy: USER,
    clientMetadataUrl: 'https://api.kortix.test/v1/connectors/oauth2/client-metadata.json',
  });
  return connectionId;
}

beforeAll(async () => {
  // A catalogue app: its sign-in endpoints come from the catalogue, so a start stays offline.
  Object.assign(config, { KORTIX_OAUTH_CLIENTS: JSON.stringify({ x: { client_id: 'synthetic-client', client_secret: 'synthetic-secret' } }) });
  project = await seedProject('connect-link-sign-in');
  await db.insert(connectors).values({
    connectorId: CONNECTOR, accountId: project.account_id, projectId: project.project_id, slug: 'x', name: 'X', providerType: 'mcp',
    config: { url: 'https://api.x.com/mcp', transport: 'http', auth: { type: 'bearer' } },
  });
  // The provider: a token that is due for a refresh at once, and 401 for everything else.
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const host = new Headers(init?.headers).get('host') ?? url.host;
    if (host !== 'api.x.com') return realFetch(input, init);
    if (url.pathname !== '/2/oauth2/token') return new Response('{}', { status: 401 });
    return Response.json({ token_type: 'bearer', expires_in: 30, access_token: crypto.randomUUID(), refresh_token: crypto.randomUUID() });
  }) as typeof fetch;
  // The slot a link without a named account signs in to, with an older token on it.
  slot = await account('Private connection', { metadata: { default_slot: 'member' } });
  expect((await finishSignIn(await beginSignIn(slot))).ok).toBe(true);
  await age(slot);
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  Object.assign(config, { KORTIX_OAUTH_CLIENTS: realClients });
  await removeSeeded([project]);
});

/** What the sign-in page does when the person opens it. */
async function beginSignIn(connectionId: string) {
  const request = await createAuthorizationCodeSession({ connectionId, initiatedBy: USER, callbackUrl: CALLBACK, browserBinding: 'browser' });
  return new URL(request.authorizationUrl).searchParams.get('state') ?? '';
}

/** The provider sends the person back: with a code, or after a cancel. */
const finishSignIn = (state: string, outcome: { code: string } | { providerError: string } = { code: 'synthetic-code' }) =>
  completeAuthorizationCodeSession({
    stateHash: createHash('sha256').update(state).digest('hex'), browserBinding: 'browser', callbackUrl: CALLBACK, issuer: 'https://api.x.com', ...outcome,
  });

/** Every sign-in begun so far on the account happened before the next link. */
const age = (connectionId: string) =>
  db.update(connectionOAuthSessions).set({ createdAt: new Date(Date.now() - 60_000) }).where(eq(connectionOAuthSessions.connectionId, connectionId));

const mint = (sid: string | null, owner: 'me' | 'project' = 'me') =>
  mintSetupLink(project.project_id, { kind: 'connector', slug: 'x', app: 'x', uid: USER, sid, owner }).token;

async function link(token: string, step: '' | '/start' | '/finalize', body: Record<string, string> = {}) {
  const response = await app.request(
    `/v1/setup-links/connectors/${token}${step}`,
    step ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {},
  );
  expect(response.status).toBe(200);
  return (await response.json()) as { connected?: boolean; connect_url?: string | null };
}

/** What the page polls, and what a reloaded card reads. */
const settled = async (token: string) => [(await link(token, '/finalize')).connected, (await link(token, '')).connected];

/** The session's agent was told exactly `times`. The routes queue the message without waiting for it. */
async function expectTold(sessionId: string, times: number) {
  const count = async () =>
    (await db.select({ key: sessionLifecycleCommands.idempotencyKey }).from(sessionLifecycleCommands)
      .where(like(sessionLifecycleCommands.idempotencyKey, `connector-connected:${sessionId}:%`))).length;
  for (let i = 0; i < 100 && (await count()) < times; i++) await Bun.sleep(20);
  await Bun.sleep(50);
  expect(await count()).toBe(times);
}

test('an older token never settles a connect link: only the sign-in begun for it does, and the agent is told once', async () => {
  const session = await seedSession(project, USER);
  const inFlight = await beginSignIn(slot);
  await age(slot);
  const token = mint(session);

  // The page finalizes right after Connect, before the person signs in.
  expect((await link(token, '/start')).connect_url).toBeTruthy();
  expect(await settled(token)).toEqual([false, false]);

  // The person cancels at the provider.
  expect((await finishSignIn(await beginSignIn(slot), { providerError: 'access_denied' })).ok).toBe(false);
  expect(await settled(token)).toEqual([false, false]);

  // Neither a refresh of the older token nor an older sign-in that lands now is this link's.
  expect(await resolveConnectionCredentialValue({ connectorId: CONNECTOR, connectionId: slot })).toBeTruthy();
  expect((await finishSignIn(inFlight)).ok).toBe(true);
  expect(await settled(token)).toEqual([false, false]);
  await expectTold(session, 0);

  // The retry succeeds. Every later poll reads the same sign-in.
  expect((await finishSignIn(await beginSignIn(slot))).ok).toBe(true);
  expect(await settled(token)).toEqual([true, true]);
  expect(await settled(token)).toEqual([true, true]);
  await expectTold(session, 1);
  await age(slot);
});

test('a second link of the same session waits for its own sign-in, and its agent is told again', async () => {
  const session = await seedSession(project, USER);
  const first = mint(session);
  await finishSignIn(await beginSignIn(slot));
  expect(await settled(first)).toEqual([true, true]);
  await expectTold(session, 1);
  await age(slot);

  const second = mint(session);
  expect(await settled(second)).toEqual([false, false]);
  await finishSignIn(await beginSignIn(slot));
  expect(await settled(second)).toEqual([true, true]);
  await expectTold(session, 2);
  await age(slot);
});

test('one sign-in that answers a link and the session’s own Connect card is told once', async () => {
  const session = await seedSession(project, USER);
  const token = mint(session);
  await mergeRequestingSession(slot, session);
  await finishSignIn(await beginSignIn(slot));
  expect(await settled(token)).toEqual([true, true]);
  await expectTold(session, 1);
  await age(slot);
});

test('a link settles on its own sign-in while another session’s newer request stays open', async () => {
  const session = await seedSession(project, USER);
  const other = await seedSession(project, USER);
  const token = mint(session);
  const state = await beginSignIn(slot);
  await Bun.sleep(5); // Both times are kept to the millisecond.
  await mergeRequestingSession(slot, other);
  expect((await finishSignIn(state)).ok).toBe(true);
  expect((await link(token, '/finalize')).connected).toBe(true);
  await expectTold(session, 1);
  await expectTold(other, 0);

  // The other session's own sign-in answers it, and tells the link's agent nothing new.
  expect((await finishSignIn(await beginSignIn(slot))).ok).toBe(true);
  expect((await link(token, '/finalize')).connected).toBe(true);
  await expectTold(other, 1);
  await expectTold(session, 1);
  await age(slot);
});

test('a link no session waits on follows the same rule', async () => {
  const token = mint(null);
  expect(await settled(token)).toEqual([false, false]);
  await finishSignIn(await beginSignIn(slot));
  expect(await settled(token)).toEqual([true, true]);
  await age(slot);
});

test('a named account settles the link only with a sign-in of its own', async () => {
  const session = await seedSession(project, USER);
  const connectionId = await account('Second account');
  await finishSignIn(await beginSignIn(connectionId));
  await age(connectionId);

  const token = mint(session);
  expect((await link(token, '/finalize', { connection_id: connectionId })).connected).toBe(false);
  await expectTold(session, 0);
  await finishSignIn(await beginSignIn(connectionId));
  expect((await link(token, '/finalize', { connection_id: connectionId })).connected).toBe(true);
  // Closing the dialog finalizes the link without the name: the slot has no sign-in of this link.
  expect((await link(token, '/finalize')).connected).toBe(false);
  await expectTold(session, 1);
});

test('a shared account the dialog names, then closes on, is one sign-in and one message', async () => {
  const session = await seedSession(project, USER);
  const token = mint(session, 'project');
  // The connector's only shared account is also the one a link without a name signs in to.
  const connectionId = await account('Team account', { ownerType: 'project', ownerId: null });
  await finishSignIn(await beginSignIn(connectionId));
  expect((await link(token, '/finalize', { connection_id: connectionId })).connected).toBe(true);
  expect((await link(token, '/finalize')).connected).toBe(true);
  await expectTold(session, 1);
});
