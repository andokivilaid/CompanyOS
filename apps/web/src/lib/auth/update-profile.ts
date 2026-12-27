/**
 * Write the signed-in user's profile metadata through `@kortix/sdk`.
 *
 * The replacement for `supabase.auth.updateUser({ data })`. Every caller that
 * only ever wrote metadata — display name, avatar URL, locale — can use this
 * and stop constructing a Supabase client, which is the first step of taking
 * `apps/web` off the Supabase SDK entirely.
 *
 * Deliberately NOT a general `updateUser`: password and email changes are
 * credential changes with their own flows, and the API refuses them on this
 * route (its schema is `.strict()`), so a caller cannot smuggle one through
 * here by accident.
 *
 * The access token comes from `getSupabaseAccessToken`, which reads the
 * in-memory browser session; the server owns the HttpOnly session cookie.
 */

import { updateUserMetadata } from '@kortix/sdk';

import { getSupabaseAccessToken, invalidateTokenCache } from '@/lib/auth-token';
import { getBrowserSession } from '@/lib/auth/browser-session';

/** Thrown when there is no session to attribute the write to. */
export class NotSignedInError extends Error {
  constructor() {
    super('Not signed in — no access token to update a profile with.');
    this.name = 'NotSignedInError';
  }
}

export async function updateProfileMetadata(data: Record<string, unknown>): Promise<void> {
  const token = await getSupabaseAccessToken();
  if (!token) throw new NotSignedInError();
  await updateUserMetadata({ data }, token);

  // The API write does not update the session. Middleware reads locale from
  // JWT claims, and AuthProvider reads the session user. A server-side refresh
  // rewrites the cookie with the new claims and hands this tab the new user
  // (TOKEN_REFRESHED), so reloads keep the saved locale.
  const refreshed = await getBrowserSession({ force: true });
  if (!refreshed) throw new NotSignedInError();
  invalidateTokenCache();
}
