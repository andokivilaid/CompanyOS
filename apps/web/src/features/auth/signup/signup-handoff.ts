/**
 * Query keys that mean an auth flow is already in progress: an OAuth or email
 * callback bounced back (`pkce_code`, `error`, `expired`), a native app is
 * waiting for its session (`mobile_callback`, `sso`), or a session just ended
 * (`reason`). Let `/auth` resume the flow instead of opening a new form.
 */
export const AUTH_FLOW_PARAMS = [
  'pkce_code',
  'code',
  'token_hash',
  'error',
  'error_code',
  'error_description',
  'expired',
  'mobile_callback',
  'sso',
  'reason',
] as const;

/** `/auth` with the same query `/signup` was opened with. */
export function signupAuthHref(params: URLSearchParams): string {
  const query = params.toString();
  return query ? `/auth?${query}` : '/auth';
}

export function needsAuthHandoff(params: URLSearchParams): boolean {
  return AUTH_FLOW_PARAMS.some((key) => params.has(key));
}
