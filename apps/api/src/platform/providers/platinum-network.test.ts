// The agent environment's network on Platinum: what Kortix sends at create and on a
// change, and how it reads Platinum's blocked-connection log (Platinum #3878).
// The harness is platinum-region.test.ts's.
import { beforeEach, describe, expect, mock, test } from 'bun:test';
mock.module('../sandbox-ownership', () => ({ sandboxOwnershipMarker: async () => 'v2-owner-a' }));

function setTestEnv(name: string, value: string): void {
  if (!process.env[name] || process.env[name]?.startsWith('encrypted:')) process.env[name] = value;
}
setTestEnv('DATABASE_URL', 'postgres://postgres:postgres@127.0.0.1:54322/postgres');
setTestEnv('SUPABASE_URL', 'http://127.0.0.1:54321');
setTestEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role');
setTestEnv('API_KEY_SECRET', 'test-api-key-secret');
setTestEnv('TUNNEL_SIGNING_SECRET', 'test-tunnel-signing-secret');
setTestEnv('ALLOWED_SANDBOX_PROVIDERS', 'platinum');
setTestEnv('KORTIX_URL', 'https://api.example.com');
setTestEnv('FRONTEND_URL', 'http://localhost:3000');
setTestEnv('INTERNAL_KORTIX_ENV', 'dev');
setTestEnv('RECALL_BASE_URL', 'https://us-west-2.recall.ai/api/v1');
setTestEnv('PLATINUM_API_URL', 'https://api.platinum.dev');
setTestEnv('PLATINUM_API_KEY', 'pt_test_key');
setTestEnv('PLATINUM_TEMPLATE', 'tpl_default');

type Call = { path: string; method: string; body: Record<string, unknown> | undefined };
let calls: Call[] = [];
let networkAnswer: () => { status: number; body: Record<string, unknown> } = () => ({ status: 200, body: { pending: false } });
let blockedAnswer: () => Record<string, unknown> = () => ({ entries: [] });

const realPlatinum = await import('../../shared/platinum');
mock.module('../../shared/platinum', () => ({
  ...realPlatinum,
  isPlatinumConfigured: () => true,
  platinumJsonResponse: async (path: string, init: RequestInit = {}) => {
    calls.push({ path, method: String(init.method ?? 'GET'), body: init.body ? JSON.parse(String(init.body)) : undefined });
    return networkAnswer();
  },
  platinumJson: async (path: string, init: RequestInit = {}) => {
    calls.push({ path, method: String(init.method ?? 'GET'), body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (path.endsWith('/network/blocked')) return blockedAnswer();
    if (path.startsWith('/v1/sandboxes?')) return { id: 'sbx_new', state: 'running' };
    if (path.includes('/expose')) return { url: 'https://sbx.test/agent', port: 8000, public: true };
    return {};
  },
}));
mock.module('../service-key', () => ({ serviceKeyForExternalId: () => 'svc_key' }));
mock.module('../sandbox-frontend-url', () => ({ sandboxFrontendBaseUrl: () => 'https://app.example.com' }));

const { PlatinumProvider } = await import('./platinum');
const { PlatinumHttpError, PlatinumSandboxNotRunningError } = realPlatinum;

beforeEach(() => {
  calls = [];
  networkAnswer = () => ({ status: 200, body: { pending: false } });
  blockedAnswer = () => ({ entries: [] });
});

const baseOpts = { accountId: 'acc_1', userId: 'usr_1', name: 'session-1', envVars: { KORTIX_TOKEN: 'tok' }, sandboxId: '11111111-2222-4333-8444-555555555555' };

describe('create', () => {
  test('a restricted environment sends allow_out and deny_out, beside a residential IP', async () => {
    await new PlatinumProvider().create({
      ...baseOpts,
      network: { allowOut: ['pypi.org', 'api.example.com'], denyOut: ['0.0.0.0/0'] },
      residentialProxy: { bypass: ['api.example.com'], country: 'de' },
    });
    const create = calls.find((c) => c.path.startsWith('/v1/sandboxes?') && c.method === 'POST');
    expect(create?.body?.network).toEqual({
      residential_proxy: { bypass: ['api.example.com'], country: 'de' },
      allow_out: ['pypi.org', 'api.example.com'],
      deny_out: ['0.0.0.0/0'],
    });
  });

  test('open internet sends no network field', async () => {
    await new PlatinumProvider().create(baseOpts);
    const create = calls.find((c) => c.path.startsWith('/v1/sandboxes?') && c.method === 'POST');
    expect(create?.body).not.toHaveProperty('network');
  });
});

describe('updateNetwork', () => {
  test('a running box applies it; open internet is `{}`', async () => {
    expect(await new PlatinumProvider().updateNetwork('sbx_1', {})).toBe('applied');
    expect(calls).toEqual([{ path: '/v1/sandboxes/sbx_1/network', method: 'POST', body: {} }]);
  });

  test('a stopped box stores it for the next start', async () => {
    networkAnswer = () => ({ status: 200, body: { pending: true, applied_at: null } });
    expect(await new PlatinumProvider().updateNetwork('sbx_1', { network: { allowOut: [], denyOut: ['10.0.0.0/8'] } })).toBe('stored');
    expect(calls[0]?.body).toEqual({ deny_out: ['10.0.0.0/8'] });
  });

  test('a Platinum that cannot hold it for a stopped box reports not-running', async () => {
    networkAnswer = () => {
      throw new PlatinumSandboxNotRunningError();
    };
    expect(await new PlatinumProvider().updateNetwork('sbx_1', {})).toBe('not-running');
  });
});

describe('getBlockedConnections', () => {
  test('names are hosts, IPs are addresses, newest first', async () => {
    blockedAnswer = () => ({
      live: true,
      entries: [
        { destination: 'example.com', port: 443, protocol: 'tcp', via: 'proxy', count: 3, first_seen: '2026-11-30T03:00:00Z', last_seen: '2026-11-30T03:01:00Z' },
        { destination: '1.1.1.1', port: 443, protocol: 'tcp', via: 'firewall', count: 1, first_seen: '2026-11-30T03:02:00Z', last_seen: '2026-11-30T03:02:00Z' },
      ],
    });
    expect(await new PlatinumProvider().getBlockedConnections('sbx_1')).toEqual([
      { host: null, address: '1.1.1.1', port: 443, protocol: 'tcp', count: 1, firstSeen: '2026-11-30T03:02:00Z', lastSeen: '2026-11-30T03:02:00Z' },
      { host: 'example.com', address: null, port: 443, protocol: 'tcp', count: 3, firstSeen: '2026-11-30T03:00:00Z', lastSeen: '2026-11-30T03:01:00Z' },
    ]);
  });

  test('a Platinum without the log (404) or a host that does not record it is null', async () => {
    blockedAnswer = () => {
      throw new PlatinumHttpError('not found', 404, '{}');
    };
    expect(await new PlatinumProvider().getBlockedConnections('sbx_1')).toBeNull();
    blockedAnswer = () => ({ live: true, reason: 'host_unsupported', entries: [] });
    expect(await new PlatinumProvider().getBlockedConnections('sbx_1')).toBeNull();
  });
});
