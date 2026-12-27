import AsyncStorage from '@react-native-async-storage/async-storage';
import { buildMobileHandoffState } from '@kortix/shared';

import { armOAuthAdmission } from './oauth-admission';

const AUTH_CALLBACK_STATE_KEY = '@kortix_auth_callback_state';
const WEB_REGISTRATION_HANDOFF_KEY = '@kortix_web_registration_handoff';
const AUTH_CALLBACK_STATE_TTL_MS = 10 * 60 * 1000;
/**
 * An emailed link is the only way in by email (the email carries no code), and
 * a person may open it well after the send. One hour: the link's own lifetime
 * on a default GoTrue (`mailer_otp_exp`).
 */
export const EMAIL_LINK_STATE_TTL_MS = 60 * 60 * 1000;

const BASE64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function base64url(bytes: Uint8Array): string {
  let out = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const a = bytes[index];
    const b = index + 1 < bytes.length ? bytes[index + 1] : 0;
    const c = index + 2 < bytes.length ? bytes[index + 2] : 0;
    out += BASE64URL[a >> 2];
    out += BASE64URL[((a & 3) << 4) | (b >> 4)];
    if (index + 1 < bytes.length) out += BASE64URL[((b & 15) << 2) | (c >> 6)];
    if (index + 2 < bytes.length) out += BASE64URL[c & 63];
  }
  return out;
}

async function randomBytes(length: number): Promise<Uint8Array> {
  const bytes = new Uint8Array(length);
  const crypto = globalThis.crypto as Crypto | undefined;
  if (crypto?.getRandomValues) {
    crypto.getRandomValues(bytes);
    return bytes;
  }
  const { getRandomBytes } = await import('expo-crypto');
  bytes.set(getRandomBytes(length));
  return bytes;
}

async function sha256Base64Url(value: string): Promise<string> {
  const subtle = (globalThis.crypto as Crypto | undefined)?.subtle;
  if (subtle) {
    const digest = await subtle.digest('SHA-256', new TextEncoder().encode(value));
    return base64url(new Uint8Array(digest));
  }
  const { CryptoDigestAlgorithm, CryptoEncoding, digestStringAsync } = await import('expo-crypto');
  const digest = await digestStringAsync(CryptoDigestAlgorithm.SHA256, value, {
    encoding: CryptoEncoding.BASE64,
  });
  return digest.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function createCodeVerifier(): Promise<string> {
  return base64url(await randomBytes(48));
}

function randomState(): string {
  const bytes = new Uint8Array(24);
  const crypto = globalThis.crypto as Crypto | undefined;
  if (crypto?.getRandomValues) {
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

export type AuthCallbackOptions = {
  /** Minted for a direct OAuth attempt: consuming it arms the admission check. */
  admission?: boolean;
  /** How long the state stays valid. Default 10 minutes; an emailed link uses {@link EMAIL_LINK_STATE_TTL_MS}. */
  ttlMs?: number;
};

export type ConsumedAuthCallback = {
  ok: boolean;
  admission: boolean;
  codeVerifier: string | null;
};

export async function createAuthCallbackState(options: AuthCallbackOptions = {}): Promise<string> {
  const codeVerifier = await createCodeVerifier();
  const state = buildMobileHandoffState(randomState(), await sha256Base64Url(codeVerifier));
  await AsyncStorage.setItem(
    AUTH_CALLBACK_STATE_KEY,
    JSON.stringify({
      state,
      codeVerifier,
      expiresAt: Date.now() + (options.ttlMs ?? AUTH_CALLBACK_STATE_TTL_MS),
      admission: options.admission === true,
    })
  );
  return state;
}

export async function createAuthCallbackRedirect(
  params?: Record<string, string | boolean | undefined>,
  options?: AuthCallbackOptions
): Promise<string> {
  const search = new URLSearchParams();
  const state = await createAuthCallbackState(options);
  search.set('state', state);
  for (const [key, value] of Object.entries(params || {})) {
    if (value === undefined || value === false) continue;
    search.set(key, value === true ? 'true' : value);
  }
  return `kortix://auth/callback?${search.toString()}`;
}

async function consumeAuthCallbackRecord(state: string | null | undefined): Promise<ConsumedAuthCallback> {
  const rejected = { ok: false, admission: false, codeVerifier: null };
  if (!state) return rejected;
  const raw = await AsyncStorage.getItem(AUTH_CALLBACK_STATE_KEY);
  await AsyncStorage.removeItem(AUTH_CALLBACK_STATE_KEY);
  if (!raw) return rejected;
  try {
    const parsed = JSON.parse(raw) as {
      state?: unknown;
      expiresAt?: unknown;
      admission?: unknown;
      codeVerifier?: unknown;
    };
    const ok =
      parsed.state === state &&
      typeof parsed.expiresAt === 'number' &&
      parsed.expiresAt >= Date.now();
    if (!ok) return rejected;
    const admission = parsed.admission === true;
    if (admission) armOAuthAdmission();
    return {
      ok: true,
      admission,
      codeVerifier: typeof parsed.codeVerifier === 'string' ? parsed.codeVerifier : null,
    };
  } catch {
    return rejected;
  }
}

/**
 * Consume the one stored callback state. A valid state minted for an OAuth
 * attempt arms the admission check, whichever code path receives the callback
 * and however late it arrives inside the TTL.
 */
export async function consumeAuthCallback(
  state: string | null | undefined
): Promise<{ ok: boolean; admission: boolean }> {
  const { ok, admission } = await consumeAuthCallbackRecord(state);
  return { ok, admission };
}

/** Consume the state and return the PKCE verifier for a mobile handoff exchange. */
export async function consumeAuthCallbackPkce(
  state: string | null | undefined
): Promise<ConsumedAuthCallback> {
  return consumeAuthCallbackRecord(state);
}

export async function consumeAuthCallbackState(state: string | null | undefined): Promise<boolean> {
  return (await consumeAuthCallbackRecord(state)).ok;
}

/** Allow exactly one newly-created session after a verified web handoff. */
export async function grantWebRegistrationHandoff(): Promise<void> {
  await AsyncStorage.setItem(
    WEB_REGISTRATION_HANDOFF_KEY,
    JSON.stringify({
      expiresAt: Date.now() + AUTH_CALLBACK_STATE_TTL_MS,
    })
  );
}

/** Consume the short-lived new-account admission grant. */
export async function consumeWebRegistrationHandoff(): Promise<boolean> {
  const raw = await AsyncStorage.getItem(WEB_REGISTRATION_HANDOFF_KEY);
  await AsyncStorage.removeItem(WEB_REGISTRATION_HANDOFF_KEY);
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw) as { expiresAt?: unknown };
    return typeof parsed.expiresAt === 'number' && parsed.expiresAt >= Date.now();
  } catch {
    return false;
  }
}

export async function clearWebRegistrationHandoff(): Promise<void> {
  await AsyncStorage.removeItem(WEB_REGISTRATION_HANDOFF_KEY);
}
