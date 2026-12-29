import { Context, Next } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { validateSecretKey } from '../repositories/api-keys';
import { validateAccountToken } from '../repositories/account-tokens';
import { validateServiceAccountToken } from '../repositories/service-accounts';
import { isKortixToken, isAccountToken, isServiceAccountToken } from '../shared/crypto';
import { canAccessPreviewSandbox, previewAdminMfaRequired } from '../shared/preview-ownership';
import { adminMfaRequiredError } from '../shared/admin-mfa';
import { getSupabase } from '../shared/supabase';
import { decodeSupabaseJwtPayload, verifySupabaseJwt } from '../shared/jwt-verify';
// From its own module, not '../shared/jwt-verify': five test files replace that
// module wholesale, and a mock cannot be allowed to change how a real failure is
// classified.
import { isInconclusiveVerifyFailure } from '../shared/jwt-verify-outcome';
import { setSentryUser } from '../lib/sentry';
import { invalidateRequestMemo, requestMemo, setContextField } from '../lib/request-context';
import { auditLoginFail, auditLoginSuccess } from './auth-audit';
import { isOAuthAccessToken } from '../oauth/access-token';
import { applyImpersonation } from './impersonation';
import { withActor } from './auth-actor';
import { beginStage } from '../lib/server-timing';
import { presentedKortixToken, withTokenAttemptBudget } from './token-attempt-budget';

import { serviceAccountPrincipal, patPrincipal, jwtPrincipal } from './auth-principal';
import { gateAgentOperation } from './agent-operation-gate';
import { resolveInProcessCaller } from './auth-in-process';
import { applyOAuthAccessTokenPrincipal } from './auth-oauth';
import { deadCredential401 } from './auth';
import {
  INVALID_OR_EXPIRED_TOKEN_MESSAGE,
  PREVIEW_SANDBOX_DENIED_MESSAGE,
} from '../shared/dead-credential-log';
import { enforceTokenProjectScope, extractPreviewSandboxId, setPreviewSessionCookie } from './auth-scope';
import { bearerToken } from '../shared/bearer-token';
import { authUnavailable503 } from '../shared/auth-unavailable';

const PREVIEW_SESSION_COOKIE = '__preview_session';


/**
 * Combined auth — accepts Kortix tokens OR Supabase JWTs.
 *
 * Token resolution order:
 *   1. Authorization: Bearer <token> header
 *   2. __preview_session cookie (set via POST /v1/p/auth)
 *
 * Used for:
 *   - Preview proxy routes (/v1/p/{sandboxId}/{port}/*)
 *   - Cron, secrets, providers, servers, and tunnel routes
 *   - SSE stream endpoints (clients use fetch() with Authorization header)
 *
 * Sets userId and userEmail in context regardless of token type.
 * For preview proxy routes, also sets/refreshes the session cookie.
 */
export async function combinedAuth(c: Context, next: Next) {
  const endAuth = beginStage('auth');
  try {
    return await withTokenAttemptBudget(c, presentedKortixToken(c, PREVIEW_SESSION_COOKIE), () =>
      resolveCombinedAuth(c, () =>
        applyImpersonation(c, () => withActor(c, () => (endAuth(), next()))),
      ),
    );
  } finally {
    endAuth();
  }
}

async function resolveCombinedAuth(c: Context, next: Next) {
  // Skip auth for CORS preflight — OPTIONS never carries auth tokens.
  if (c.req.method === 'OPTIONS') {
    await next();
    return;
  }
  if (await resolveInProcessCaller(c, next)) return;

  const previewSandboxId = extractPreviewSandboxId(c.req.path);
  const token = extractToken(c, previewSandboxId);
  if (!token) {
    auditLoginFail({ c, reason: 'missing_token' });
    throw new HTTPException(401, { message: 'Missing authentication token' });
  }
  const isPreviewRoute = c.req.path.startsWith('/v1/p/') || c.req.path === '/v1/p';
  if (isServiceAccountToken(token)) return resolveServiceAccount(c, next, token, previewSandboxId, isPreviewRoute);
  if (isAccountToken(token)) return resolvePat(c, next, token, isPreviewRoute);
  if (isOAuthAccessToken(token)) {
    await applyOAuthAccessTokenPrincipal(c, token);
    if (isPreviewRoute) setPreviewSessionCookie(c, token);
    return next();
  }
  if (isKortixToken(token)) return resolveKortixToken(c, next, token, previewSandboxId, isPreviewRoute);
  return resolveJwt(c, next, token, previewSandboxId, isPreviewRoute);
}

