import { createRoute, z } from '@hono/zod-openapi';
import { imessageLineId, config } from '../../config';
import { logger } from '../../lib/logger';
import { errors, json, makeOpenApiApp } from '../../openapi';
import { bindIntegrationPrincipal } from '../../shared/audit-scope';
import { normalizeImessageHandle } from '../../shared/imessage-pairing';
import { enqueueJob } from '../../shared/job-queue';
// Imported for their side effects too: the inbound and outbound job handlers
// and the turn-answer listener register at import.
import { IMESSAGE_INBOUND_QUEUE } from './inbound';
import './outbound';
import { imessageSenderTrusted } from './provider';
import { imessageProvider } from './provider-config';

export const imessageWebhookApp = makeOpenApiApp();

/** A provider webhook is a few KB; this bounds what an unsigned caller makes us buffer. */
const WEBHOOK_MAX_BYTES = 1024 * 1024;

/**
 * The hosted iMessage provider's webhook for the one Kortix line (Bots over
 * iMessage, flag `kortix_v2_ux`). Verified by the provider's HMAC
 * signature, then stored as one durable job per message
 * (`imessage.inbound`, key `<line>:<provider message id>`): a provider retry
 * of the same message answers `duplicate: true` and does nothing. The flag is
 * per workspace, so the job checks it per text (`imessageBotGate`).
 */
export function registerImessageWebhookRoutes(): void {
  imessageWebhookApp.openapi(
    createRoute({
      method: 'post',
      path: '/',
      operationId: 'webhooks.imessage.receive',
      'x-kortix-action': 'none',
      'x-kortix-exposure': 'internal',
      tags: ['channels'],
      summary: 'Hosted iMessage provider webhook (HMAC verified)',
      request: { body: { content: { 'application/json': { schema: z.any() } } } },
      responses: {
        200: json(
          z.object({
            ok: z.boolean(),
            duplicate: z.boolean().optional().describe('True when this message was already accepted: a provider retry.'),
            ignored: z
              .boolean()
              .optional()
              .describe('True when the event needs nothing from Kortix: a receipt, a typing event, an SMS, or another line.'),
          }),
          'Accepted',
        ),
        ...errors(400, 401, 404, 413, 500),
      },
    }),
    async (c) => {
      const provider = imessageProvider();
      if (!provider) return c.json({ error: 'Not configured' }, 404);
      const rawBody = await c.req.text();
      if (Buffer.byteLength(rawBody) > WEBHOOK_MAX_BYTES) return c.json({ error: 'Payload too large' }, 413);
      if (!provider.verifyWebhook({ header: (name) => c.req.header(name), rawBody, nowMs: Date.now() })) {
        logger.warn('[imessage] webhook signature rejected');
        return c.json({ error: 'Invalid signature' }, 401);
      }
      bindIntegrationPrincipal('imessage');

      let body: unknown;
      try {
        body = JSON.parse(rawBody);
      } catch {
        return c.json({ error: 'Invalid JSON' }, 400);
      }
      const parsed = provider.parseWebhook(body);
      if (parsed.kind === 'ignored') return c.json({ ok: true, ignored: true }, 200);
      const message = parsed.message;
      // SMS (or an unnamed service) is never acted on: its sender can be spoofed (provider.ts).
      if (!imessageSenderTrusted(message)) return c.json({ ok: true, ignored: true }, 200);
      const lineHandle = normalizeImessageHandle(config.IMESSAGE_LINE_HANDLE);
      if (message.to && normalizeImessageHandle(message.to) !== lineHandle) return c.json({ ok: true, ignored: true }, 200);

      const line = imessageLineId();
      const sender = normalizeImessageHandle(message.from) ?? message.from;
      const inserted = await enqueueJob(
        IMESSAGE_INBOUND_QUEUE,
        `${line}:${message.providerMessageId}`.slice(0, 300),
        { message },
        { maxAttempts: 5, order: { key: `imessage:${line}:${sender}`, seq: message.sentAtMs } },
      );
      return c.json({ ok: true, ...(inserted ? {} : { duplicate: true }) }, 200);
    },
  );
}
