import { afterAll, afterEach, beforeEach, describe, expect, mock, setSystemTime, test } from 'bun:test';
import { accountSecretResources, connectorConnections, connectors, projectSecrets, projectSessions, projects, roleAssignments } from '@kortix/db';
import { mockConfigModule } from '../projects/reaping/test-support/mock-config';

const realConfig = await import('../config');
mock.module('../config', () => ({
  ...realConfig,
  ...mockConfigModule({ API_KEY_SECRET: 'test-pepper' }),
}));

// #9272: a secret link works only while its minter is still in the account.
let memberRows: Array<{ found: number }> = [{ found: 1 }];
const realMembershipRead = await import('../iam/membership-read');
mock.module('../iam/membership-read', () => ({
  ...realMembershipRead,
  projectAccountMembershipRows: async () => memberRows,
}));
const realUserIdentity = await import('../projects/lib/user-identity');
mock.module('../projects/lib/user-identity', () => ({
  ...realUserIdentity,
  resolveUserIdentities: async (ids: string[]) => new Map(ids.map((id) => [id, { displayName: null }])),
}));

const realSecrets = await import('../projects/secrets');
const writes: Array<Record<string, unknown>> = [];
mock.module('../projects/secrets', () => ({
  ...realSecrets,
  writeSharedProjectSecret: async (input: Record<string, unknown>) => {
    writes.push(input);
  },
}));

let sessionRows: Array<Record<string, unknown>> = [];
let projectRows: Array<Record<string, unknown>> = [];
let connectorRows: Array<Record<string, unknown>> = [];
let connectionRows: Array<Record<string, unknown>> = [];
let secretRows: Array<Record<string, unknown>> = [];
let objectGrantRows: Array<Record<string, unknown>> = [];
let namedSecretRows: Array<Record<string, unknown>> = [];
let workspaceAccount: string | null = null;
const providerKeyWrites: Array<Record<string, unknown>> = [];
mock.module('../shared/db', () => ({
  withDbTransaction: async <T>(action: () => Promise<T>) => action(),
  db: {
    select: (fields?: Record<string, unknown>) => ({
      from: (table: unknown) => ({
        // Awaited directly: the object-grant map (iam/authorize.ts) reads roleAssignments without limit; the env budget read expects nothing.
        where: (condition?: unknown) => {
          const params = whereStrings(condition);
          return Object.assign(Promise.resolve(table === roleAssignments ? objectGrantRows : []), {
          limit: () => {
            let rows =
              table === projectSessions
                ? sessionRows
                : table === projects
                  ? projectRows
                  : table === connectors
                    ? connectorRows
                    : table === connectorConnections
                      ? connectionRows
                      : table === projectSecrets
                        ? secretRows
                        : table === accountSecretResources
                          ? namedSecretRows
                          : table === roleAssignments
                            ? objectGrantRows
                            : [];
            const rowUpdatedMs = (row: Record<string, unknown>) =>
              row.updatedAt instanceof Date
                ? row.updatedAt.getTime()
                : new Date(String(row.updatedAt)).getTime();
            // A keyed lookup (the setup-link preflight asks by identifier): keep only
            // the fixtures for that identifier. Rows without an identifier are older
            // single-row fixtures, which every lookup sees.
            if (table === projectSecrets && rows.some((row) => typeof row.identifier === 'string')) {
              rows = rows.filter((row) => row.identifier === undefined || params.includes(String(row.identifier)));
            }
            // The single-use lookup selects only an id and filters updatedAt > mintedAt.
            if (fields && Object.keys(fields).length === 1 && 'id' in fields
              && (table === projectSecrets || table === accountSecretResources)) {
              rows = rows.filter((row) => rowUpdatedMs(row) > Date.now());
            }
            // The deduped lookup asks Postgres for updatedAt > mintedAt as `spent`.
            if (fields && 'spent' in fields && table === projectSecrets) {
              rows = rows.map((row) => ({
                ...row,
                spent: rowUpdatedMs(row) > Date.now(),
              }));
            }
            return Object.assign(Promise.resolve(rows), { for: async () => rows });
          },
          });
        },
      }),
    }),
  },
}));

/** The string parameters a drizzle condition carries (the identifier a keyed lookup asks for). */
function whereStrings(condition: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<object>();
  const walk = (node: unknown, depth = 0) => {
    if (!node || typeof node !== 'object' || depth > 6 || seen.has(node)) return;
    seen.add(node);
    if ((node as { constructor?: { name?: string } }).constructor?.name === 'Param') {
      const value = (node as { value?: unknown }).value;
      if (typeof value === 'string') out.push(value);
      return;
    }
    const chunks = (node as { queryChunks?: unknown[] }).queryChunks;
    if (Array.isArray(chunks)) for (const child of chunks) walk(child, depth + 1);
  };
  walk(condition);
  return out;
}

mock.module('../shared/rate-limit', () => ({
  TokenBucketRateLimiter: class {},
}));
mock.module('../middleware/rate-limit', () => ({
  enforceRateLimit: async () => null,
  createProjectSecretWriteRateLimitMiddleware: () => async (_c: any, next: any) => next(),
}));

const propagated: string[] = [];
const realSync = await import('../projects/lib/sandbox-env-sync');
mock.module('../projects/lib/sandbox-env-sync', () => ({
  ...realSync,
  propagateProjectSecretsToActiveSandboxes: async (projectId: string) => {
    propagated.push(projectId);
  },
}));

