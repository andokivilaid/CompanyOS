/**
 * The mobile sign-in handoff code (KRTX-6025): a short-lived, encrypted,
 * PKCE-bound ticket that lets the web hand a signed-in session to the mobile
 * app without putting a Supabase access or refresh token in the
 * `kortix://` callback URL.
 *
 * The code is an AES-256-GCM envelope under a key derived from
 * `API_KEY_SECRET`. It carries the refresh token (never an access token), the
 * user it was issued for, the app's opaque state and its PKCE challenge. The
 * exchange route verifies the verifier against the challenge and claims the
 * code once in `kortix.used_refresh_tokens` before rotating the refresh token
 * at GoTrue, so an intercepted code is useless without the verifier and a
 * redeemed code cannot be replayed.
 */
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from '../config';
import { isPkceVerifier, parseMobileHandoffState } from '@kortix/shared/mobile-handoff';

export const MOBILE_HANDOFF_TTL_MS = 2 * 60 * 1000;

export type MobileHandoffPayload = {
  refreshToken: string;
  userId: string;
  state: string;
  codeChallenge: string;
  expiresAt: number;
};

const ENVELOPE_VERSION = 'v1';
const KEY_INFO = 'kortix-mobile-handoff-v1';

function key(): Buffer {
  if (!config.API_KEY_SECRET) throw new Error('API_KEY_SECRET must be configured for mobile handoff codes');
  return Buffer.from(hkdfSync('sha256', Buffer.from(config.API_KEY_SECRET, 'utf8'), Buffer.alloc(0), Buffer.from(KEY_INFO, 'utf8'), 32));
}

export function sealMobileHandoff(
  input: Omit<MobileHandoffPayload, 'expiresAt'>,
  now: number = Date.now(),
): string {
  const payload: MobileHandoffPayload = { ...input, expiresAt: now + MOBILE_HANDOFF_TTL_MS };
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  return [
    ENVELOPE_VERSION,
    iv.toString('base64url'),
    cipher.getAuthTag().toString('base64url'),
    ciphertext.toString('base64url'),
  ].join('.');
}

export function openMobileHandoff(code: string, now: number = Date.now()): MobileHandoffPayload | null {
  try {
    // The one-time ledger keys on the raw code string, so the envelope must
    // be canonical: exactly four unpadded base64url parts. Otherwise a suffixed
    // or padded variant decrypts to the same payload under a new digest and
    // replays the code (KRTX-6025 review).
    const parts = code.split('.');
    if (parts.length !== 4 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))) return null;
    const [version, ivText, tagText, ciphertextText] = parts;
    if (version !== ENVELOPE_VERSION) return null;
    const iv = Buffer.from(ivText, 'base64url');
    const tag = Buffer.from(tagText, 'base64url');
    const ciphertext = Buffer.from(ciphertextText, 'base64url');
    if (iv.length !== 12 || tag.length !== 16) return null;
    if (
      iv.toString('base64url') !== ivText ||
      tag.toString('base64url') !== tagText ||
      ciphertext.toString('base64url') !== ciphertextText
    ) return null;
    const decipher = createDecipheriv('aes-256-gcm', key(), iv);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    const raw = JSON.parse(plaintext) as Record<string, unknown>;
    if (
      typeof raw.refreshToken !== 'string' || !raw.refreshToken ||
      typeof raw.userId !== 'string' || !raw.userId ||
      typeof raw.state !== 'string' ||
      typeof raw.codeChallenge !== 'string' ||
      typeof raw.expiresAt !== 'number' ||
      raw.expiresAt <= now
    ) return null;
    if (parseMobileHandoffState(raw.state)?.codeChallenge !== raw.codeChallenge) return null;
    return {
      refreshToken: raw.refreshToken,
      userId: raw.userId,
      state: raw.state,
      codeChallenge: raw.codeChallenge,
      expiresAt: raw.expiresAt,
    };
  } catch {
    return null;
  }
}

export function mobileHandoffCodeHash(code: string): string {
  return createHash('sha256').update(code).digest('hex');
}

/** S256: BASE64URL(SHA-256(ASCII(verifier))). */
export function codeChallengeForVerifier(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

export function verifyMobileHandoffPkce(verifier: string, challenge: string): boolean {
  if (!isPkceVerifier(verifier)) return false;
  const expected = Buffer.from(codeChallengeForVerifier(verifier));
  const actual = Buffer.from(challenge);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
