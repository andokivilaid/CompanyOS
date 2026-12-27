// POST /v1/computer/link through the real Hono route. The session's reads,
// the person rule, the membership read, the relay and the audit writer are
// faked at their module boundary; the route, the pick, the messages, the
// error mapping and the rate limit are the real code.

import { afterEach, beforeEach, describe, expect, mock, setSystemTime, test } from 'bun:test';
import { Hono } from 'hono';
import type { LinkMachine } from './logic';

const PROJECT = '00000000-0000-4000-a000-0000000000a1';
const ACCOUNT = '00000000-0000-4000-a000-0000000000c1';
const OWNER = '00000000-0000-4000-a000-0000000000d1';
const TICKET = 'A'.repeat(43);
const NOW = Date.parse('2026-12-05T12:00:00Z');

// ── Faked boundaries ──────────────────────────────────────────────────────────
let sessionRow: { accountId: string; title: string | null; externalId: string | null } | null;
let owner: string | null;
let member: boolean;
let machines: LinkMachine[];
let rpcOutcome: Record<string, unknown>;
const rpcCalls: Record<string, unknown>[] = [];
const auditRows: Record<string, unknown>[] = [];
const ownerCalls: Record<string, unknown>[] = [];

mock.module('./store', () => ({
  loadLinkSession: async () => sessionRow,
  listOwnerComputers: async (projectId: string, ownerUserId: string) =>
    projectId === PROJECT && ownerUserId === OWNER ? machines : [],
  loadLinkMachine: async () => null,
}));
const realSurface = await import('../projects/surface');
mock.module('../projects/surface', () => ({
  ...realSurface,
  resolveSessionPersonalOwner: async (input: Record<string, unknown>) => {
    ownerCalls.push(input);
    return owner;
  },
}));
const realMembership = await import('../iam/membership-read');
mock.module('../iam/membership-read', () => ({
  ...realMembership,
  accountMemberRow: async (accountId: string, userId: string) =>
    member && accountId === ACCOUNT && userId === OWNER ? [{ accountId, userId }] : [],
}));
const realRpc = await import('../tunnel/core/rpc-core');
mock.module('../tunnel/core/rpc-core', () => ({
  ...realRpc,
  executeTunnelRpc: async (input: Record<string, unknown>) => {
    rpcCalls.push(input);
    return rpcOutcome;
  },
}));
const realAudit = await import('../shared/audit');
mock.module('../shared/audit', () => ({
  ...realAudit,
  recordAuditEvent: async (event: Record<string, unknown>) => {
    auditRows.push(event);
  },
}));

const { config } = await import('../config');
const { computerLinkApp, registerComputerLinkRoutes } = await import('./routes');
registerComputerLinkRoutes();

// Every test gets its own session: the rate limit is per session.
let sessionCounter = 0;
let sessionId = '';

function appFor(credential: 'sandbox' | 'jwt' | 'laptop_pat') {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('userId' as never, OWNER as never);
    if (credential === 'sandbox') {
      c.set('authType' as never, 'pat' as never);
      c.set('sessionId' as never, sessionId as never);
      c.set('sandboxId' as never, sessionId as never);
      c.set('tokenProjectId' as never, PROJECT as never);
    } else if (credential === 'laptop_pat') {
      c.set('authType' as never, 'pat' as never);
      c.set('tokenProjectId' as never, PROJECT as never);
    } else {
      c.set('authType' as never, 'jwt' as never);
    }
    await next();
  });
  app.route('/v1/computer', computerLinkApp);
  return app;
}