const realWorkspacesRows = await import('../workspaces/rows');
mock.module('../workspaces/rows', () => ({
  ...realWorkspacesRows,
  accountKeyOfWorkspace: async () => workspaceAccount,
}));
const realLlmCredentialMove = await import('../secrets/llm-credential-move');
mock.module('../secrets/llm-credential-move', () => ({
  ...realLlmCredentialMove,
  writeWorkspaceProviderKey: async (input: Record<string, unknown>) => {
    providerKeyWrites.push(input);
    return 'named-resource';
  },
}));

const enqueued: Array<Record<string, unknown>> = [];
const realLifecycle = await import('../projects/session-lifecycle');
mock.module('../projects/session-lifecycle', () => ({
  ...realLifecycle,
  enqueueContinueSessionCommand: async (input: Record<string, unknown>) => {
    enqueued.push(input);
  },
  drainSessionLifecycleQueue: async () => {},
}));

// The connector routes need a hosted provider: Composio is on when its key is set.
const realComposioKey = process.env.COMPOSIO_API_KEY;
function setComposio(on: boolean): void {
  if (on) process.env.COMPOSIO_API_KEY = 'not-a-real-composio-key';
  else delete process.env.COMPOSIO_API_KEY;
}
let finalizeResult: { connected: boolean; accountId?: string; signInId?: string; connectedAs?: string | null } = {
  connected: false,
};
let connectResult: Record<string, unknown> = { provider: 'composio', connectUrl: null, connected: false };
const finalizeCalls: Array<Record<string, unknown>> = [];

let credentialLandedSince = false;
const landedLookups: Array<{ connectorId: string; memberId: string | null; since: Date }> = [];
const realCredentials = await import('../connectors/credentials');
mock.module('../connectors/credentials', () => ({
  ...realCredentials,
  connectorAccountLandedSince: async (connectorId: string, memberId: string | null, since: Date) => {
    landedLookups.push({ connectorId, memberId, since });
    return credentialLandedSince;
  },
}));

// The connector half of these routes delegates to the provider-neutral deps, so
// Composio and MCP reach their hosted page through one path. Mocked here
// because this suite asserts the ROUTE's
// behaviour — what it persists and who it tells — not a provider client.
mock.module('../connectors/db-deps', () => ({
  dbConnectorRouterDeps: {
    connectorConnect: async () => connectResult,
    connectorFinalize: async (
      projectId: string,
      slug: string,
      uid: string,
      selector: unknown,
      owner: unknown,
    ) => {
      finalizeCalls.push({ projectId, slug, uid, selector, owner });
      return { provider: 'composio', ...finalizeResult };
    },
  },
}));

// The grant verdict is resolved per session from the manifest. Mocked at the
// I/O seam only: the pure policy and its wording stay real.
const realReach = await import('../projects/lib/session-secret-reach');
let reach: Awaited<ReturnType<typeof realReach.resolveSessionSecretReach>> | Error = null;
const reachLookups: string[] = [];
mock.module('../projects/lib/session-secret-reach', () => ({
  ...realReach,
  // The real advisory wrapper, re-bound to the mocked lookup: a module mock
  // cannot reach a call made inside the module itself.
  sessionWithheldSecrets: async (sessionId: string, names: string[]) => {
    reachLookups.push(sessionId);
    if (reach instanceof Error) return null;
    if (!reach) return null;
    const withheld = realReach.withheldSecrets(names, reach.grantEnv, reach.allowlist);
    return withheld.length > 0 ? { agent: reach.agent, withheld } : null;
  },
}));

const { mintSetupLink } = await import('./token');
const { setupLinksPublicApp, secretSubmittedPrompt, connectorConnectedPrompt } = await import(
  './public-app'
);

const PROJECT_ID = '11111111-2222-3333-4444-555555555555';
const SESSION_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const CONNECTOR_ID = '99999999-8888-7777-6666-555555555555';
const T0 = new Date('2026-08-07T12:00:00.000Z');

function mintToken(opts?: {
  expiresInMinutes?: number;
  sid?: string | null;
  scope?: 'runtime' | 'connector' | 'provider';
  fields?: Array<{ name: string }>;
}) {
  return mintSetupLink(
    PROJECT_ID,
    {
      kind: 'secret',
      fields: opts?.fields ?? [{ name: 'DRATA_API_KEY' }],
      scope: opts?.scope ?? 'runtime',
      uid: 'user-1',
      sid: opts?.sid === undefined ? SESSION_ID : opts.sid,
    },
    { expiresInMinutes: opts?.expiresInMinutes },
  ).token;
}

async function flushNotification() {
  await new Promise((resolve) => setTimeout(resolve, 25));
}

function mintConnectorToken(opts?: {
  sid?: string | null;
  app?: string | null;
  label?: string | null;
  owner?: 'me' | 'project';
}) {
  return mintSetupLink(PROJECT_ID, {
    kind: 'connector',
    slug: 'smartlead',
    app: opts?.app === undefined ? 'smartlead' : opts.app,
    uid: 'user-1',
    sid: opts?.sid === undefined ? SESSION_ID : opts.sid,
    label: opts?.label ?? null,
    owner: opts?.owner,
  }).token;
}

