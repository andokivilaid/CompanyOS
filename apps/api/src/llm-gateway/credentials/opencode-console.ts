// OpenCode Console account login ("Sign in with OpenCode") for OpenCode Zen
// (`opencode`) and OpenCode Go (`opencode-go`). The same device grant the
// OpenCode CLI runs (`opencode auth login opencode`, anomalyco/opencode
// packages/core/src/plugin/provider/opencode.ts), measured live 2026-09-30:
//
//   1. POST /auth/device/code {client_id} → {device_code, user_code,
//      verification_uri_complete (relative), expires_in: 600, interval: 5}
//   2. poll POST /auth/device/token {grant_type: device_code, device_code,
//      client_id} → 400 {error: authorization_pending} | 200 {access_token,
//      refresh_token, expires_in (30 days)}
//   3. GET /api/orgs (bearer) → the workspaces; the first by name is used.
//   Refresh: POST /auth/device/token {grant_type: refresh_token}; a dead
//   token answers 400 invalid_grant. The refresh token rotates on use.
//
// The login is stored as the provider's own key secret (OPENCODE_GO_API_KEY,
// OPENCODE_API_KEY) in place of an API key, so sharing, pooling, grants, the
// picker, and disconnect treat both forms as one credential. The access token
// is refused on the API-key endpoints (`/zen/go/v1` → 401) and accepted on
// `https://opencode.ai/inference/...` with the workspace in x-opencode-org-id.

import type { ProviderKind } from '@kortix/llm-gateway';
import { DeviceAuthUnavailableError, isPermanentRefreshRejection, refreshErrorCode } from './codex-core';
import { type FetchImpl, type StoredLoginKind, defaultFetch, storedLoginRefresher } from './stored-login';

const CONSOLE = 'https://opencode.ai/console';
const CLIENT_ID = 'opencode-cli';
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
// Tokens live 30 days; refresh a day early so a rotation race has room.
const REFRESH_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Providers a Console login serves, and the inference path prefix of each. */
export const OPENCODE_CONSOLE_PROVIDERS: Record<string, string> = {
  opencode: 'https://opencode.ai/inference',
  'opencode-go': 'https://opencode.ai/inference/go',
};

export interface OpencodeLogin {
  type: 'oauth';
  access: string;
  refresh: string;
  expires: number;
  orgId?: string;
  orgName?: string;
}

