// A credential lookup that FAILED (the database refused the read) is not a bad
// credential: auth answers 503 `auth_unavailable` with Retry-After, never the
// 401 that tells a client its key is invalid. A dead or unknown credential
// keeps its 401.
import { describe, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import * as realCrypto from '../shared/crypto';
import * as realPreviewOwnership from '../shared/preview-ownership';
import * as realRequestContext from '../lib/request-context';
import * as realAuthAudit from '../middleware/auth-audit';
import * as realSentry from '../lib/sentry';
import * as realSsoSync from '../iam/sso-sync';
import * as realAccountTokens from '../repositories/account-tokens';

const loginFailures: string[] = [];
const patReads: string[] = [];

mock.module('../shared/crypto', () => ({
  ...realCrypto,
  isAccountToken: (t: string) => t.startsWith('kortix_pat_'),
  isServiceAccountToken: (t: string) => t.startsWith('kortix_sa_'),
  isKortixToken: (t: string) => t.startsWith('kortix_'),
}));
mock.module('../repositories/service-accounts', () => ({
  validateServiceAccountToken: async () => ({ isValid: false, error: 'Invalid service account' }),
}));
mock.module('../repositories/api-keys', () => ({
  validateSecretKey: async (t: string) =>
    t.endsWith('_down')
      ? { isValid: false, error: 'Validation error', unavailable: true }
      : { isValid: false, error: 'Invalid Kortix token' },
}));
mock.module('../repositories/account-tokens', () => ({
  ...realAccountTokens,
  validateAccountToken: async (t: string) => {
    patReads.push(t);
    return t.endsWith('_down')
      ? { isValid: false, error: 'Validation error', unavailable: true }
      : { isValid: false, error: 'PAT not found or revoked', credentialDead: true };
  },
}));
mock.module('../shared/jwt-verify', () => ({
  decodeSupabaseJwtPayload: () => null,
  verifySupabaseJwt: async () => ({ ok: false }),
}));
mock.module('../shared/supabase', () => ({
  getSupabase: () => ({ auth: { getUser: async () => ({ data: { user: null }, error: { message: 'invalid' } }) } }),
}));
mock.module('../shared/preview-ownership', () => ({
  ...realPreviewOwnership,
  canAccessPreviewSandbox: async () => false,
  resolveSandboxProjectId: async () => null,
}));
mock.module('../middleware/auth-audit', () => ({
  ...realAuthAudit,
  auditLoginSuccess: () => {},
  auditLoginFail: ({ reason }: { reason: string }) => void loginFailures.push(reason),
}));
mock.module('../lib/sentry', () => ({ ...realSentry, setSentryUser: () => {} }));
mock.module('../lib/request-context', () => ({ ...realRequestContext, setContextField: () => {} }));
mock.module('../iam/sso-sync', () => ({ ...realSsoSync, syncSsoMembership: async () => {} }));

const { apiKeyAuth, combinedAuth, supabaseAuth } = await import('../middleware/auth');

function appWith(middleware: typeof combinedAuth) {
  const app = new Hono();
  app.use('/*', middleware);
  app.get('/*', (c) => c.json({ ok: true }));
  return app;
}

async function call(middleware: typeof combinedAuth, token: string, path = '/v1/probe') {
  return appWith(middleware).request(path, { headers: { Authorization: `Bearer ${token}` } });
}

describe('a credential lookup that failed answers 503, not 401', () => {
  for (const [name, middleware] of [
    ['supabaseAuth', supabaseAuth],
    ['combinedAuth', combinedAuth],
  ] as const) {
    test(`${name}: a personal token whose lookup failed`, async () => {
      loginFailures.length = 0;
      const res = await call(middleware, 'kortix_pat_down');
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('5');
      expect(await res.json()).toMatchObject({ code: 'auth_unavailable', status: 503 });
      // Not a failed sign-in: nothing is known about the credential.
      expect(loginFailures).toEqual([]);
    });

    test(`${name}: a dead personal token keeps its 401`, async () => {
      const res = await call(middleware, 'kortix_pat_revoked');
      expect(res.status).toBe(401);
    });
  }

  test('combinedAuth: a Kortix key whose lookup failed', async () => {
    const res = await call(combinedAuth, 'kortix_key_down');
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'auth_unavailable' });
    expect((await call(combinedAuth, 'kortix_key_bad')).status).toBe(401);
  });

  test("supabaseAuth: a sandbox token whose lookup failed, on a box's route", async () => {
    const res = await call(supabaseAuth, 'kortix_sb_down', '/v1/platform/egress-pin');
    expect(res.status).toBe(503);
    expect((await call(supabaseAuth, 'kortix_sb_bad', '/v1/platform/egress-pin')).status).toBe(401);
  });

  test('apiKeyAuth: a key whose lookup failed', async () => {
    const res = await call(apiKeyAuth as typeof combinedAuth, 'kortix_key_down');
    expect(res.status).toBe(503);
    expect((await call(apiKeyAuth as typeof combinedAuth, 'kortix_key_bad')).status).toBe(401);
  });
});

test('only overlapping GETs with the same PAT in one request share a lookup', async () => {
  patReads.length = 0;
  const down = () => call(combinedAuth, 'kortix_pat_down');
  await realRequestContext.runWithContext('GET', '/list', async () => {
    const responses = await Promise.all([down(), down(), call(combinedAuth, 'kortix_pat_revoked')]);
    expect(responses.map((response) => response.status)).toEqual([503, 503, 401]);
    expect(patReads).toEqual(['kortix_pat_down', 'kortix_pat_revoked']);
    expect((await down()).status).toBe(503);
    expect(patReads).toHaveLength(3);
  });
});