function finalize(token: string) {
  return setupLinksPublicApp.request(`/connectors/${token}/finalize`, { method: 'POST' });
}

beforeEach(async () => {
  const { loadObjectGrants } = await import('../iam/authorize');
  loadObjectGrants.clear();
  setSystemTime(T0);
  memberRows = [{ found: 1 }];
  writes.length = 0;
  propagated.length = 0;
  enqueued.length = 0;
  finalizeCalls.length = 0;
  reachLookups.length = 0;
  reach = null;
  sessionRows = [];
  projectRows = [{ name: 'Kortix Company', status: 'active' }];
  connectorRows = [
    { connectorId: CONNECTOR_ID, providerType: 'composio', authorizationStrategy: 'project' },
  ];
  connectionRows = [];
  secretRows = [];
  objectGrantRows = [];
  namedSecretRows = [];
  workspaceAccount = null;
  providerKeyWrites.length = 0;
  setComposio(false);
  credentialLandedSince = false;
  landedLookups.length = 0;
  finalizeResult = { connected: false };
});

afterEach(() => {
  setSystemTime();
});

afterAll(() => {
  if (realComposioKey === undefined) delete process.env.COMPOSIO_API_KEY;
  else process.env.COMPOSIO_API_KEY = realComposioKey;
});

describe('GET /secret/:token', () => {
  test.each(['connector', 'runtime'] as const)('discloses signed %s scope before intake', async (scope) => {
    const res = await setupLinksPublicApp.request(`/secret/${mintToken({ scope })}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ scope });
  });

  for (const status of ['archived', 'missing']) {
    test(`${status} project makes the destination unavailable`, async () => {
      projectRows = status === 'missing' ? [] : [{ name: 'Deleted project', status }];
      const res = await setupLinksPublicApp.request(`/secret/${mintToken()}`);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'This link is unavailable' });
    });
  }

  test('a live token returns the requested fields and expiry', async () => {
    const res = await setupLinksPublicApp.request(`/secret/${mintToken()}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.fields).toEqual([{ name: 'DRATA_API_KEY', label: null, description: null }]);
    expect(body.expires_at).toBe(new Date(T0.getTime() + 30 * 24 * 60 * 60_000).toISOString());
  });

  test.each(['runtime', 'connector'] as const)('%s intake remains open after day 7 and closes after day 30 plus skew', async (scope) => {
    const token = mintToken({ scope });
    setSystemTime(new Date(T0.getTime() + 8 * 24 * 60 * 60_000));
    expect((await setupLinksPublicApp.request(`/secret/${token}`)).status).toBe(200);
    setSystemTime(new Date(T0.getTime() + 30 * 24 * 60 * 60_000 + 60_001));
    expect((await setupLinksPublicApp.request(`/secret/${token}`)).status).toBe(410);
    expect((await setupLinksPublicApp.request(`/secret/${token}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ values: { DRATA_API_KEY: 'synthetic-value' } }),
    })).status).toBe(410);
    expect(writes).toEqual([]);
  });

  test('a former 7-day link stays expired for both resolve and submit', async () => {
    const token = mintToken({ expiresInMinutes: 7 * 24 * 60 });
    setSystemTime(new Date(T0.getTime() + 7 * 24 * 60 * 60_000 + 60_001));
    expect((await setupLinksPublicApp.request(`/secret/${token}`)).status).toBe(410);
    expect((await setupLinksPublicApp.request(`/secret/${token}`, { method: 'POST' })).status).toBe(410);
    expect(writes).toEqual([]);
  });

  test('an expired token returns 410 with expiry wording, not a generic 404', async () => {
    const token = mintToken({ expiresInMinutes: 1 });
    setSystemTime(new Date(T0.getTime() + 5 * 60_000));
    const res = await setupLinksPublicApp.request(`/secret/${token}`);
    expect(res.status).toBe(410);
    const body = await res.json();
    expect(body.error).toContain('expired');
  });

  test('a mangled token returns 404', async () => {
    const res = await setupLinksPublicApp.request(`/secret/${mintToken().slice(0, -8)}`);
    expect(res.status).toBe(404);
  });
});

describe('GET /connectors/:token', () => {
  test('returns the connector display name and icon so the chat card can name the app', async () => {
    connectorRows = [
      { name: 'Smartlead', config: { icon_url: 'https://cdn.example.test/smartlead.svg' } },
    ];
    const res = await setupLinksPublicApp.request(`/connectors/${mintConnectorToken()}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      kind: 'connector',
      project_name: 'Kortix Company',
      slug: 'smartlead',
      app: 'smartlead',
      name: 'Smartlead',
      icon_url: 'https://cdn.example.test/smartlead.svg',
    });
  });

  test('names the project and the account name the agent suggested, so the dialog can prefill it', async () => {
    connectorRows = [{ name: 'Gmail', config: {} }];
    const named = await (
      await setupLinksPublicApp.request(`/connectors/${mintConnectorToken({ label: "Dad's Gmail" })}`)
    ).json();
    expect(named.project_id).toBe(PROJECT_ID);
    expect(named.label).toBe("Dad's Gmail");
    // Whose account the agent meant: the dialog preselects it.
    expect(named.owner).toBe('me');
    const unnamed = await (
      await setupLinksPublicApp.request(`/connectors/${mintConnectorToken({ owner: 'project' })}`)
    ).json();
    expect(unnamed.label).toBeNull();
    expect(unnamed.owner).toBe('project');
  });

  test('a connector without a catalog icon reports icon_url null, not a guessed URL', async () => {
    connectorRows = [{ name: 'Smartlead', config: {} }];
    const body = await (
      await setupLinksPublicApp.request(`/connectors/${mintConnectorToken()}`)
    ).json();
    expect(body.name).toBe('Smartlead');
    expect(body.icon_url).toBeNull();
  });

  test('a Composio connector without a stored icon uses the toolkit logo the catalogue shows', async () => {
    const { setComposioRuntimeForTest } = await import('../connectors/composio');
    const previousKey = process.env.COMPOSIO_API_KEY;
    process.env.COMPOSIO_API_KEY = 'test-key';
    setComposioRuntimeForTest({
      sessions: { create: async () => ({}) as never, use: async () => ({}) as never },
      toolkits: {
        get: async () => [
          { slug: 'SmartLead', name: 'Smartlead', meta: { logo: 'https://logos.example.test/smartlead' } },
        ],
      },
    });
    try {
      connectorRows = [{ name: 'Smartlead', config: {} }];
      const body = await (
        await setupLinksPublicApp.request(`/connectors/${mintConnectorToken()}`)
      ).json();
      expect(body.icon_url).toBe('https://logos.example.test/smartlead');
    } finally {
      setComposioRuntimeForTest(null);
      if (previousKey === undefined) delete process.env.COMPOSIO_API_KEY;
      else process.env.COMPOSIO_API_KEY = previousKey;
    }
  });

  test('a link nobody has completed reports connected false', async () => {
    connectorRows = [{ connectorId: CONNECTOR_ID, name: 'Smartlead', config: {} }];
    const body = await (
      await setupLinksPublicApp.request(`/connectors/${mintConnectorToken()}`)
    ).json();
    expect(body.connected).toBe(false);
  });

  test('an account that landed after the link was minted reports connected, so a reloaded card stays settled', async () => {
    connectorRows = [{ connectorId: CONNECTOR_ID, name: 'Smartlead', config: {} }];
    credentialLandedSince = true;
    const token = mintConnectorToken();
    setSystemTime(new Date(T0.getTime() + 60 * 60_000));
    const body = await (await setupLinksPublicApp.request(`/connectors/${token}`)).json();
    expect(body.connected).toBe(true);
    // Asked for the link's own connector and member, from the moment it was minted.
    expect(landedLookups).toEqual([{ connectorId: CONNECTOR_ID, memberId: 'user-1', since: T0 }]);
  });

  test('a link minted before tokens carried a mint time omits connected, and asks nothing', async () => {
    connectorRows = [{ connectorId: CONNECTOR_ID, name: 'Smartlead', config: {} }];
    credentialLandedSince = true;
    const envelope = realSecrets.encryptProjectSecret(
      PROJECT_ID,
      JSON.stringify({
        exp: T0.getTime() + 60_000,
        nonce: 'legacy',
        pid: PROJECT_ID,
        uid: 'user-1',
        kind: 'connector',
        slug: 'smartlead',
        app: 'smartlead',
        sid: SESSION_ID,
        owner: 'me',
      }),
    );
    const legacy = `ksl_${Buffer.from(`${PROJECT_ID}.${envelope}`, 'utf8').toString('base64url')}`;
    const res = await setupLinksPublicApp.request(`/connectors/${legacy}`);
    expect(res.status).toBe(200);
    expect('connected' in (await res.json())).toBe(false);
    expect(landedLookups).toEqual([]);
  });

  test('a link whose connector row is gone still resolves, with null identity', async () => {
    connectorRows = [];
    const res = await setupLinksPublicApp.request(`/connectors/${mintConnectorToken()}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.name).toBeNull();
    expect(body.icon_url).toBeNull();
    expect(body.connected).toBe(false);
  });
});

describe('POST /secret/:token', () => {
  function submit(token: string, values: Record<string, string> = { DRATA_API_KEY: 'v-1' }) {
    return setupLinksPublicApp.request(`/secret/${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ values }),
    });
  }

  test('a link from a member who left the account is gone (410) and saves nothing', async () => {
    memberRows = [];
    const res = await submit(mintToken());
    expect(res.status).toBe(410);
    expect(writes).toHaveLength(0);
    expect(propagated).toHaveLength(0);
  });

  for (const status of ['archived', 'missing']) {
    test(`${status} project rejects submission without side effects`, async () => {
      projectRows = status === 'missing' ? [] : [{ name: 'Deleted project', status }];
      const res = await submit(mintToken());
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'This link is unavailable' });
      expect(writes).toHaveLength(0);
      expect(propagated).toHaveLength(0);
      expect(enqueued).toHaveLength(0);
    });
  }

  test('saves the value, propagates, and notifies the running requesting session', async () => {
    sessionRows = [{ status: 'running', accountId: 'acct-1', metadata: {} }];
    const res = await submit(mintToken());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, saved: ['DRATA_API_KEY'] });
    expect(writes).toHaveLength(1);
    expect(propagated).toEqual([PROJECT_ID]);
    await flushNotification();
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toMatchObject({
      source: 'system:secret-submitted',
      projectId: PROJECT_ID,
      sessionId: SESSION_ID,
      accountId: 'acct-1',
      actorUserId: 'user-1',
    });
    expect(String(enqueued[0].text)).toContain('DRATA_API_KEY');
  });

  test('does not notify a stopped session — submit must never boot a sandbox', async () => {
    sessionRows = [{ status: 'stopped', accountId: 'acct-1', metadata: {} }];
    const res = await submit(mintToken());
    expect(res.status).toBe(200);
    await flushNotification();
    expect(enqueued).toHaveLength(0);
  });

  test('does not notify a deleted session', async () => {
    sessionRows = [
      { status: 'running', accountId: 'acct-1', metadata: { deletedAt: '2026-08-01T00:00:00Z' } },
    ];
    await submit(mintToken());
    await flushNotification();
    expect(enqueued).toHaveLength(0);
  });

  test('skips notification when the token carries no session', async () => {
    sessionRows = [{ status: 'running', accountId: 'acct-1', metadata: {} }];
    const res = await submit(mintToken({ sid: null }));
    expect(res.status).toBe(200);
    await flushNotification();
    expect(enqueued).toHaveLength(0);
  });

  test('names a value the requesting agent is not granted, on the form and in the session', async () => {
    sessionRows = [{ status: 'running', accountId: 'acct-1', metadata: {} }];
    reach = { agent: 'analyst', grantEnv: ['OTHER_KEY'], allowlist: null };
    const res = await submit(mintToken());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      saved: ['DRATA_API_KEY'],
      agent: 'analyst',
      withheld: [{ name: 'DRATA_API_KEY', reason: 'agent_grant' }],
    });
    expect(reachLookups).toEqual([SESSION_ID]);
    await flushNotification();
    const text = String(enqueued[0]?.text);
    expect(text).toContain('not in agent "analyst"\'s secrets grant');
    expect(text).toContain('Customize → Agents → analyst → Secrets');
    expect(text).toContain('Do not report');
  });

  test('a granted value reports nothing withheld', async () => {
    sessionRows = [{ status: 'running', accountId: 'acct-1', metadata: {} }];
    reach = { agent: 'analyst', grantEnv: ['DRATA_API_KEY'], allowlist: null };
    const res = await submit(mintToken());
    expect(await res.json()).toEqual({ ok: true, saved: ['DRATA_API_KEY'] });
    await flushNotification();
    expect(String(enqueued[0]?.text)).not.toContain('secrets grant');
  });

  test('a connector-scoped value is never judged against the sandbox grant', async () => {
    reach = { agent: 'analyst', grantEnv: [], allowlist: null };
    const res = await submit(mintToken({ scope: 'connector' }));
    expect(await res.json()).toEqual({ ok: true, saved: ['DRATA_API_KEY'] });
    expect(reachLookups).toEqual([]);
  });

  test('an unreadable grant saves the value and claims nothing', async () => {
    reach = new Error('manifest unreadable');
    const res = await submit(mintToken());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, saved: ['DRATA_API_KEY'] });
    expect(writes).toHaveLength(1);
  });

  test('an expired token cannot submit and returns 410', async () => {
    const token = mintToken({ expiresInMinutes: 1 });
    setSystemTime(new Date(T0.getTime() + 5 * 60_000));
    const res = await submit(token);
    expect(res.status).toBe(410);
    expect(writes).toHaveLength(0);
  });
});

