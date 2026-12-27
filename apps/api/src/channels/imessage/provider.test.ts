import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../../config';
import { imessageSenderTrusted, signImessageWebhook, type WebhookRequest } from './provider';
import { createLinqImessageProvider } from './provider-linq';
import { createLocalImessageProvider, localImessageSends, resetLocalImessageSends } from './provider-local';

const SECRET = 'test-webhook-secret';
const NOW_MS = 1_800_000_000_000;
const TS = String(NOW_MS / 1000);
const BODY = JSON.stringify({ type: 'message.received', message_id: 'm-1', from: '+15551230001', text: 'hi' });

function request(headers: Record<string, string>, rawBody = BODY, nowMs = NOW_MS): WebhookRequest {
  return { header: (name) => headers[name.toLowerCase()], rawBody, nowMs };
}

const local = createLocalImessageProvider({ secret: SECRET, outboxFile: null });
const linq = createLinqImessageProvider({
  apiUrl: 'https://provider.invalid/v3',
  apiKey: 'test-key',
  secret: SECRET,
  lineHandle: '+15550000000',
});

function localHeaders(secret = SECRET, ts = TS, body = BODY): Record<string, string> {
  return { 'x-imessage-timestamp': ts, 'x-imessage-signature': `sha256=${signImessageWebhook(secret, ts, body)}` };
}

describe('local provider: verifyWebhook', () => {
  test('a valid signature verifies', () => {
    expect(local.verifyWebhook(request(localHeaders()))).toBe(true);
  });

  test('a tampered body fails', () => {
    expect(local.verifyWebhook(request(localHeaders(), BODY.replace('hi', 'ho')))).toBe(false);
  });

  test('a signature made with another secret fails', () => {
    expect(local.verifyWebhook(request(localHeaders('other-secret')))).toBe(false);
  });

  test('a timestamp 6 minutes old fails', () => {
    const old = String(NOW_MS / 1000 - 6 * 60);
    expect(local.verifyWebhook(request(localHeaders(SECRET, old)))).toBe(false);
  });

  test('a missing header fails', () => {
    expect(local.verifyWebhook(request({ 'x-imessage-timestamp': TS }))).toBe(false);
    expect(local.verifyWebhook(request({ 'x-imessage-signature': localHeaders()['x-imessage-signature']! }))).toBe(false);
  });
});

describe('local provider: parseWebhook and downloads', () => {
  beforeEach(() => resetLocalImessageSends());

  test('a received message parses', () => {
    const parsed = local.parseWebhook({
      type: 'message.received',
      message_id: 'm-1',
      from: '+15551230001',
      to: '+15550000000',
      text: 'hello',
      service: 'imessage',
      sent_at: '2026-12-04T10:00:00.000Z',
      attachments: [{ url: 'data:text/plain;base64,aGk=', mime: 'text/plain', filename: 'a.txt' }],
    });
    expect(parsed.kind).toBe('message');
    if (parsed.kind !== 'message') return;
    expect(parsed.message).toMatchObject({
      providerMessageId: 'm-1',
      from: '+15551230001',
      to: '+15550000000',
      text: 'hello',
      service: 'imessage',
      sentAtMs: Date.parse('2026-12-04T10:00:00.000Z'),
    });
    expect(parsed.message.attachments).toEqual([
      { ref: 'data:text/plain;base64,aGk=', mime: 'text/plain', filename: 'a.txt', size: null },
    ]);
  });

  test('another event type is ignored', () => {
    expect(local.parseWebhook({ type: 'message.delivered', message_id: 'm-1' }).kind).toBe('ignored');
  });

  test('a data URL within maxBytes downloads; over it throws; another scheme throws', async () => {
    const att = { ref: 'data:text/plain;base64,aGVsbG8=', mime: 'text/plain', filename: 'a.txt', size: null };
    const file = await local.downloadAttachment(att, 5);
    expect(new TextDecoder().decode(file.bytes)).toBe('hello');
    expect(file).toMatchObject({ mime: 'text/plain', filename: 'a.txt' });
    await expect(local.downloadAttachment(att, 4)).rejects.toThrow();
    await expect(local.downloadAttachment({ ...att, ref: 'https://example.invalid/a.txt' }, 100)).rejects.toThrow();
  });

  test('sends are recorded, not sent', async () => {
    const result = await local.sendText('+15551230001', 'answer');
    expect(result.ok).toBe(true);
    expect(localImessageSends().map((s) => [s.kind, s.to, s.text])).toEqual([['text', '+15551230001', 'answer']]);
  });
});

describe('linq provider: verifyWebhook', () => {
  const headers = (secret = SECRET) => ({
    'x-webhook-timestamp': TS,
    'x-webhook-signature': signImessageWebhook(secret, TS, BODY),
  });

  test('a valid signature verifies', () => {
    expect(linq.verifyWebhook(request(headers()))).toBe(true);
  });

  test('a tampered body fails', () => {
    expect(linq.verifyWebhook(request(headers(), `${BODY} `))).toBe(false);
  });

  test('a signature made with another secret fails', () => {
    expect(linq.verifyWebhook(request(headers('other-secret')))).toBe(false);
  });
});

