/**
 * The Linq adapter (`IMESSAGE_PROVIDER=linq`).
 *
 * UNVERIFIED: every path, header and field below follows Linq's public v3
 * docs as read on 2026-12-04, not a live account. Confirm each in the
 * provider trial.
 *
 * Base URL IMESSAGE_API_URL, `Authorization: Bearer <IMESSAGE_PROVIDER_API_KEY>`.
 * Webhooks: `x-webhook-timestamp` (unix seconds) and `x-webhook-signature`
 * (hex HMAC-SHA256 of "<timestamp>.<raw body>" with IMESSAGE_WEBHOOK_SECRET).
 * A 5xx or a timeout is retryable; a 4xx is not.
 */
import { logger } from '../../lib/logger';
import {
  imessageSignatureValid,
  readCapped,
  type ImessageProvider,
  type InboundAttachment,
  type ParsedWebhook,
  type SendResult,
} from './provider';

const TIMEOUT_MS = 10_000;

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** The text of a message: `text`, or the joined text parts. */
function messageText(data: Record<string, unknown>): string {
  if (typeof data.text === 'string') return data.text;
  const parts = Array.isArray(data.parts) ? data.parts : [];
  return parts
    .map(obj)
    .filter((p) => p.type === 'text')
    .map((p) => str(p.value) || str(p.text))
    .join('\n');
}

function messageAttachments(data: Record<string, unknown>): InboundAttachment[] {
  const fromParts = (Array.isArray(data.parts) ? data.parts : []).map(obj).filter((p) => p.type === 'media' || p.type === 'file');
  const listed = (Array.isArray(data.attachments) ? data.attachments : []).map(obj);
  return [...fromParts, ...listed]
    .map((a) => ({
      ref: str(a.url) || str(a.download_url),
      mime: str(a.mime_type) || str(a.content_type) || 'application/octet-stream',
      filename: str(a.filename) || str(a.name) || 'attachment',
      size: typeof a.size === 'number' ? a.size : typeof a.size_bytes === 'number' ? a.size_bytes : null,
    }))
    .filter((a) => a.ref.startsWith('https://'));
}

export function createLinqImessageProvider(opts: {
  apiUrl: string;
  apiKey: string;
  secret: string;
  lineHandle: string;
}): ImessageProvider {
  const base = opts.apiUrl.replace(/\/+$/, '');
  const auth = { Authorization: `Bearer ${opts.apiKey}` };

  async function post(path: string, body: unknown): Promise<SendResult> {
    try {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return { ok: false, retryable: res.status >= 500 || res.status === 429, error: `HTTP ${res.status}` };
      }
      const json = obj(await res.json().catch(() => null));
      const id = str(json.id) || str(obj(json.data).id) || str(obj(json.message).id);
      return { ok: true, providerMessageId: id || null };
    } catch (err) {
      return { ok: false, retryable: true, error: err instanceof Error ? err.name : 'fetch failed' };
    }
  }

  async function typing(to: string, on: boolean): Promise<void> {
    const res = await post(`/typing`, { from: opts.lineHandle, to, state: on ? 'start' : 'stop' });
    if (!res.ok) logger.debug('[imessage:linq] typing failed', { error: res.error });
  }

  return {
    name: 'linq',

    verifyWebhook(req) {
      return imessageSignatureValid(
        opts.secret,
        req.header('x-webhook-timestamp'),
        req.header('x-webhook-signature'),
        req.rawBody,
        req.nowMs,
      );
    },

    parseWebhook(body): ParsedWebhook {
      const event = obj(body);
      const type = str(event.event_type) || str(event.type);
      // Receipts, typing and reactions need nothing from Kortix.
      if (type !== 'message.received') return { kind: 'ignored', reason: `event ${type || 'missing'}` };
      const data = obj(event.data);
      const message = Object.keys(obj(data.message)).length > 0 ? obj(data.message) : data;
      const providerMessageId = str(message.id) || str(message.message_id);
      const from = str(message.from) || str(obj(message.sender).handle);
      if (!providerMessageId || !from) return { kind: 'ignored', reason: 'missing message id or sender' };
      const sentAt = Date.parse(str(message.sent_at) || str(message.created_at));
      const service = str(message.service).toLowerCase();
      return {
        kind: 'message',
        message: {
          providerMessageId,
          from,
          to: str(message.to) || str(obj(message.recipient).handle) || opts.lineHandle,
          text: messageText(message),
          attachments: messageAttachments(message),
          sentAtMs: Number.isFinite(sentAt) ? sentAt : Date.now(),
          service: service === 'imessage' || service === 'sms' ? service : null,
        },
      };
    },

    sendText(to, text) {
      return post('/messages', { from: opts.lineHandle, to: [to], parts: [{ type: 'text', value: text }] });
    },

    async startTyping(to) {
      await typing(to, true).catch(() => undefined);
    },

    async stopTyping(to) {
      await typing(to, false).catch(() => undefined);
    },

    async downloadAttachment(att, maxBytes) {
      if (att.size !== null && att.size > maxBytes) throw new Error('attachment over the size limit');
      // The API key goes only to the provider's own origin; a CDN URL is fetched bare.
      const sameOrigin = new URL(att.ref).origin === new URL(base).origin;
      let res = await fetch(att.ref, {
        headers: sameOrigin ? auth : {},
        redirect: sameOrigin ? 'manual' : 'follow',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
      if (sameOrigin && location) {
        // A redirect (a signed storage URL) is followed without the key.
        await res.body?.cancel().catch(() => undefined);
        res = await fetch(new URL(location, att.ref), { signal: AbortSignal.timeout(TIMEOUT_MS) });
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        throw new Error(`attachment download HTTP ${res.status}`);
      }
      const bytes = await readCapped(res.body, maxBytes);
      const mime = (res.headers.get('content-type') ?? '').split(';')[0]?.trim();
      return { bytes, mime: att.mime !== 'application/octet-stream' ? att.mime : mime || att.mime, filename: att.filename };
    },
  };
}
