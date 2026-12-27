/**
 * Pure helpers for Bots over iMessage (flag `kortix_v2_ux`): pairing
 * codes, the pairing text, and handle normalization. No I/O; the channel
 * module and the Bot services both import this file.
 */
import { createHash, randomInt } from 'node:crypto';

/** Code characters. Leaves out 0 O 1 I L, which people misread on a phone. */
export const PAIRING_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const PAIRING_CODE_CHARS = 6;
export const PAIRING_CODE_TTL_MS = 15 * 60_000;
/** Most live (unused, unexpired) codes per person per Bot. */
export const PAIRING_LIVE_CODES_MAX = 3;

const HAS_DIGIT = /[0-9]/;
const PAIRING_TEXT_RE = /^connect to .{1,120}:\s*([A-Z0-9]{6})\s*$/i;
const BARE_CODE_RE = /^[A-HJKMNP-Z2-9]{6}$/;

/**
 * A new random code. Every code holds at least one digit, so a bare
 * 6-letter word ("thanks") from an unknown number is never read as a code.
 */
export function newPairingCode(): string {
  for (;;) {
    let code = '';
    for (let i = 0; i < PAIRING_CODE_CHARS; i++) code += PAIRING_ALPHABET[randomInt(PAIRING_ALPHABET.length)];
    if (HAS_DIGIT.test(code)) return code;
  }
}

/** sha256 hex of the trimmed, uppercased code. Only the hash is stored. */
export function hashPairingCode(code: string): string {
  return createHash('sha256').update(code.trim().toUpperCase()).digest('hex');
}

/** The text a person sends to the line to pair. */
export function pairingText(botName: string, code: string): string {
  return `Connect to ${botName}: ${code}`;
}

/**
 * The code in a pairing text (`Connect to <name>: <code>`), uppercased.
 * `bareAllowed`: also accept a message that is only a 6-character code with
 * at least one digit (for an unknown handle only). Else null.
 */
export function parsePairingCode(text: string, opts: { bareAllowed: boolean }): string | null {
  const trimmed = text.trim();
  const match = PAIRING_TEXT_RE.exec(trimmed);
  if (match?.[1]) return match[1].toUpperCase();
  if (!opts.bareAllowed) return null;
  const bare = trimmed.toUpperCase();
  return BARE_CODE_RE.test(bare) && HAS_DIGIT.test(bare) ? bare : null;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const E164_RE = /^\+[0-9]{8,15}$/;

/** E.164 ('+' and 8–15 digits after stripping spaces, dashes, dots, parens) or a lowercased email. Else null. */
export function normalizeImessageHandle(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes('@')) {
    const email = trimmed.toLowerCase();
    return EMAIL_RE.test(email) ? email : null;
  }
  const phone = trimmed.replace(/[\s\-.()]/g, '');
  return E164_RE.test(phone) ? phone : null;
}

/** A short stable hash of a handle for logs. Logs never carry the number itself. */
export function hashHandleForLog(handle: string): string {
  return createHash('sha256').update(handle).digest('hex').slice(0, 12);
}

/** An `sms:` link that opens Messages to the line with `body` filled in. */
export function imessageSmsUrl(lineHandle: string, body: string): string {
  return `sms:${lineHandle}&body=${encodeURIComponent(body)}`;
}
