import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import { startEmbeddedSignupTrial } from './billing';
import { streamOnboardingDraft, suggestOnboardingJobs } from './onboarding-chat';

const realFetch = globalThis.fetch;
let calls: { url: string; body: unknown }[] = [];
let respond: () => Response = () => Response.json({});

beforeEach(() => {
  configureKortix({ backendUrl: 'http://api.test/v1', getToken: async () => 'token' });
  calls = [];
  globalThis.fetch = mock(async (url: unknown, init: RequestInit = {}) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
    return respond();
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** An SSE body cut into 5-byte chunks, so a frame and a character break anywhere. */
const sse = (...frames: unknown[]) => {
  const bytes = new TextEncoder().encode(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(''));
  return new Response(
    new ReadableStream({
      start(controller) {
        for (let at = 0; at < bytes.length; at += 5) controller.enqueue(bytes.slice(at, at + 5));
        controller.close();
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  );
};

test('suggestOnboardingJobs posts the answers and returns the company and the jobs', async () => {
  const answer = { company: null, jobs: ['Compare three CRMs'] };
  respond = () => Response.json(answer);
  expect(await suggestOnboardingJobs('p1', { audience: 'personal', work: 'Sales', locale: 'de' })).toEqual(answer);
  expect(calls[0]!.url).toEndWith('/workspaces/p1/onboarding/suggest');
  expect(calls[0]!.body).toEqual({ audience: 'personal', work: 'Sales', locale: 'de' });
});

describe('streamOnboardingDraft', () => {
  test('reports phases and the text so far, and resolves with the whole text', async () => {
    respond = () => sse({ type: 'phase', phase: 'searching' }, { type: 'phase', phase: 'writing' }, { type: 'text', text: '# Prüf' }, { type: 'text', text: 'ung 日本' }, { type: 'done' });
    const seen: unknown[] = [];
    const text = await streamOnboardingDraft('p1', { job: 'Check it' }, (event) => seen.push(event));
    expect(text).toBe('# Prüfung 日本');
    expect(seen).toEqual([
      { phase: 'searching', text: '' },
      { phase: 'writing', text: '' },
      { phase: 'writing', text: '# Prüf' },
      { phase: 'writing', text: '# Prüfung 日本' },
    ]);
    expect(calls[0]!.url).toEndWith('/workspaces/p1/onboarding/draft');
  });

  test('rejects on an error frame, on a stream that ends early, and on a refusal with its code', async () => {
    respond = () => sse({ type: 'text', text: 'a' }, { type: 'error', error: 'no draft' });
    await expect(streamOnboardingDraft('p1', { job: 'x' }, () => {})).rejects.toThrow('no draft');
    respond = () => sse({ type: 'text', text: 'a' });
    await expect(streamOnboardingDraft('p1', { job: 'x' }, () => {})).rejects.toThrow();
    respond = () => Response.json({ error: 'used up', code: 'onboarding_chat_limit' }, { status: 429 });
    await expect(streamOnboardingDraft('p1', { job: 'x' }, () => {})).rejects.toMatchObject({ status: 429, code: 'onboarding_chat_limit' });
  });

  test('an abort stops the reading and rejects', async () => {
    let cancelled = false;
    respond = () => new Response(new ReadableStream({ cancel: () => void (cancelled = true) }));
    const stop = new AbortController();
    const running = streamOnboardingDraft('p1', { job: 'x' }, () => {}, { signal: stop.signal });
    await new Promise((resolve) => setTimeout(resolve, 5));
    stop.abort();
    await expect(running).rejects.toThrow();
    expect(cancelled).toBe(true);
  });
});

test('startEmbeddedSignupTrial asks for a card form in the page; a server that only knows the hosted page is unavailable', async () => {
  respond = () => Response.json({ status: 'checkout_created', client_secret: 'cs_1_secret' });
  const params = { accountId: 'acc-1', returnUrl: 'https://example.com/w/p1?signup_trial=acc-1', locale: 'de' };
  expect(await startEmbeddedSignupTrial(params)).toEqual({ status: 'checkout_created', client_secret: 'cs_1_secret' });
  expect(calls[0]!.body).toEqual({ account_id: 'acc-1', success_url: params.returnUrl, cancel_url: params.returnUrl, locale: 'de', embedded: true });
  respond = () => Response.json({ status: 'checkout_created', checkout_url: 'https://checkout.example.test/t' });
  expect(await startEmbeddedSignupTrial(params)).toEqual({ status: 'unavailable' });
});