describe('POST /secret/:token shared-secret checks', () => {
  function submit(token: string, values: Record<string, string> = { DRATA_API_KEY: 'v-1' }) {
    return setupLinksPublicApp.request(`/secret/${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ values }),
    });
  }

  test('an only-me choice for an existing shared secret is refused (409) and saves nothing', async () => {
    secretRows = [{ secretId: 'shared-1', consumer: 'runtime', strategy: null, strategyLocked: false, updatedAt: T0 }];
    const res = await setupLinksPublicApp.request(`/secret/${mintToken()}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ values: { DRATA_API_KEY: 'v-1' }, only_requester: true }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'DRATA_API_KEY is shared with everyone in the project. Save it for everyone, or ask the agent for a secret under another name.',
    });
    expect(writes).toHaveLength(0);
  });

  test('a everyone-link cannot overwrite a secret kept to one person (409)', async () => {
    secretRows = [{ secretId: 'private-1', consumer: 'runtime', strategy: null, strategyLocked: false, updatedAt: T0 }];
    objectGrantRows = [{ objectId: 'private-1', principalType: 'user', principalId: 'user-1' }];
    const res = await setupLinksPublicApp.request(`/secret/${mintToken()}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ values: { DRATA_API_KEY: 'v-1' } }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'DRATA_API_KEY is a secret kept to one person. Ask the agent for a secret under another name.',
    });
    expect(writes).toHaveLength(0);
  });

  test('an only-me choice may update a secret already kept to the same person (200)', async () => {
    secretRows = [{ secretId: 'private-1', consumer: 'runtime', strategy: null, strategyLocked: false, updatedAt: T0 }];
    objectGrantRows = [{ objectId: 'private-1', principalType: 'user', principalId: 'user-1' }];
    const res = await setupLinksPublicApp.request(`/secret/${mintToken()}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ values: { DRATA_API_KEY: 'v-1' }, only_requester: true }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, saved: ['DRATA_API_KEY'] });
    expect(writes).toHaveLength(1);
  });

  test('a multi-field link refused on a later key writes none of its values', async () => {
    secretRows = [{ secretId: 'private-2', identifier: 'ZETA_API_KEY', consumer: 'runtime', strategy: null, strategyLocked: false, updatedAt: T0 }];
    objectGrantRows = [{ objectId: 'private-2', principalType: 'user', principalId: 'user-1' }];
    const token = mintToken({ fields: [{ name: 'DRATA_API_KEY' }, { name: 'ZETA_API_KEY' }] });
    const res = await setupLinksPublicApp.request(`/secret/${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ values: { DRATA_API_KEY: 'v-1', ZETA_API_KEY: 'v-2' } }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'ZETA_API_KEY is a secret kept to one person. Ask the agent for a secret under another name.',
    });
    expect(writes).toHaveLength(0);
  });

  test('an only-me choice on a secret kept to someone else reports that truthfully (409)', async () => {
    secretRows = [{ secretId: 'private-other', identifier: 'DRATA_API_KEY', consumer: 'runtime', strategy: null, strategyLocked: false, updatedAt: T0 }];
    objectGrantRows = [{ objectId: 'private-other', principalType: 'user', principalId: 'user-2' }];
    const res = await setupLinksPublicApp.request(`/secret/${mintToken()}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ values: { DRATA_API_KEY: 'v-1' }, only_requester: true }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'DRATA_API_KEY is kept to someone else in the project. Ask the agent for a secret under another name.',
    });
    expect(writes).toHaveLength(0);
  });

  test('refuses to replace a website login (409) and saves nothing', async () => {
    secretRows = [{ consumer: 'browser', strategy: null, strategyLocked: false, updatedAt: T0 }];
    const res = await submit(mintToken());
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'DRATA_API_KEY is a website login. Ask the agent for a login link instead.',
    });
    expect(writes).toHaveLength(0);
  });

  test('refuses to replace an App-only credential (409) and saves nothing', async () => {
    secretRows = [{ consumer: 'connector', strategy: 'runtime', strategyLocked: true, updatedAt: T0 }];
    const res = await submit(mintToken());
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'DRATA_API_KEY is an App-only credential and cannot be replaced through this link.',
    });
    expect(writes).toHaveLength(0);
  });

  test('a key written after minting is spent, including one millisecond after', async () => {
    secretRows = [{ consumer: 'runtime', strategy: null, strategyLocked: false, updatedAt: new Date(T0.getTime() + 1) }];
    const res = await submit(mintToken());
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'This link was already used — ask the agent for a fresh one' });
    expect(writes).toHaveLength(0);
  });

  test('a key updated at the exact mint time is not spent', async () => {
    secretRows = [{ consumer: 'runtime', strategy: null, strategyLocked: false, updatedAt: T0 }];
    const res = await submit(mintToken());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, saved: ['DRATA_API_KEY'] });
    expect(writes).toHaveLength(1);
  });

  test('an existing provider key is saved as a named provider key, not a shared secret', async () => {
    workspaceAccount = 'acct-1';
    secretRows = [{ consumer: 'llm_gateway', strategy: null, strategyLocked: false, updatedAt: T0 }];
    const res = await submit(mintToken());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, saved: ['DRATA_API_KEY'] });
    expect(writes).toHaveLength(0);
    expect(providerKeyWrites).toEqual([{
      accountId: 'acct-1',
      projectId: PROJECT_ID,
      userId: 'user-1',
      name: 'DRATA_API_KEY',
      value: 'v-1',
    }]);
  });

  test('a provider link saves as a named provider key and its named-resource write is single use', async () => {
    workspaceAccount = 'acct-1';
    const token = mintToken({ scope: 'provider' });
    const first = await submit(token);
    expect(first.status).toBe(200);
    expect(providerKeyWrites).toHaveLength(1);
    namedSecretRows = [{ secretId: 'named-1', updatedAt: new Date(T0.getTime() + 1) }];
    const second = await submit(token);
    expect(second.status).toBe(409);
    expect(second ? await second.json() : null).toEqual({ error: 'This link was already used — ask the agent for a fresh one' });
    expect(providerKeyWrites).toHaveLength(1);
  });
});

