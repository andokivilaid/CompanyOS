/**
 * Supabase auth seam — the one place we drop below the Kortix API, used only to
 * create/confirm synthetic users and exchange password for a real JWT. Everything
 * else (accounts, members, policies, tokens) is provisioned through the Kortix API
 * so fixtures stay honest.
 *
 * Every call is time-bounded: a raw fetch with no timeout against an unreachable
 * or misconfigured KE2E_SUPABASE_URL hangs the whole run silently at world setup
 * (before any flow logs), so a hang must surface as a fast, clear failure instead.
 */
import { createHmac } from "node:crypto";
import type { Env } from "../core/env";
import { supabaseAdminHeaders } from "../core/supabase-admin";
import type { SupabaseGrant } from "./supabase-session";

const SUPABASE_TIMEOUT_MS = Number(process.env.KE2E_SUPABASE_TIMEOUT_MS ?? 15_000);

async function supaFetch(url: string, init: RequestInit, retried = false): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(SUPABASE_TIMEOUT_MS) });
  } catch (err) {
    // One retry on a dropped keep-alive socket (release gate 37933459772, PACC-1).
    if (!retried && /socket connection was closed|ECONNRESET/i.test(String(err))) {
      return supaFetch(url, init, true);
    }
    if (err instanceof DOMException && err.name === "TimeoutError") {
      throw new Error(
        `Supabase request timed out after ${SUPABASE_TIMEOUT_MS}ms: ${url} — is KE2E_SUPABASE_URL reachable from CI?`,
      );
    }
    throw new Error(`Supabase request failed: ${url} — ${err instanceof Error ? err.message : String(err)}`);
  }
}

interface TokenResponse {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
}

/** Validate a GoTrue token response. Never echoes the tokens themselves. */
function toGrant(data: TokenResponse, what: string): SupabaseGrant {
  if (typeof data.access_token !== 'string' || !data.access_token) {
    throw new Error(`${what}: token response has no access_token`);
  }
  if (typeof data.refresh_token !== 'string' || !data.refresh_token) {
    throw new Error(`${what}: token response has no refresh_token`);
  }
  // GoTrue always sends expires_in; 3600 s is its default if a proxy strips it.
  const seconds = typeof data.expires_in === 'number' && data.expires_in > 0 ? data.expires_in : 3600;
  return { accessToken: data.access_token, refreshToken: data.refresh_token, expiresInMs: seconds * 1000 };
}

