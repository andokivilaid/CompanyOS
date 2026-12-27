/**
 * The local iMessage provider (`IMESSAGE_PROVIDER=local`): a dev-only fake for
 * the hosted line. Never configured in prod (`imessageConfigured()`).
 *
 * Inbound: anyone holding IMESSAGE_WEBHOOK_SECRET posts a signed webhook to
 * `POST /v1/webhooks/imessage`:
 *
 *   x-imessage-timestamp: <unix seconds>
 *   x-imessage-signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<raw body>">
 *
 *   { "type": "message.received", "message_id": "m-1", "from": "+15551230001",
 *     "to": "<line handle>", "text": "hello", "service": "imessage",
 *     "sent_at": "<ISO>",
 *     "attachments": [{ "url": "data:<mime>;base64,…", "mime": "…", "filename": "…" }] }
 *
 * Any other `type` is ignored. Attachments are `data:` URLs only. A message
 * without `"service": "imessage"` is ignored too (`imessageSenderTrusted`).
 *
 * Outbound: nothing leaves the process. Each send is kept in a bounded list
 * (`localImessageSends()`, for tests), logged without its text, and, when
 * IMESSAGE_LOCAL_OUTBOX_FILE is set, appended with its text as one JSON line.
 */
import { appendFile } from 'node:fs/promises';
import { logger } from '../../lib/logger';
import { hashHandleForLog } from '../../shared/imessage-pairing';
import {
  imessageSignatureValid,
  type ImessageProvider,
  type InboundAttachment,
  type ParsedWebhook,
  type SendResult,
} from './provider';

export interface LocalSend {
  at: string;
  kind: 'text' | 'typing_start' | 'typing_stop';
  to: string;
  text?: string;
}

const SENDS_MAX = 200;
// replica-local: dev-only record of the local provider's sends; lost on restart by design.
const sends: LocalSend[] = [];

export function localImessageSends(): readonly LocalSend[] {
  return sends;
}

export function resetLocalImessageSends(): void {
  sends.length = 0;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** Decode a `data:<mime>;base64,<data>` URL. Throws for any other scheme. */
function decodeDataUrl(ref: string): { bytes: Uint8Array; mime: string } {
  const match = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(ref);
  if (!match) throw new Error('local provider reads data: URLs only');
  const [, mime, base64, data] = match;
  const bytes = base64 ? Buffer.from(data ?? '', 'base64') : Buffer.from(decodeURIComponent(data ?? ''), 'utf8');
  return { bytes: new Uint8Array(bytes), mime: mime || 'application/octet-stream' };
}

export function createLocalImessageProvider(opts: { secret: string; outboxFile: string | null }): ImessageProvider {
  async function record(send: Omit<LocalSend, 'at'>): Promise<void> {
    const entry: LocalSend = { at: new Date().toISOString(), ...send };
    sends.push(entry);
    if (sends.length > SENDS_MAX) sends.splice(0, sends.length - SENDS_MAX);
    logger.info('[imessage:local] send', {
      kind: send.kind,
      to_hash: hashHandleForLog(send.to),
      chars: send.text?.length ?? 0,
    });
    if (opts.outboxFile) {
      await appendFile(opts.outboxFile, `${JSON.stringify(entry)}\n`).catch((err: unknown) => {
        logger.warn('[imessage:local] outbox append failed', { error: err instanceof Error ? err.message : String(err) });
      });
    }
  }

  return {
    name: 'local',

    verifyWebhook(req) {
      return imessageSignatureValid(
        opts.secret,
        req.header('x-imessage-timestamp'),
        req.header('x-imessage-signature'),
        req.rawBody,
        req.nowMs,
      );
    },

    parseWebhook(body): ParsedWebhook {
      const event = (body ?? {}) as Record<string, unknown>;
      if (event.type !== 'message.received') return { kind: 'ignored', reason: `type ${str(event.type) || 'missing'}` };
      const providerMessageId = str(event.message_id);
      const from = str(event.from);
      if (!providerMessageId || !from) return { kind: 'ignored', reason: 'missing message_id or from' };
      const sentAt = Date.parse(str(event.sent_at));
      const attachments: InboundAttachment[] = (Array.isArray(event.attachments) ? event.attachments : [])
        .filter((a): a is Record<string, unknown> => Boolean(a) && typeof a === 'object')
        .map((a) => ({
          ref: str(a.url),
          mime: str(a.mime) || 'application/octet-stream',
          filename: str(a.filename) || 'attachment',
          size: typeof a.size === 'number' ? a.size : null,
        }))
        .filter((a) => a.ref);
      const service = event.service === 'imessage' || event.service === 'sms' ? event.service : null;
      return {
        kind: 'message',
        message: {
          providerMessageId,
          from,
          to: str(event.to),
          text: str(event.text),
          attachments,
          sentAtMs: Number.isFinite(sentAt) ? sentAt : Date.now(),
          service,
        },
      };
    },

    async sendText(to, text): Promise<SendResult> {
      await record({ kind: 'text', to, text });
      return { ok: true, providerMessageId: null };
    },

    async startTyping(to) {
      await record({ kind: 'typing_start', to }).catch(() => undefined);
    },

    async stopTyping(to) {
      await record({ kind: 'typing_stop', to }).catch(() => undefined);
    },

    async downloadAttachment(att, maxBytes) {
      const { bytes, mime } = decodeDataUrl(att.ref);
      if (bytes.byteLength > maxBytes) throw new Error('attachment over the size limit');
      return { bytes, mime: att.mime || mime, filename: att.filename };
    },
  };
}