describe('POST /connectors/:token/finalize', () => {
  test('a secret token is the wrong link type → 400', async () => {
    setComposio(true);
    const res = await finalize(mintToken());
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Wrong link type');
    expect(finalizeCalls).toHaveLength(0);
  });

  test('an unknown token → 404', async () => {
    setComposio(true);
    const res = await finalize('ksl_bogus');
    expect(res.status).toBe(404);
    expect(finalizeCalls).toHaveLength(0);
  });

  test('an expired token → 410', async () => {
    setComposio(true);
    const token = mintSetupLink(
      PROJECT_ID,
      { kind: 'connector', slug: 'smartlead', app: 'smartlead', uid: 'user-1', sid: SESSION_ID },
      { expiresInMinutes: 1 },
    ).token;
    setSystemTime(new Date(T0.getTime() + 5 * 60_000));
    const res = await finalize(token);
    expect(res.status).toBe(410);
  });

  test('no hosted provider configured on this deployment → 501', async () => {
    setComposio(false);
    const res = await finalize(mintConnectorToken());
    expect(res.status).toBe(501);
  });

  test('a connector with no provider app bound → 400', async () => {
    setComposio(true);
    const res = await finalize(mintConnectorToken({ app: null }));
    expect(res.status).toBe(400);
  });

  test('a connector with no hosted sign-in / missing connector → 404', async () => {
    setComposio(true);
    connectorRows = [];
    expect((await finalize(mintConnectorToken())).status).toBe(404);
    connectorRows = [
      { connectorId: CONNECTOR_ID, providerType: 'http', authorizationStrategy: 'project' },
    ];
    expect((await finalize(mintConnectorToken())).status).toBe(404);
  });

  // This used to 409 unconditionally on a 'user'-strategy connector — exactly
  // the bug connection-access.ts retires the flag over (see its file doc): a
  // private-only connector had no connect flow anywhere. The link's `owner`
  // (default 'me') is what decides now, and mintConnectorToken's link carries
  // a uid, so it finalizes like any other.
  test('a (retired) per-user-strategy connector finalizes normally for the member the link names', async () => {
    setComposio(true);
    connectorRows = [
      { connectorId: CONNECTOR_ID, providerType: 'composio', authorizationStrategy: 'user' },
    ];
    finalizeResult = { connected: true };
    const res = await finalize(mintConnectorToken());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ connected: true });
    expect(finalizeCalls.at(-1)).toMatchObject({ projectId: PROJECT_ID, slug: 'smartlead' });
  });

  test('not connected yet → 200 {connected:false} so the client keeps polling', async () => {
    setComposio(true);
    finalizeResult = { connected: false };
    sessionRows = [{ status: 'running', accountId: 'acct-1', metadata: {} }];
    const res = await finalize(mintConnectorToken());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ connected: false });
    expect(finalizeCalls).toHaveLength(1);
    await flushNotification();
    expect(enqueued).toHaveLength(0);
  });

  test('connected → persists and notifies the running requesting session', async () => {
    setComposio(true);
    finalizeResult = { connected: true, accountId: 'apn_1', signInId: 'sign-in-1' };
    sessionRows = [{ status: 'running', accountId: 'acct-1', metadata: {} }];
    const res = await finalize(mintConnectorToken());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ connected: true, connected_as: null });
    // The provider-neutral contract: the route names the project and the
    // connector, and the dep resolves the provider behind it. `app` /
    // `connectorId` were arguments of the old provider-specific call.
    // `since`: the mint time, so only a sign-in begun after it can answer.
    expect(finalizeCalls[0]).toMatchObject({ projectId: PROJECT_ID, slug: 'smartlead', selector: { since: T0 } });
    await flushNotification();
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toMatchObject({
      source: 'system:connector-connected',
      projectId: PROJECT_ID,
      sessionId: SESSION_ID,
      accountId: 'acct-1',
      actorUserId: 'user-1',
      idempotencyKey: `connector-connected:${SESSION_ID}:smartlead:sign-in-1`,
    });
    expect(String(enqueued[0].text)).toContain('smartlead');
  });

  test('connected → names the identity the account was authorized as', async () => {
    setComposio(true);
    finalizeResult = { connected: true, accountId: 'ca_1', connectedAs: 'ops@example.test' };
    sessionRows = [{ status: 'running', accountId: 'acct-1', metadata: {} }];
    const res = await finalize(mintConnectorToken());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ connected: true, connected_as: 'ops@example.test' });
  });

  test('a STOPPED session is told too — the agent posted the link and its turn ended before the human finished (#6885)', async () => {
    // The enqueue writes a durable continue-session command; nothing here
    // boots a sandbox. Dev measured 3455 stopped sessions to 1 running at the
    // moment a connect lands, so `running` was the wrong gate.
    setComposio(true);
    finalizeResult = { connected: true };
    sessionRows = [{ status: 'stopped', accountId: 'acct-1', metadata: {} }];
    expect((await finalize(mintConnectorToken())).status).toBe(200);
    await flushNotification();
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toMatchObject({ source: 'system:connector-connected', sessionId: SESSION_ID });
  });

  test('does not notify a deleted session', async () => {
    setComposio(true);
    finalizeResult = { connected: true };
    sessionRows = [
      { status: 'running', accountId: 'acct-1', metadata: { deletedAt: '2026-08-01T00:00:00Z' } },
    ];
    await finalize(mintConnectorToken());
    await flushNotification();
    expect(enqueued).toHaveLength(0);
  });

  test('a token minted without a session connects but notifies nobody', async () => {
    setComposio(true);
    finalizeResult = { connected: true };
    sessionRows = [{ status: 'running', accountId: 'acct-1', metadata: {} }];
    const res = await finalize(mintConnectorToken({ sid: null }));
    expect(await res.json()).toEqual({ connected: true, connected_as: null });
    await flushNotification();
    expect(enqueued).toHaveLength(0);
  });
});