async function post(fetchImpl: FetchImpl, path: string, body: Record<string, string>) {
  return fetchImpl(`${CONSOLE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
}

export async function startOpencodeDeviceAuth(fetchImpl: FetchImpl = defaultFetch) {
  const res = await post(fetchImpl, '/auth/device/code', { client_id: CLIENT_ID });
  if (res.status >= 500) throw new DeviceAuthUnavailableError('OpenCode');
  if (!res.ok) throw new Error(`Failed to start OpenCode authorization (${res.status})`);
  const data = await res.json() as { device_code?: string; user_code?: string; verification_uri_complete?: string; interval?: number };
  if (!data.device_code || !data.user_code || !data.verification_uri_complete) {
    throw new Error('OpenCode did not return a device code');
  }
  const url = new URL(data.verification_uri_complete, `${CONSOLE}/`);
  if (url.protocol !== 'https:') throw new Error('OpenCode returned an invalid verification URL');
  return {
    verificationUrl: url.href,
    userCode: data.user_code,
    deviceCode: data.device_code,
    intervalMs: Math.max(Number(data.interval) || 5, 1) * 1000,
  };
}

export async function pollOpencodeDeviceAuth(
  deviceCode: string, fetchImpl: FetchImpl = defaultFetch,
): Promise<{ status: 'pending' } | { status: 'failed'; error: string } | { status: 'authorized'; authJson: string }> {
  const res = await post(fetchImpl, '/auth/device/token', { grant_type: DEVICE_GRANT, device_code: deviceCode, client_id: CLIENT_ID });
  const body = await res.json().catch(() => null) as { access_token?: string; refresh_token?: string; expires_in?: number; error?: string } | null;
  if (body?.error === 'authorization_pending' || body?.error === 'slow_down') return { status: 'pending' };
  // A transient console fault (RFC 6749 server_error / temporarily_unavailable,
  // or a 5xx) keeps the flow alive: a 2026-10-01 dev sign-in died on one
  // `server_error` poll. The device code's own expiry still ends the flow.
  if (body?.error === 'server_error' || body?.error === 'temporarily_unavailable' || res.status >= 500) {
    return { status: 'pending' };
  }
  if (!res.ok || !body?.access_token || !body.refresh_token) {
    return { status: 'failed', error: `OpenCode authorization failed (${body?.error ?? res.status})` };
  }
  const orgs = await fetchImpl(`${CONSOLE}/api/orgs`, {
    headers: { Authorization: `Bearer ${body.access_token}`, Accept: 'application/json' },
  }).then((r) => (r.ok ? r.json() : [])).catch(() => []) as Array<{ id?: string; name?: string }>;
  const org = [...orgs].sort((a, b) => (a.name ?? '').localeCompare(b.name ?? '') || (a.id ?? '').localeCompare(b.id ?? ''))[0];
  const login: OpencodeLogin = {
    type: 'oauth',
    access: body.access_token,
    refresh: body.refresh_token,
    expires: Date.now() + (body.expires_in ?? 30 * 86400) * 1000,
    ...(org?.id ? { orgId: org.id } : {}),
    ...(org?.name ? { orgName: org.name } : {}),
  };
  return { status: 'authorized', authJson: JSON.stringify(login) };
}

/** A stored Console login, or null for a plain API key. */
export function parseOpencodeLogin(value: string): OpencodeLogin | null {
  if (!value.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(value) as Partial<OpencodeLogin>;
    // A Google AI Ultra plan login has this shape plus `plan`: its refresh token is Google's, never sent to OpenCode.
    return parsed.type === 'oauth' && !('plan' in parsed) && typeof parsed.access === 'string' && typeof parsed.refresh === 'string'
      ? parsed as OpencodeLogin : null;
  } catch {
    return null;
  }
}

/** The inference base a Console token is accepted on, for the model's wire format. */
export function opencodeInferenceBaseUrl(providerId: string, kind: ProviderKind, npm?: string): string | null {
  const prefix = OPENCODE_CONSOLE_PROVIDERS[providerId];
  if (!prefix) return null;
  if (kind === 'anthropic') return `${prefix}/anthropic/v1`;
  if (npm === '@ai-sdk/google') return `${prefix}/google/v1beta`;
  return `${prefix}/openai/v1`;
}

const OPENCODE_LOGIN: StoredLoginKind<OpencodeLogin> = {
  audit: 'opencode_console',
  isProvider: (providerId) => Boolean(OPENCODE_CONSOLE_PROVIDERS[providerId]),
  refreshWindowMs: REFRESH_WINDOW_MS,
  parse: parseOpencodeLogin,
  failure: (code, status) => new Error(`OpenCode login refresh failed (${code ?? status})`),
  refresh: async (current, fetchImpl) => {
    const res = await post(fetchImpl, '/auth/device/token', { grant_type: 'refresh_token', refresh_token: current.refresh, client_id: CLIENT_ID });
    const body = await res.json().catch(() => null) as { access_token?: string; refresh_token?: string; expires_in?: number } | null;
    if (!res.ok || !body?.access_token) {
      const code = refreshErrorCode(body);
      return { ok: false, status: res.status, code, permanent: !res.ok && isPermanentRefreshRejection(res.status, code) };
    }
    return {
      ok: true,
      status: res.status,
      next: {
        ...current,
        access: body.access_token,
        refresh: body.refresh_token ?? current.refresh,
        expires: Date.now() + (body.expires_in ?? 30 * 86400) * 1000,
      },
    };
  },
};

const opencodeLogins = storedLoginRefresher(OPENCODE_LOGIN);

/** The login to send now: refreshed when it expires within a day. A failed refresh keeps serving a token that has not expired yet. */
export const resolveOpencodeLogin = opencodeLogins.resolve;

/** After the provider refused a Console token (401): the stored login another request already replaced, else one forced refresh. */
export const refreshRefusedOpencodeLogin = opencodeLogins.refreshRefused;