const link = (credential: 'sandbox' | 'jwt' | 'laptop_pat' = 'sandbox', body: unknown = { ticket: TICKET }) =>
  appFor(credential).request('/v1/computer/link', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

function machine(id: string, over: Partial<LinkMachine> = {}): LinkMachine {
  return {
    tunnelId: `00000000-0000-4000-b000-00000000000${id}`,
    name: `Laptop ${id}`,
    accountId: '00000000-0000-4000-a000-0000000000e1',
    capabilities: ['filesystem', 'shell'],
    machineInfo: { platform: 'darwin' },
    status: 'online',
    relayOwnerId: 'replica-1',
    relayOwnerHeartbeatAt: new Date(NOW - 5_000),
    lastHeartbeatAt: new Date(NOW - 5_000),
    ...over,
  };
}

const settingsUrl = () => `${config.FRONTEND_URL.replace(/\/+$/, '')}/workspaces/${PROJECT}/settings/computer`;

beforeEach(() => {
  setSystemTime(new Date(NOW));
  sessionCounter += 1;
  sessionId = `sess-${sessionCounter}`;
  sessionRow = { accountId: ACCOUNT, title: 'Fix the invoice export', externalId: `ext-${sessionCounter}` };
  owner = OWNER;
  member = true;
  machines = [machine('1')];
  rpcOutcome = { ok: true, result: { accepted: true } };
  rpcCalls.length = 0;
  auditRows.length = 0;
  ownerCalls.length = 0;
  (config as { KORTIX_URL: string }).KORTIX_URL = 'https://api.kortix.test/';
});

afterEach(() => setSystemTime());

describe('POST /v1/computer/link: who may ask', () => {
  test('a person signed in (JWT) is refused 403 and nothing is read', async () => {
    const res = await link('jwt');
    expect(res.status).toBe(403);
    expect(ownerCalls).toHaveLength(0);
    expect(rpcCalls).toHaveLength(0);
  });

  test('a PAT bound to no session is refused 403', async () => {
    expect((await link('laptop_pat')).status).toBe(403);
    expect(rpcCalls).toHaveLength(0);
  });

  test('a ticket that is not 32 base64url bytes is 400 and reaches no computer', async () => {
    for (const ticket of ['short', `${TICKET}A`, `${'A'.repeat(42)}=`, 42]) {
      expect((await link('sandbox', { ticket })).status).toBe(400);
    }
    expect((await link('sandbox', {})).status).toBe(400);
    expect(rpcCalls).toHaveLength(0);
  });
});

describe('POST /v1/computer/link: why a session has no computer', () => {
  test('a shared or unattended session (no person) is not_private, and the rule is the strict one', async () => {
    owner = null;
    const res = await link();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ status: 'unavailable', reason: 'not_private' });
    expect(body.message).toContain('Open a private session');
    expect(ownerCalls[0]).toMatchObject({ projectId: PROJECT, sessionId, accountId: ACCOUNT, legacyUserId: null, strict: true });
    expect(rpcCalls).toHaveLength(0);
  });

  test('a session id the project does not hold is not_private', async () => {
    sessionRow = null;
    expect(await (await link()).json()).toMatchObject({ status: 'unavailable', reason: 'not_private' });
  });

  test('a person with no computer in this workspace is no_computer, with the settings link', async () => {
    machines = [];
    const body = await (await link()).json();
    expect(body).toMatchObject({ status: 'unavailable', reason: 'no_computer' });
    expect(body.message).toBe(`You have not connected a computer to this workspace. Connect your computer in Kortix: ${settingsUrl()}`);
  });

  test('a person who left the account has no computer here, whatever they paired', async () => {
    member = false;
    expect(await (await link()).json()).toMatchObject({ reason: 'no_computer' });
    expect(rpcCalls).toHaveLength(0);
  });

  test('every computer offline is computer_offline, naming the newest one', async () => {
    machines = [
      machine('1', { status: 'offline', lastHeartbeatAt: new Date(NOW - 600_000), relayOwnerHeartbeatAt: null }),
      machine('2', { relayOwnerId: null, name: 'Studio', lastHeartbeatAt: new Date(NOW - 60_000), relayOwnerHeartbeatAt: null }),
    ];
    const body = await (await link()).json();
    expect(body).toMatchObject({ status: 'unavailable', reason: 'computer_offline' });
    expect(body.message).toBe('Studio is offline. Open Kortix on that computer, then try again.');
    expect(rpcCalls).toHaveLength(0);
  });

  test('an online computer without filesystem in its ceiling is no_file_access', async () => {
    machines = [machine('1', { capabilities: ['shell', 'desktop'] })];
    const body = await (await link()).json();
    expect(body).toMatchObject({ reason: 'no_file_access' });
    expect(body.message).toBe(`Laptop 1 allows no file access. Turn on file access for Laptop 1 in Kortix: ${settingsUrl()}`);
  });

  test('filesystem approved but not registered by the running agent is no_file_access', async () => {
    machines = [machine('1', { machineInfo: { platform: 'linux', registeredCapabilities: ['shell'] } })];
    expect(await (await link()).json()).toMatchObject({ reason: 'no_file_access' });
    expect(rpcCalls).toHaveLength(0);
  });
});

