import { KORTIX_SESSION_PRESENT_COOKIE } from '@/lib/supabase/constants';

/**
 * Whether this browser holds a session cookie: the server's presence hint is
 * set. The session cookie itself is HttpOnly; the hint carries no token, and
 * the session behind it can be expired.
 */
export function browserHoldsSessionCookie(): boolean {
  return document.cookie.split('; ').some((entry) => entry === `${KORTIX_SESSION_PRESENT_COOKIE}=1`);
}
