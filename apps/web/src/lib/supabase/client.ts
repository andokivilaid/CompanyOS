import { getEnv } from '@/lib/env-config';
import {
  getBrowserSession,
  invalidateBrowserSession,
  noteClientSessionWrite,
  peekBrowserSession,
} from '@/lib/auth/browser-session';
import { createClient as createSupabaseClient, type SupabaseClient } from '@supabase/supabase-js';
import { KORTIX_SUPABASE_AUTH_COOKIE } from './constants';
import { isInExtensionPanel, writePanelMarker } from './panel-cookies';

/**
 * Resolve the browser-facing Supabase URL as an ABSOLUTE URL.
 *
 * `getEnv().SUPABASE_URL` may be root-relative (e.g. "/supabase") in the sandbox
 * preview, where the browser deliberately hits the same origin it was served
 * from and the preview proxy (next.config.ts: /supabase/* -> in-sandbox
 * Supabase) forwards the request. supabase-js requires an ABSOLUTE URL, so
 * resolve the relative value against the current origin.
 */
function resolveBrowserSupabaseUrl(url: string): string {
  if (url.startsWith('/') && typeof window !== 'undefined') {
    return new URL(url, window.location.origin).toString().replace(/\/$/, '');
  }
  return url;
}

/**
 * Whether this Supabase instance has SAML/SSO enabled. Used to gate the
 * work-email SSO probe on the auth screen: a fresh self-hosted deployment has it
 * off, so probing would only surface a `saml_provider_disabled` 404. Fails closed
 * (returns false) on any error so SSO stays opt-in.
 */
export async function fetchSamlEnabled(): Promise<boolean> {
  try {
    const runtimeEnv = getEnv();
    const url = resolveBrowserSupabaseUrl(runtimeEnv.SUPABASE_URL);
    const key = runtimeEnv.SUPABASE_ANON_KEY;
    if (!url || !key) return false;
    const res = await fetch(`${url}/auth/v1/settings`, { headers: { apikey: key } });
    if (!res.ok) return false;
    const data = (await res.json()) as { saml_enabled?: boolean };
    return Boolean(data?.saml_enabled);
  } catch {
    return false;
  }
}

/**
 * auth-js storage backed by the in-memory browser session
 * (`lib/auth/browser-session.ts`), not by a cookie.
 *
 * The session cookie is HttpOnly (CASA ASVS 2.3.2), so this client cannot read
 * it and must never write one. It serves the calls that only need the access
 * token: MFA enrolment, challenge, unenrolment and AAL, `updateUser` for
 * profile metadata, `getUser`, `signOut({ scope: 'others' })`. Every call that
 * mints or rotates a session runs server-side (`/api/auth/*`).
 *
 * The stored session carries an empty refresh token. `getItem` hands out a
 * token with at least 120 s of life, so auth-js (90 s margin) never tries to
 * refresh it. `removeItem` (auth-js decided the session is gone) only makes
 * the next read ask the server.
 */
function browserSessionStorage(storageKey: string) {
  // PKCE verifiers and anything else auth-js keeps: memory only. No browser
  // flow here starts a PKCE sign-in; the server routes do.
  const scratch = new Map<string, string>();
  return {
    async getItem(key: string): Promise<string | null> {
      if (key !== storageKey) return scratch.get(key) ?? null;
      let session = peekBrowserSession() ?? null;
      try {
        session = await getBrowserSession();
      } catch {
        // Unknown, not gone: keep what this tab last knew.
      }
      return session ? JSON.stringify({ ...session, refresh_token: '' }) : null;
    },
    async setItem(key: string, value: string): Promise<void> {
      if (key !== storageKey) {
        scratch.set(key, value);
        return;
      }
      noteClientSessionWrite(value);
    },
    async removeItem(key: string): Promise<void> {
      if (key !== storageKey) {
        scratch.delete(key);
        return;
      }
      invalidateBrowserSession();
    },
  };
}

let browserClient: SupabaseClient | null = null;

export function createClient(): SupabaseClient {
  const runtimeEnv = getEnv();
  const url = resolveBrowserSupabaseUrl(runtimeEnv.SUPABASE_URL);
  const key = runtimeEnv.SUPABASE_ANON_KEY;

  if (typeof window === 'undefined') {
    // Server render of a client component: no session, no storage.
    return createSupabaseClient(url || 'https://placeholder.invalid', key || 'placeholder-anon-key', {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
  }
  if (!url || !key) {
    throw new Error('Missing Supabase browser environment variables');
  }

  // Inside the Kortix in Chrome side panel the session lives in a partitioned
  // cookie (see panel-cookies.ts), and the marker tells the server so.
  if (isInExtensionPanel()) writePanelMarker();

  if (!browserClient) {
    browserClient = createSupabaseClient(url, key, {
      auth: {
        storageKey: KORTIX_SUPABASE_AUTH_COOKIE,
        storage: browserSessionStorage(KORTIX_SUPABASE_AUTH_COOKIE),
        persistSession: true,
        autoRefreshToken: false,
        detectSessionInUrl: false,
        flowType: 'pkce',
      },
    });
  }
  return browserClient;
}