describe('POST /v1/computer/link: the computer links', () => {
  test('picks the online computer with file access and the newest heartbeat, and sends computer.link', async () => {
    machines = [
      machine('1', { name: 'Old laptop', relayOwnerHeartbeatAt: new Date(NOW - 20_000) }),
      machine('2', { name: 'Desk', relayOwnerHeartbeatAt: new Date(NOW - 2_000), machineInfo: { platform: 'win32' } }),
      machine('3', { name: 'No files', relayOwnerHeartbeatAt: new Date(NOW - 1_000), capabilities: ['shell'] }),
      machine('4', { name: 'Gone', status: 'offline', relayOwnerHeartbeatAt: new Date(NOW) }),
    ];
    sessionRow = { accountId: ACCOUNT, title: 'x'.repeat(250), externalId: 'ext-box-1' };
    const res = await link();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'linking', computer: { name: 'Desk', os: 'windows' } });
    expect(rpcCalls).toHaveLength(1);
    expect(rpcCalls[0]).toEqual({
      tunnelId: machines[1]!.tunnelId,
      tunnelOwnerAccountId: machines[1]!.accountId,
      accountId: ACCOUNT,
      projectId: PROJECT,
      sessionId,
      actorUserId: OWNER,
      method: 'computer.link',
      apiInitiated: true,
      params: {
        sessionId,
        projectId: PROJECT,
        runtimeUrl: 'https://api.kortix.test/v1/p/ext-box-1/8000',
        ticket: TICKET,
        sessionTitle: 'x'.repeat(200),
      },
    });
  });

  test('runtimeUrl drops a /v1 suffix of the public URL and falls back to the session id without a sandbox', async () => {
    (config as { KORTIX_URL: string }).KORTIX_URL = 'https://api.kortix.test/v1';
    sessionRow = { accountId: ACCOUNT, title: null, externalId: null };
    await link();
    expect(rpcCalls[0]!.params).toEqual({
      sessionId,
      projectId: PROJECT,
      runtimeUrl: `https://api.kortix.test/v1/p/${sessionId}/8000`,
      ticket: TICKET,
    });
  });

  test('one audit row per request: the session, the machine, the outcome; never the ticket', async () => {
    await link();
    machines = [];
    await link();
    expect(auditRows).toHaveLength(2);
    expect(auditRows[0]).toMatchObject({
      action: 'computer.link.request',
      outcome: 'success',
      resourceType: 'session',
      resourceId: sessionId,
      sessionId,
      projectId: PROJECT,
      accountId: ACCOUNT,
      onBehalfOfUserId: OWNER,
      metadata: { tunnel_id: machine('1').tunnelId },
    });
    expect(auditRows[1]).toMatchObject({ outcome: 'denied', metadata: { reason: 'no_computer' } });
    expect(JSON.stringify(auditRows)).not.toContain(TICKET);
  });
});