function extractToken(c: Context, previewSandboxId: string | null) {
  // Extract token: header → X-Kortix-Token (preview only) → cookie. Never a
  // query parameter: a token in a URL reaches logs, history and Referer
  // headers (CASA ADA 2.1.1). The path-form WebSocket upgrade authenticates in
  // ws-proxy.ts, not here.
  const authHeader = c.req.header('Authorization');
  const kortixTokenHeader = previewSandboxId ? c.req.header('X-Kortix-Token') : undefined;
  let token: string | undefined = bearerToken(authHeader) ?? undefined;

  if (!token && kortixTokenHeader && isKortixToken(kortixTokenHeader)) {
    token = kortixTokenHeader;
  }

  if (!token) {
    // Check for session cookie (set via POST /v1/p/auth or by prior requests)
    const cookieHeader = c.req.header('Cookie') || '';
    const match = cookieHeader.match(new RegExp(`(?:^|;\\s*)${PREVIEW_SESSION_COOKIE}=([^;]+)`));
    if (match) {
      token = decodeURIComponent(match[1]);
    }
  }

  return token;
}

async function resolveServiceAccount(c: Context, next: Next, token: string, previewSandboxId: string | null, isPreviewRoute: boolean) {
  // 0. Service-account bearer (non-human IAM principal) — mirrors the
  // supabaseAuth branch. MUST run before the generic Kortix-token branch:
  // `kortix_sa_` also matches the `kortix_` prefix, so without this check the
  // token falls into validateSecretKey and every combinedAuth-mounted route
  // (preview proxy, cron, secrets, providers, SSE) rejects service accounts
  // that supabaseAuth-mounted routes accept.
  {
    const sa = await validateServiceAccountToken(token);
    if (!sa.isValid || !sa.serviceAccountId || !sa.accountId) {
      auditLoginFail({
        c,
        reason: sa.error ?? 'invalid_service_account',
        authType: 'service_account',
      });
      throw new HTTPException(401, { message: sa.error || 'Invalid service account' });
    }
    if (
      previewSandboxId &&
      !(await canAccessPreviewSandbox({ previewSandboxId, accountId: sa.accountId }))
    ) {
      auditLoginFail({
        c,
        reason: 'preview_sandbox_not_authorized',
        authType: 'service_account',
        accountId: sa.accountId,
      });
      throw new HTTPException(403, { message: PREVIEW_SANDBOX_DENIED_MESSAGE });
    }
    serviceAccountPrincipal(c, sa.serviceAccountId, sa.accountId, { token, enabled: isPreviewRoute });
    await next();
    return;
  }

}

async function resolvePat(c: Context, next: Next, token: string, isPreviewRoute: boolean) {
  // 1. CLI Personal Access Token — carries a real user_id.
  {
    // A folder list runs concurrent Drive GETs with the same credential. Share only
    // the pending lookup: later calls must observe revocations and retry failures.
    const key = `pending-pat:${token}`;
    const patResult = c.req.method === 'GET'
      ? await requestMemo(key, async () => {
          const result = await validateAccountToken(token);
          invalidateRequestMemo(key);
          return result;
        })
      : await validateAccountToken(token);
    if (patResult.unavailable) throw authUnavailable503();
    if (!patResult.isValid || !patResult.userId) {
      auditLoginFail({ c, reason: patResult.error ?? 'invalid_pat', authType: 'pat' });
      // Same typed 401 as supabaseAuth's resolvePat: a credential that can
      // never come back is marked with code 'session_token_revoked' so the
      // caller's retry loop can stop.
      if (patResult.credentialDead) {
        throw deadCredential401(patResult.error || 'Credential is no longer valid');
      }
      throw new HTTPException(401, { message: patResult.error || 'Invalid PAT' });
    }
    if (patResult.projectId) {
      await enforceTokenProjectScope(c, patResult.projectId, {
        sessionBound: Boolean(patResult.sessionId),
      });
    }
    patPrincipal(c, patResult, { token, enabled: isPreviewRoute });
    const asked = await gateAgentOperation(c);
    if (asked) return asked;
    await next();
    return;
  }

}