describe('imessageSenderTrusted: only an iMessage is acted on', () => {
  test('an iMessage is trusted', () => {
    expect(imessageSenderTrusted({ service: 'imessage' })).toBe(true);
  });

  test('an SMS is not: its sender number can be spoofed', () => {
    expect(imessageSenderTrusted({ service: 'sms' })).toBe(false);
  });

  test('a message whose service the provider did not name is not', () => {
    expect(imessageSenderTrusted({ service: null })).toBe(false);
    const parsed = local.parseWebhook({ type: 'message.received', message_id: 'm-2', from: '+15551230001', text: 'hi' });
    expect(parsed.kind === 'message' && imessageSenderTrusted(parsed.message)).toBe(false);
  });
});

describe('linq provider: sendText response and error mapping', () => {
  const realFetch = globalThis.fetch;

  async function withFetch(
    impl: (url: string | URL | Request, init?: RequestInit) => Promise<Response>,
    run: () => Promise<void>,
  ): Promise<void> {
    globalThis.fetch = Object.assign(mock(impl), { preconnect: realFetch.preconnect });
    try {
      await run();
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  test('a 2xx response maps the id and sends the text part', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    await withFetch(
      async (url, init) => {
        calls.push({ url: String(url), init });
        return new Response(JSON.stringify({ id: 'msg-1' }), { status: 200 });
      },
      async () => {
        const result = await linq.sendText('+15551230001', 'answer');
        expect(result).toEqual({ ok: true, providerMessageId: 'msg-1' });
        const [call] = calls;
        expect(call?.url).toBe('https://provider.invalid/v3/messages');
        expect(JSON.parse(String(call?.init?.body))).toEqual({
          from: '+15550000000',
          to: ['+15551230001'],
          parts: [{ type: 'text', value: 'answer' }],
        });
      },
    );
  });

  test('a 5xx and a 429 are retryable; a 4xx is not', async () => {
    for (const [status, retryable] of [[500, true], [429, true], [400, false]] as const) {
      await withFetch(
        async () => new Response('nope', { status }),
        async () => {
          expect(await linq.sendText('+15551230001', 'answer')).toEqual({
            ok: false,
            retryable,
            error: `HTTP ${status}`,
          });
        },
      );
    }
  });

  test('a network failure is retryable', async () => {
    await withFetch(
      async () => {
        throw new TypeError('offline');
      },
      async () => {
        expect(await linq.sendText('+15551230001', 'answer')).toEqual({
          ok: false,
          retryable: true,
          error: 'TypeError',
        });
      },
    );
  });
});

describe('imessageProvider: configured adapter selection and memoization', () => {
  let caseId = 0;
  const keys = [
    'IMESSAGE_PROVIDER',
    'INTERNAL_KORTIX_ENV',
    'IMESSAGE_WEBHOOK_SECRET',
    'IMESSAGE_LINE_HANDLE',
    'IMESSAGE_PROVIDER_API_KEY',
  ] as const;
  const saved = keys.map((key) => [key, config[key]] as const);
  afterEach(() => {
    for (const [key, value] of saved) Object.assign(config, { [key]: value });
  });

  function setConfig(values: Partial<Record<(typeof keys)[number], string>>): void {
    Object.assign(config, values);
  }

  async function freshProvider(): Promise<typeof import('./provider-config')> {
    caseId += 1;
    // These characterization tests pin the factory before and after it moved
    // out of provider.ts into provider-config.ts.
    const module = existsSync(join(import.meta.dir, 'provider-config.ts')) ? './provider-config' : './provider';
    return import(`${module}?case=${caseId}`);
  }

  test('selects the local adapter and memoizes it', async () => {
    setConfig({
      IMESSAGE_PROVIDER: 'local',
      INTERNAL_KORTIX_ENV: 'dev',
      IMESSAGE_WEBHOOK_SECRET: 'secret',
      IMESSAGE_LINE_HANDLE: '+15550000000',
    });
    const mod = await freshProvider();
    const first = mod.imessageProvider();
    expect(first?.name).toBe('local');
    setConfig({ IMESSAGE_PROVIDER: 'linq' });
    expect(mod.imessageProvider()).toBe(first);
  });

  test('selects the Linq adapter when configured', async () => {
    setConfig({
      IMESSAGE_PROVIDER: 'linq',
      IMESSAGE_WEBHOOK_SECRET: 'secret',
      IMESSAGE_LINE_HANDLE: '+15550000000',
      IMESSAGE_PROVIDER_API_KEY: 'key',
    });
    const mod = await freshProvider();
    expect(mod.imessageProvider()?.name).toBe('linq');
  });

  test('answers null while unconfigured and memoizes null', async () => {
    setConfig({
      IMESSAGE_PROVIDER: '',
      IMESSAGE_WEBHOOK_SECRET: '',
      IMESSAGE_LINE_HANDLE: '',
    });
    const mod = await freshProvider();
    expect(mod.imessageProvider()).toBeNull();
    setConfig({
      IMESSAGE_PROVIDER: 'linq',
      IMESSAGE_WEBHOOK_SECRET: 'secret',
      IMESSAGE_LINE_HANDLE: '+15550000000',
      IMESSAGE_PROVIDER_API_KEY: 'key',
    });
    expect(mod.imessageProvider()).toBeNull();
  });
});