describe('POST /v1/computer/link: what the computer answers', () => {
  const cases: Array<[string, Record<string, unknown>, number, Record<string, unknown>]> = [
    ['an agent without the method (-32601)', { kind: 'error', code: -32601, message: 'Method not found' }, 200, { reason: 'agent_outdated' }],
    ['an agent whose registry lacks it (-32001 for method)', { kind: 'error', code: -32001, message: 'Capability not registered for method: computer.link' }, 200, { reason: 'agent_outdated' }],
    ['an agent whose permission table lacks it (-32000 Permission denied)', { kind: 'error', code: -32000, message: 'Permission denied: invalid or expired permission' }, 200, { reason: 'agent_outdated' }],
    ['a grant that cannot read refuses the link', { kind: 'error', code: -32000, message: 'Not allowed on this computer: Operation "read" not in allowed operations.' }, 200, { reason: 'no_file_access' }],
    ['filesystem was never approved', { kind: 'capability_not_approved', capability: 'filesystem', message: 'not approved' }, 200, { reason: 'no_file_access' }],
    ['the relay found filesystem unregistered', { kind: 'error', code: -32001, message: 'Capability is not registered by the connected Agent Tunnel: filesystem' }, 200, { reason: 'no_file_access' }],
    ['access off (-32012)', { kind: 'error', code: -32012, message: 'computer_access_off: off' }, 200, { reason: 'access_off' }],
    ['access denied (-32011)', { kind: 'error', code: -32011, message: 'computer_access_denied: no' }, 200, { reason: 'access_off' }],
    ['access pending (-32010)', { kind: 'error', code: -32010, message: 'computer_access_pending: wait' }, 200, { reason: 'access_off' }],
    ['the agent dropped (-32004)', { kind: 'error', code: -32004, message: 'not connected' }, 200, { reason: 'computer_offline' }],
    ['the agent timed out (-32002)', { kind: 'error', code: -32002, message: 'timeout' }, 200, { reason: 'computer_offline' }],
  ];
  for (const [name, outcome, status, body] of cases) {
    test(`${name} → ${status} ${JSON.stringify(body)}`, async () => {
      rpcOutcome = { ok: false, ...outcome };
      const res = await link();
      expect(res.status).toBe(status);
      expect(await res.json()).toMatchObject({ status: 'unavailable', ...body });
    });
  }

  test('the access messages name the fix for each refusal', async () => {
    const messageFor = async (code: number) => {
      sessionCounter += 1;
      sessionId = `sess-${sessionCounter}`;
      rpcOutcome = { ok: false, kind: 'error', code, message: '' };
      return ((await (await link()).json()) as { message: string }).message;
    };
    expect(await messageFor(-32012)).toBe(`Access to Laptop 1 is turned off. Turn it on in Kortix: ${settingsUrl()}`);
    expect(await messageFor(-32011)).toBe(`Laptop 1 denied this session. Allow it on that computer or in Kortix: ${settingsUrl()}`);
    expect(await messageFor(-32010)).toBe('Laptop 1 is asking you to allow this session. Approve the prompt on that computer, then try again.');
  });

  test('a tunnel rate limit is 429 with Retry-After', async () => {
    rpcOutcome = { ok: false, kind: 'rate_limited', retryAfterMs: 4_200, message: 'Rate limit exceeded' };
    const res = await link();
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('5');
  });

  test('any other failure on the computer is 502 with the computer named', async () => {
    rpcOutcome = { ok: false, kind: 'error', code: -32003, message: 'EACCES: home folder' };
    const res = await link();
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'Laptop 1 could not start the link: EACCES: home folder' });
  });
});

describe('POST /v1/computer/link: rate limit', () => {
  test('12 requests per session per minute, then 429; one more after a token returns; other sessions unaffected', async () => {
    for (let i = 0; i < 12; i += 1) expect((await link()).status).toBe(200);
    const limited = await link();
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBe(5);
    expect(rpcCalls).toHaveLength(12);

    setSystemTime(new Date(NOW + 5_000));
    expect((await link()).status).toBe(200);
    expect((await link()).status).toBe(429);

    sessionId = 'sess-other';
    expect((await link()).status).toBe(200);
  });
});
