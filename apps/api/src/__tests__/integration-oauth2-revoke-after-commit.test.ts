/**
 * Disconnecting an OAuth2 connection revokes its tokens upstream only after
 * the local delete has committed.
 *
 * The revocation endpoint is part of the connection's application, which a
 * connector manager configures. A revocation that waits inside the database
 * transaction holds one pooled connection for as long as that endpoint takes
 * to answer. The local delete must not depend on the endpoint either: a failed
 * revocation leaves the connection disconnected and logs no token.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { resolve } from 'node:path';
import postgres from 'postgres';
import { eq, inArray } from 'drizzle-orm';
import type { OAuth2ApplicationInput } from '@kortix/api-contract';
import { connectionCredentials, connectorConnections, connectors, projects } from '@kortix/db';
import { config } from '../config';
import { ensureDefaultConnection, upsertConnectionCredential } from '../connectors/credentials';
import { createStoredDelegatedCredential } from '../connectors/oauth2-delegated';
import { revokeConnectionOAuth2, saveOAuth2Application } from '../connectors/oauth2-store';
import { logger } from '../lib/logger';
import { db, withDbTransaction } from '../shared/db';
import { seedAccount } from './helpers/integration-fixtures';

const SUFFIX = crypto.randomUUID().slice(0, 8).toLowerCase();
const USER = crypto.randomUUID();
const REVOKE_URL = 'https://idp.example.test/oauth/revoke';

const APPLICATION = {
  issuer: 'https://idp.example.test',
  authorization_url: 'https://idp.example.test/oauth/authorize',
  token_url: 'https://idp.example.test/oauth/token',
  revocation_url: REVOKE_URL,
  client_id: `revoke-after-commit-${SUFFIX}`,
  client_secret: 'synthetic-secret',
  token_endpoint_auth_method: 'client_secret_post',
} as OAuth2ApplicationInput;

let accountId: string;
let projectId: string;
const connectorIds: string[] = [];
/** A second connection: it sees only what the disconnect has committed. */
let observer: ReturnType<typeof postgres>;

async function oauthConnection(slug: string): Promise<{ connectionId: string; accessToken: string }> {
  const [connector] = await db
    .insert(connectors)
    .values({
      accountId,
      projectId,
      slug: `${slug}-${SUFFIX}`,
      name: `Revoke after commit ${slug}`,
      providerType: 'http',
      config: { baseUrl: 'https://connector.example.test', auth: { type: 'oauth2' } },
    })
    .returning({ connectorId: connectors.connectorId });
  const connectorId = connector!.connectorId;
  connectorIds.push(connectorId);
  const connectionId = await ensureDefaultConnection({ projectId, connectorId, createdBy: USER });
  await saveOAuth2Application({ accountId, projectId, connectorId, connectionId }, APPLICATION, USER);
  const accessToken = `synthetic-access-${slug}-${SUFFIX}`;
  await upsertConnectionCredential({
    projectId,
    connectorId,
    connectionId,
    value: createStoredDelegatedCredential(APPLICATION, {
      access_token: accessToken,
      refresh_token: `synthetic-refresh-${slug}-${SUFFIX}`,
      token_type: 'Bearer',
      expires_at: Date.now() + 3_600_000,
      scopes: [],
    }),
    kind: 'oauth2_delegated',
    createdBy: USER,
  });
  return { connectionId, accessToken };
}

/** The connection as another database session sees it: committed state only. */
async function committedState(connectionId: string) {
  const [row] = await observer<{ status: string; credentials: number }[]>`
    select c.status::text as status,
           (select count(*)::int from kortix.connection_credentials cc where cc.connection_id = c.connection_id) as credentials
      from kortix.connector_connections c
     where c.connection_id = ${connectionId}::uuid`;
  return row;
}

const tokenTypeHint = (init?: RequestInit) => new URLSearchParams(String(init?.body ?? '')).get('token_type_hint');
const ok = () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
const REVOCATION_FAILED = '[oauth2] upstream token revocation failed after disconnect';

beforeAll(async () => {
  observer = postgres(config.DATABASE_URL!, { max: 1, prepare: false, onnotice: () => {} });
  accountId = await seedAccount('oauth2-revoke-after-commit');
  projectId = crypto.randomUUID();
  await db.insert(projects).values({
    projectId,
    accountId,
    name: `Revoke after commit ${SUFFIX}`,
    repoUrl: resolve(import.meta.dir, '../../../..'),
    defaultBranch: '',
    manifestPath: '',
  });
});