describe('POST /connectors/:token/finalize — one named account', () => {
  const finalizeAccount = (token: string, connectionId: unknown) =>
    setupLinksPublicApp.request(`/connectors/${token}/finalize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connection_id: connectionId }),
    });
  const account = (overrides: Record<string, unknown> = {}) => ({
    connectionId: 'conn-2',
    projectId: PROJECT_ID,
    connectorId: CONNECTOR_ID,
    ownerType: 'member',
    ownerId: 'user-1',
    label: "Dad's Gmail",
    ...overrides,
  });

  beforeEach(() => {
    setComposio(true);
    sessionRows = [{ status: 'stopped', accountId: 'acct-1', metadata: {} }];
  });

  test('finalizes exactly that account and tells the session its name', async () => {
    connectionRows = [account()];
    finalizeResult = { connected: true, signInId: 'sign-in-2', connectedAs: 'dad@example.test' };

    const res = await finalizeAccount(mintConnectorToken(), 'conn-2');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      connected: true,
      connected_as: 'dad@example.test',
      connection_id: 'conn-2',
      label: "Dad's Gmail",
    });
    expect(finalizeCalls.at(-1)).toMatchObject({
      projectId: PROJECT_ID,
      slug: 'smartlead',
      uid: 'user-1',
      selector: { connectionId: 'conn-2', since: T0 },
      owner: 'me',
    });
    await flushNotification();
    expect(enqueued).toHaveLength(1);
    expect(String(enqueued[0].text)).toContain('--account "Dad\'s Gmail"');
    expect(enqueued[0].idempotencyKey).toBe(`connector-connected:${SESSION_ID}:smartlead:sign-in-2`);
  });

  test('a shared account finalizes in the project scope', async () => {
    connectionRows = [account({ ownerType: 'project', ownerId: null, label: 'Team inbox' })];
    finalizeResult = { connected: true, connectedAs: 'team@example.test' };
    const res = await finalizeAccount(mintConnectorToken(), 'conn-2');
    expect(res.status).toBe(200);
    expect(finalizeCalls.at(-1)).toMatchObject({ selector: { connectionId: 'conn-2' }, owner: 'project' });
  });

  test('an account on another connector → 404, nothing finalized, nobody told', async () => {
    connectionRows = [account({ connectorId: 'another-connector' })];
    const res = await finalizeAccount(mintConnectorToken(), 'conn-2');
    expect(res.status).toBe(404);
    expect(finalizeCalls).toHaveLength(0);
    await flushNotification();
    expect(enqueued).toHaveLength(0);
  });

  test("another member's private account → 403: the requesting member cannot run as it", async () => {
    connectionRows = [account({ ownerId: 'user-2' })];
    const res = await finalizeAccount(mintConnectorToken(), 'conn-2');
    expect(res.status).toBe(403);
    expect(finalizeCalls).toHaveLength(0);
  });

  test('not connected yet → connected false, nobody told', async () => {
    connectionRows = [account()];
    finalizeResult = { connected: false };
    const res = await finalizeAccount(mintConnectorToken(), 'conn-2');
    expect(await res.json()).toEqual({ connected: false });
    await flushNotification();
    expect(enqueued).toHaveLength(0);
  });

  test('a connection_id that is not a string → 400', async () => {
    const res = await finalizeAccount(mintConnectorToken(), 42);
    expect(res.status).toBe(400);
    expect(finalizeCalls).toHaveLength(0);
  });
});

describe('connectorConnectedPrompt', () => {
  test('names the connector, points at the verification command, forbids re-minting', () => {
    const text = connectorConnectedPrompt('smartlead', 'smartlead');
    expect(text).toContain('smartlead');
    expect(text).toContain('kortix connectors ls');
    expect(text).toContain('Do not mint a new connect link');
  });

  test('names both the app and the slug when they differ', () => {
    const text = connectorConnectedPrompt('crm', 'hubspot');
    expect(text).toContain('hubspot');
    expect(text).toContain('crm');
  });
});

describe('secretSubmittedPrompt', () => {
  test('names every saved key and tells the agent not to re-mint', () => {
    const text = secretSubmittedPrompt(['DRATA_API_KEY', 'DRATA_WORKSPACE_ID']);
    expect(text).toContain('DRATA_API_KEY, DRATA_WORKSPACE_ID');
    // An agent session may sync its own session, so the prompt points there.
    expect(text).toContain('run `kortix secrets sync`');
    expect(text).not.toContain('cannot run');
    expect(text).toContain('Do not mint a new intake link');
  });
});

describe('POST /connectors/:token/start', () => {
  beforeEach(() => {
    setComposio(true);
    connectorRows = [{ connectorId: CONNECTOR_ID, providerType: 'composio' }];
    connectResult = { provider: 'composio', connectUrl: null, connected: false };
  });

  function start(token: string) {
    return setupLinksPublicApp.request(`/connectors/${token}/start`, { method: 'POST' });
  }

  test('a slot that already holds an active account answers connected, not an error', async () => {
    connectResult = { provider: 'composio', connectUrl: undefined, connected: true, isNoAuth: false };
    const res = await start(mintConnectorToken());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ connect_url: null, connected: true, already_connected: true });
  });

  test('a no-auth toolkit answers connected without claiming a prior account', async () => {
    connectResult = { provider: 'composio', connectUrl: undefined, connected: true, isNoAuth: true };
    const res = await start(mintConnectorToken());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ connect_url: null, connected: true, already_connected: false });
  });

  test('a provider that returns neither a url nor a connection is a 502', async () => {
    connectResult = { provider: 'composio', connectUrl: undefined, connected: false, isNoAuth: false };
    const res = await start(mintConnectorToken());
    expect(res.status).toBe(502);
  });
});
