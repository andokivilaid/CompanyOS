// A session box resize on Platinum: the request Kortix sends and how it reads a refusal.
// The harness is platinum-network.test.ts's.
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
let resizeAnswer: () => Record<string, unknown> = () => ({ id: 'sbx_1', state: 'starting' });

const realPlatinum = await import('../../shared/platinum');
mock.module('../../shared/platinum', () => ({
  ...realPlatinum,
  isPlatinumConfigured: () => true,
  platinumJson: async (path: string, init: RequestInit = {}) => {
    calls.push({ path, method: String(init.method ?? 'GET'), body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (path.endsWith('/resize')) return resizeAnswer();
    return {};
  },
}));
mock.module('../service-key', () => ({ serviceKeyForExternalId: () => 'svc_key' }));
mock.module('../sandbox-frontend-url', () => ({ sandboxFrontendBaseUrl: () => 'https://app.example.com' }));

const { PlatinumProvider } = await import('./platinum');
const { PlatinumHttpError } = realPlatinum;

beforeEach(() => {
  calls = [];
  resizeAnswer = () => ({ id: 'sbx_1', state: 'starting' });
});

function refusal(status: number, code: string): () => never {
  return () => {
    throw new PlatinumHttpError(`platinum POST resize -> ${status}`, status, JSON.stringify({ code }));
  };
}

describe('resize', () => {
  test('sends cpu, ram_mb and disk_gb to the resize route', async () => {
    await new PlatinumProvider().resize('sbx_1', { cpuCores: 8, memoryGb: 16, diskGb: 40 });
    expect(calls).toEqual([{ path: '/v1/sandboxes/sbx_1/resize', method: 'POST', body: { cpu: 8, ram_mb: 16384, disk_gb: 40 } }]);
  });

  test('sends only the fields given', async () => {
    await new PlatinumProvider().resize('sbx_1', { memoryGb: 12 });
    expect(calls[0]?.body).toEqual({ ram_mb: 12288 });
  });

  test('400 no_change is a success: the box already has that size', async () => {
    resizeAnswer = refusal(400, 'no_change');
    await expect(new PlatinumProvider().resize('sbx_1', { cpuCores: 2 })).resolves.toBeUndefined();
  });

  test('any other refusal throws with its status and code', async () => {
    resizeAnswer = refusal(400, 'below_template_minimum');
    const error = await new PlatinumProvider().resize('sbx_1', { cpuCores: 1 }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(PlatinumHttpError);
    expect(error).toMatchObject({ status: 400, code: 'below_template_minimum' });
    resizeAnswer = refusal(503, 'capacity');
    await expect(new PlatinumProvider().resize('sbx_1', { memoryGb: 32 })).rejects.toMatchObject({ status: 503, code: 'capacity' });
  });
});