afterEach(() => {
  (logger.warn as unknown as { mockRestore?: () => void }).mockRestore?.();
});

afterAll(async () => {
  await observer.end();
  await db.delete(connectionCredentials).where(inArray(connectionCredentials.connectorId, connectorIds));
  await db.delete(connectorConnections).where(inArray(connectorConnections.connectorId, connectorIds));
  await db.delete(connectors).where(eq(connectors.projectId, projectId));
  await db.delete(projects).where(eq(projects.projectId, projectId));
});

describe('OAuth2 disconnect revokes upstream after the commit', () => {
  test('a revocation that hangs starts only after the delete committed, so no pooled connection waits on it', async () => {
    const { connectionId } = await oauthConnection('hanging');
    const seen: Array<{ hint: string | null; state: unknown }> = [];
    let called!: () => void;
    const firstCall = new Promise<void>((resolveCall) => (called = resolveCall));
    let answer!: () => void;
    const upstream = new Promise<void>((resolveUpstream) => (answer = resolveUpstream));
    const fetchImpl = async (_url: string | URL | Request, init?: RequestInit) => {
      seen.push({ hint: tokenTypeHint(init), state: await committedState(connectionId) });
      called();
      await upstream;
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    };

    const disconnect = revokeConnectionOAuth2(connectionId, { fetchImpl: fetchImpl as typeof fetch });
    try {
      await firstCall;
      // The endpoint has not answered yet: the delete is already visible to another session.
      expect(seen).toEqual([{ hint: 'refresh_token', state: { status: 'revoked', credentials: 0 } }]);
    } finally {
      answer();
      await disconnect;
    }
    expect(seen.map((call) => call.hint)).toEqual(['refresh_token', 'access_token']);
  });

  test('a failed revocation keeps the connection disconnected and logs no token', async () => {
    const { connectionId, accessToken } = await oauthConnection('failing');
    const warn = spyOn(logger, 'warn');
    const fetchImpl = async () => new Response('{"error":"server_error"}', { status: 503, headers: { 'content-type': 'application/json' } });

    await revokeConnectionOAuth2(connectionId, { fetchImpl: fetchImpl as unknown as typeof fetch });

    expect(await committedState(connectionId)).toEqual({ status: 'revoked', credentials: 0 });
    const failures = warn.mock.calls.filter(([message]) => message === REVOCATION_FAILED);
    const logged = JSON.stringify(failures);
    expect(failures.length).toBe(2);
    expect(logged).toContain(connectionId);
    expect(logged).not.toContain(accessToken);
    expect(logged).not.toContain('synthetic-refresh');
    expect(JSON.stringify(warn.mock.calls)).not.toContain(accessToken);
  });

  test('inside an outer transaction, revocation waits for that commit, refresh token first', async () => {
    const { connectionId } = await oauthConnection('outer-commit');
    const seen: Array<{ hint: string | null; state: unknown }> = [];
    let bothCalled!: () => void;
    const bothCalls = new Promise<void>((resolveCalls) => (bothCalled = resolveCalls));
    const fetchImpl = async (_url: string | URL | Request, init?: RequestInit) => {
      seen.push({ hint: tokenTypeHint(init), state: await committedState(connectionId) });
      if (seen.length === 2) bothCalled();
      return ok();
    };

    await withDbTransaction(async () => {
      await revokeConnectionOAuth2(connectionId, { fetchImpl: fetchImpl as typeof fetch });
      // The outer transaction is still open: nothing has gone upstream yet.
      expect(seen).toEqual([]);
    });
    await bothCalls;

    const committed = { status: 'revoked', credentials: 0 };
    expect(seen).toEqual([
      { hint: 'refresh_token', state: committed },
      { hint: 'access_token', state: committed },
    ]);
  });

  test('inside an outer transaction that rolls back, no revocation goes upstream and the connection stays active', async () => {
    const { connectionId } = await oauthConnection('outer-rollback');
    const hints: Array<string | null> = [];
    const fetchImpl = async (_url: string | URL | Request, init?: RequestInit) => {
      hints.push(tokenTypeHint(init));
      return ok();
    };

    await expect(
      withDbTransaction(async () => {
        await revokeConnectionOAuth2(connectionId, { fetchImpl: fetchImpl as typeof fetch });
        throw new Error('outer transaction rolls back');
      }),
    ).rejects.toThrow('outer transaction rolls back');

    expect(hints).toEqual([]);
    expect(await committedState(connectionId)).toEqual({ status: 'active', credentials: 1 });
  });
});