async function resolveKortixToken(c: Context, next: Next, token: string, previewSandboxId: string | null, isPreviewRoute: boolean) {
  // 2. Try Kortix token (kortix_ or kortix_sb_) — used by agents inside the sandbox
  {
    const result = await validateSecretKey(token);
    if (result.unavailable) throw authUnavailable503();
    if (!result.isValid) {
      auditLoginFail({
        c,
        reason: result.error ?? 'invalid_kortix_token',
        authType: 'apiKey',
      });
      throw new HTTPException(401, { message: result.error || 'Invalid Kortix token' });
    }
    if (
      previewSandboxId &&
      !(await canAccessPreviewSandbox({
        previewSandboxId,
        accountId: result.accountId,
      }))
    ) {
      auditLoginFail({
        c,
        reason: 'preview_sandbox_not_authorized',
        authType: 'apiKey',
        accountId: result.accountId ?? null,
      });
      throw new HTTPException(403, { message: PREVIEW_SANDBOX_DENIED_MESSAGE });
    }
    // Map accountId → userId so route handlers work unchanged
    c.set('userId', result.accountId);
    c.set('userEmail', '');
    c.set('authType', 'apiKey');
    c.set('apiKeyType', result.type);
    if (result.accountId) c.set('accountId', result.accountId);
    if (result.keyId) c.set('keyId', result.keyId);
    if (result.sandboxId) c.set('sandboxId', result.sandboxId);
    setSentryUser({ id: result.accountId || 'unknown', accountId: result.accountId });
    setContextField('accountId', result.accountId || 'unknown');
    if (isPreviewRoute) setPreviewSessionCookie(c, token);
    auditLoginSuccess({
      c,
      userId: result.accountId ?? 'unknown',
      accountId: result.accountId ?? null,
      authType: 'apiKey',
      metadata: { api_key_type: result.type },
    });
    await next();
    return;
  }

}

/**
 * A browser session on a preview route reaches the sandbox when its account
 * may (preview-ownership). The platform-admin override needs this session at
 * `aal2` (CASA ASVS 3.3.1): an admin below it gets `admin_mfa_required`.
 */
async function assertJwtPreviewAccess(c: Context, previewSandboxId: string, userId: string, aal: unknown) {
  const adminMfaVerified = aal === 'aal2';
  if (await canAccessPreviewSandbox({ previewSandboxId, userId, adminMfaVerified })) return;
  const adminMfaRequired = await previewAdminMfaRequired(userId, adminMfaVerified);
  auditLoginFail({
    c,
    reason: adminMfaRequired ? 'preview_admin_mfa_required' : 'preview_sandbox_not_authorized',
    authType: 'jwt',
    userId,
  });
  if (adminMfaRequired) throw adminMfaRequiredError();
  throw new HTTPException(403, { message: PREVIEW_SANDBOX_DENIED_MESSAGE });
}

async function resolveJwt(c: Context, next: Next, token: string, previewSandboxId: string | null, isPreviewRoute: boolean) {
  // 3. Try Supabase JWT — fast path: local verification (no network roundtrip)
  const local = await verifySupabaseJwt(token);
  if (local.ok) {
    if (previewSandboxId) {
      await assertJwtPreviewAccess(c, previewSandboxId, local.userId, local.payload?.aal);
    }
    await jwtPrincipal(c, local.userId, local.email, local.payload as Record<string, unknown>, 'local', { token, enabled: isPreviewRoute });
    await next();
    return;
  }

  // Token is definitively bad (bad sig, expired, malformed) — reject immediately.
  // An inconclusive result falls through to the network path below instead.
  if (!isInconclusiveVerifyFailure(local.reason)) {
    auditLoginFail({ c, reason: `jwt_${local.reason}`, authType: 'jwt' });
    throw new HTTPException(401, { message: INVALID_OR_EXPIRED_TOKEN_MESSAGE });
  }

  // JWKS not yet loaded — fall back to network getUser() call
  try {
    const supabase = getSupabase();
    const {
      data: { user },
      error,
    } = await supabase.auth.getUser(token);

    if (error || !user) {
      auditLoginFail({
        c,
        reason: error?.message ?? 'jwt_network_invalid',
        authType: 'jwt',
      });
      throw new HTTPException(401, { message: INVALID_OR_EXPIRED_TOKEN_MESSAGE });
    }

    const payload = decodeSupabaseJwtPayload(token);
    if (previewSandboxId) {
      await assertJwtPreviewAccess(c, previewSandboxId, user.id, payload?.aal);
    }

    await jwtPrincipal(c, user.id, user.email || '', (payload as Record<string, unknown> | null) ?? (user as unknown as Record<string, unknown>), 'network', { token, enabled: isPreviewRoute }, user.email || undefined);
    await next();
  } catch (err) {
    if (err instanceof HTTPException) throw err;
    console.error('[AUTH] Error:', err);
    auditLoginFail({ c, reason: 'auth_internal_error', authType: 'jwt' });
    throw new HTTPException(401, { message: 'Authentication failed' });
  }
}
