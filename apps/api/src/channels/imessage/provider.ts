/**
 * The hosted iMessage provider behind the Kortix line (Bots over iMessage,
 * flag `kortix_v2_ux`). One interface, two adapters:
 *
 *   linq   provider-linq.ts   a hosted iMessage provider (UNVERIFIED shapes)
 *   local  provider-local.ts  a dev-only fake: signed webhooks, recorded sends
 *
 * The rest of the channel (routes.ts, inbound.ts, outbound.ts) talks only to
 * this interface. `imessageProvider()` (provider-config.ts) answers null while
 * the line is not configured (`imessageConfigured()` in config.ts).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export interface InboundAttachment {
  /** The provider's reference: a URL (linq) or a data: URL (local). Never sent back out. */
  ref: string;
  mime: string;
  filename: string;
  size: number | null;
}

export interface InboundImessage {
  providerMessageId: string;
  /** The raw sender, as the provider wrote it. */
  from: string;
  /** The line the text went to. */
  to: string;
  text: string;
  attachments: InboundAttachment[];
  sentAtMs: number;
  service: 'imessage' | 'sms' | null;
}

/**
 * Whether the line may act on this message: only an iMessage. Apple
 * authenticates an iMessage sender; an SMS sender number can be spoofed, and
 * every pairing trusts "this handle is the paired person". A message whose
 * service the provider did not name is not trusted either.
 */
export function imessageSenderTrusted(message: Pick<InboundImessage, 'service'>): boolean {
  return message.service === 'imessage';
}

export type ParsedWebhook = { kind: 'message'; message: InboundImessage } | { kind: 'ignored'; reason: string };
export type SendResult = { ok: true; providerMessageId: string | null } | { ok: false; retryable: boolean; error: string };
export interface WebhookRequest {
  header(name: string): string | undefined;
  rawBody: string;
  nowMs: number;
}
export interface ImessageProvider {
  readonly name: 'linq' | 'local';
  /** HMAC-SHA256 of `<timestamp>.<raw body>`, timestamp within ±5 min, compared in constant time. */
  verifyWebhook(req: WebhookRequest): boolean;
  parseWebhook(body: unknown): ParsedWebhook;
  sendText(to: string, text: string): Promise<SendResult>;
  /** Best effort; never throws. */
  startTyping(to: string): Promise<void>;
  /** Best effort; never throws. */
  stopTyping(to: string): Promise<void>;
  /** Throws when the file is over `maxBytes` or cannot be read. */
  downloadAttachment(att: InboundAttachment, maxBytes: number): Promise<{ bytes: Uint8Array; mime: string; filename: string }>;
}

/** Files per inbound message, in total. Matches CHANNEL_FILES_MAX_BYTES. */
export const IMESSAGE_FILES_MAX_BYTES = 8 * 1024 * 1024;

/** A webhook signed further than this from now is refused: a replay. */
const SIGNATURE_WINDOW_MS = 5 * 60_000;

/** Hex HMAC-SHA256 of `${timestamp}.${rawBody}`: the scheme both adapters verify. */
export function signImessageWebhook(secret: string, timestamp: string, rawBody: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
}

/**
 * Verify a signed webhook: `timestamp` is unix seconds within ±5 min of
 * `nowMs`, `signature` is the hex HMAC, with or without a `sha256=` prefix.
 */
export function imessageSignatureValid(
  secret: string,
  timestamp: string | undefined,
  signature: string | undefined,
  rawBody: string,
  nowMs: number,
): boolean {
  if (!secret || !timestamp || !signature || !/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(nowMs - Number(timestamp) * 1000) > SIGNATURE_WINDOW_MS) return false;
  const presented = signature.trim().replace(/^sha256=/i, '').toLowerCase();
  const a = Buffer.from(presented);
  const b = Buffer.from(signImessageWebhook(secret, timestamp, rawBody));
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Read a response body into bytes, refusing more than `maxBytes` without buffering past it. */
export async function readCapped(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<Uint8Array> {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error('attachment over the size limit');
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}
