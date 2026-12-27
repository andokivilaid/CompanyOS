/**
 * Platform-admin powers need a second factor (CASA ASVS 3.3.1).
 *
 * A platform admin may use an admin power — the admin console, act-as, the
 * sandbox-proxy override that opens a box of an account they are not a member
 * of — only from a browser session that passed TOTP in this sign-in (`aal2`).
 * A personal access token, API key, service account or OAuth token never
 * records a second factor for the person behind it, so it never qualifies.
 * Every refusal carries `admin_mfa_required`; the web app answers it with the
 * TOTP step-up. `middleware/require-admin.ts` is the route gate built on this.
 */
import { HTTPException } from 'hono/http-exception';
import { getRequestContext } from '../lib/request-context';

/** The code every platform-admin refusal of a session without a second factor carries. */
export const ADMIN_MFA_REQUIRED_CODE = 'admin_mfa_required';

export const ADMIN_MFA_REQUIRED_MESSAGE =
  'Platform admin actions need two-factor authentication. Sign in in the browser and enter the code from your authenticator app. Personal access tokens, API keys, service accounts and OAuth tokens cannot carry a second factor.';

/** The 403 body: `{ error, code: 'admin_mfa_required' }`. */
export function adminMfaRequiredBody(): { error: string; code: typeof ADMIN_MFA_REQUIRED_CODE } {
  return { error: ADMIN_MFA_REQUIRED_MESSAGE, code: ADMIN_MFA_REQUIRED_CODE };
}

/** The 403 a platform admin gets on an admin action without `aal2`. */
export function adminMfaRequiredError(): HTTPException {
  return new HTTPException(403, {
    message: ADMIN_MFA_REQUIRED_MESSAGE,
    res: new Response(JSON.stringify(adminMfaRequiredBody()), {
      status: 403,
      headers: { 'content-type': 'application/json' },
    }),
  });
}

/**
 * True when the CURRENT request was authenticated as `userId` by a browser
 * session at `aal2`. Read from the request context the auth middleware fills
 * (`jwtPrincipal` records `authAal`), so a check deep in a service sees what
 * the edge proved. False outside a request (a background loop), for another
 * user id, and for every token kind.
 */
export function requestAdminMfaVerified(userId: string | null | undefined): boolean {
  const context = getRequestContext();
  if (!context || !userId || context.userId !== userId) return false;
  return context.authType === 'supabase' && context.authAal === 'aal2';
}
