import { Context, Next } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { getPlatformRole, isPlatformAdmin } from '../shared/platform-roles';
import { getImpersonationContext } from '../shared/impersonation';
import { adminMfaRequiredError } from '../shared/admin-mfa';

// The code, the body and the error live in shared/admin-mfa.ts so a gate
// outside the route layer (the sandbox proxy) answers the same 403.
export { ADMIN_MFA_REQUIRED_CODE, adminMfaRequiredError } from '../shared/admin-mfa';

/**
 * True when this request is a browser session that passed TOTP in this sign-in
 * (`aal2`). A personal access token, API key, service account or OAuth token
 * never is: none of them records a second factor for the person behind it, so
 * none of them may use a platform-admin power.
 */
export function adminMfaVerified(c: Context): boolean {
  return c.get('authType') === 'supabase' && c.get('mfaAal') === 'aal2';
}

/**
 * The caller's platform-admin standing for a gate OUTSIDE `requireAdmin` (an
 * operator-only write, the shared platform image, a cross-account bypass):
 * `verified` = a platform admin at `aal2`, `mfa_required` = a platform admin
 * without it, `none` = not a platform admin.
 */
export async function platformAdminStanding(c: Context): Promise<'verified' | 'mfa_required' | 'none'> {
  const userId = c.get('userId') as string | undefined;
  if (!userId || !(await isPlatformAdmin(userId))) return 'none';
  return adminMfaVerified(c) ? 'verified' : 'mfa_required';
}

export async function requireAdmin(c: Context, next: Next) {
  const accountId = c.get('userId') as string | undefined;
  if (!accountId) {
    throw new HTTPException(401, { message: 'Authentication required' });
  }

  // No admin surface is reachable while impersonating. requireAdmin reads the
  // REAL operator's user id (impersonation leaves `userId` untouched), so a
  // platform-admin operator would otherwise pass every requireAdmin-gated
  // router — /v1/admin, /v1/platform/github-app, /v1/ops — while the
  // request is attributed to the customer
  // account. Enforce the block here, at the one gate they all share, instead
  // of enumerating their path prefixes in the impersonation deny-list.
  if (getImpersonationContext()) {
    throw new HTTPException(403, {
      message: 'Admin surfaces are not reachable while impersonating an account',
    });
  }

  const role = await getPlatformRole(accountId);
  if (role !== 'admin' && role !== 'super_admin') {
    throw new HTTPException(403, { message: 'Admin access required' });
  }

  // The role check runs first, so a non-admin keeps the plain 403 above and
  // learns nothing new. An admin without a second factor in this session gets
  // the coded 403 the web app answers with a TOTP step-up.
  if (!adminMfaVerified(c)) throw adminMfaRequiredError();

  c.set('platformRole', role);
  await next();
}