/** Exchange email + password for a full session (access + refresh token). */
export async function passwordGrantSession(env: Env, email: string, password: string): Promise<SupabaseGrant> {
  if (!env.supabaseAnonKey) throw new Error("KE2E_SUPABASE_ANON_KEY required for password grant");
  const res = await supaFetch(`${env.supabaseUrl}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: env.supabaseAnonKey, "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) throw new Error(`password grant failed for ${email}: ${res.status} ${await res.text()}`);
  return toGrant((await res.json()) as TokenResponse, `password grant for ${email}`);
}

/** RFC 4648 base32, the encoding GoTrue returns a TOTP secret in. */
function base32Decode(secret: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of secret.replace(/=+$/, '').toUpperCase()) {
    const index = alphabet.indexOf(char);
    if (index < 0) throw new Error('TOTP secret is not base32');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** The 6-digit RFC 6238 code (SHA-1, 30 s step) GoTrue verifies. */
export function totpCode(secret: string, nowMs = Date.now()): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(nowMs / 1000 / 30)));
  const digest = createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary = (digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return binary.toString().padStart(6, '0');
}

/**
 * Enrol a TOTP factor for the signed-in user and verify it: the session the
 * token belongs to becomes `aal2`, the level every platform-admin route needs
 * (CASA ASVS 3.3.1). Returns the new session. GoTrue signs out the user's
 * OTHER sessions below aal2 when a factor verifies, so call this right after
 * the password grant, before any other session of the user is in use.
 */
export async function totpStepUpSession(env: Env, accessToken: string): Promise<SupabaseGrant> {
  if (!env.supabaseAnonKey) throw new Error("KE2E_SUPABASE_ANON_KEY required for the TOTP step-up");
  const headers = {
    apikey: env.supabaseAnonKey,
    authorization: `Bearer ${accessToken}`,
    "content-type": "application/json",
  };
  const call = async <T>(what: string, path: string, body: Record<string, unknown>): Promise<T> => {
    const res = await supaFetch(`${env.supabaseUrl}/auth/v1/${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`TOTP ${what} failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
    return (await res.json()) as T;
  };
  const factor = await call<{ id: string; totp?: { secret?: string } }>("enrol", "factors", {
    factor_type: "totp",
    friendly_name: `ke2e-${crypto.randomUUID().slice(0, 8)}`,
  });
  const secret = factor.totp?.secret;
  if (!factor.id || !secret) throw new Error("TOTP enrol answered no factor id or secret");
  const challenge = await call<{ id: string }>("challenge", `factors/${factor.id}/challenge`, {});
  const verified = await call<TokenResponse>("verify", `factors/${factor.id}/verify`, {
    challenge_id: challenge.id,
    code: totpCode(secret),
  });
  return toGrant(verified, "TOTP verify");
}

/** Exchange email + password for a one-shot access token (no renewal). */
export async function passwordGrant(env: Env, email: string, password: string): Promise<string> {
  return (await passwordGrantSession(env, email, password)).accessToken;
}

/**
 * Renew a session through the refresh-token grant. GoTrue rotates the refresh
 * token, so the caller must keep the new one. A network failure, a 429 or a
 * 5xx is marked `ke2eRetryable`; a 4xx means the session is gone.
 */
export async function refreshGrant(env: Env, refreshToken: string): Promise<SupabaseGrant> {
  if (!env.supabaseAnonKey) throw new Error("KE2E_SUPABASE_ANON_KEY required for refresh grant");
  let res: Response;
  try {
    res = await supaFetch(`${env.supabaseUrl}/auth/v1/token?grant_type=refresh_token`, {
      method: "POST",
      headers: { apikey: env.supabaseAnonKey, "content-type": "application/json" },
      body: JSON.stringify({ refresh_token: refreshToken }),
    });
  } catch (err) {
    throw Object.assign(err instanceof Error ? err : new Error(String(err)), { ke2eRetryable: true });
  }
  if (!res.ok) {
    const body = (await res.text()).slice(0, 200);
    throw Object.assign(new Error(`refresh grant failed: ${res.status} ${body}`), {
      ke2eRetryable: res.status === 429 || res.status >= 500,
    });
  }
  return toGrant((await res.json()) as TokenResponse, 'refresh grant');
}

export interface AdminUser {
  id: string;
  email: string;
}

/**
 * One Supabase admin ceremony: the callers guard their own inputs, this does
 * the service-role call and the throw. The four admin calls below differ only
 * in method, path and body; `json` parses the success body, `tolerate404` lets
 * a delete of an already-gone user succeed.
 */
async function adminCall<T = undefined>(
  env: Env,
  what: string,
  method: string,
  path: string,
  body?: unknown,
  opts?: { json?: (res: Response) => Promise<T>; tolerate404?: boolean },
): Promise<T | undefined> {
  const res = await supaFetch(`${env.supabaseUrl}/auth/v1/admin/${path}`, {
    method,
    headers: supabaseAdminHeaders(env.supabaseServiceRoleKey!, {
      anonKey: env.supabaseAnonKey ?? undefined,
      json: body !== undefined,
    }),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok && !(opts?.tolerate404 && res.status === 404)) {
    throw new Error(`${what} failed: ${res.status} ${(await res.text()).slice(0, 160)}`);
  }
  return opts?.json ? await opts.json(res) : undefined;
}

export async function ssoFixtureToken(
  env: Env,
  user: { userId?: string; email?: string },
  providerId: string,
  groups: string[],
): Promise<string> {
  if (!user.userId || !user.email || !env.supabaseServiceRoleKey) {
    throw new Error('SSO fixture requires a synthetic user and Supabase admin credentials');
  }
  const password = `Ke2e-${crypto.randomUUID()}-Aa1!`;
  await adminCall(env, 'SSO fixture metadata update', 'PUT', `users/${user.userId}`, {
    password,
    // A server-written source: the API never trusts user_metadata for groups.
    app_metadata: { sso_provider_id: providerId, memberOf: groups },
  });
  return passwordGrant(env, user.email, password);
}

export async function adminCreateUser(env: Env, email: string, password: string): Promise<AdminUser> {
  if (!env.supabaseServiceRoleKey || !env.supabaseAnonKey) {
    throw new Error("Supabase service-role + anon keys required to create test users");
  }
  const user = await adminCall<AdminUser>(
    env,
    `admin create user ${email}`,
    'POST',
    'users',
    { email, password, email_confirm: true },
    {
      json: async (res) => {
        const data = (await res.json()) as { id: string; email: string };
        return { id: data.id, email: data.email ?? email };
      },
    },
  );
  return user!;
}

/** Move a synthetic user to a new address, freeing the old one for another user. */
export async function adminUpdateUserEmail(env: Env, userId: string, email: string): Promise<void> {
  if (!env.supabaseServiceRoleKey) throw new Error("Supabase service-role key required to change a user email");
  await adminCall(env, `admin email update for ${userId}`, 'PUT', `users/${userId}`, {
    email,
    email_confirm: true,
  });
}

export async function adminDeleteUser(env: Env, userId: string): Promise<void> {
  if (!env.supabaseServiceRoleKey || !env.supabaseAnonKey) return;
  await adminCall(env, `admin delete user ${userId}`, 'DELETE', `users/${userId}`, undefined, {
    tolerate404: true,
  });
}
