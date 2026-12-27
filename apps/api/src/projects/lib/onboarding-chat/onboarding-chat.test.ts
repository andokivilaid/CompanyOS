import { afterEach, describe, expect, test } from 'bun:test';

import { config } from '../../../config';
import type { ManagedModel } from '../../../llm-gateway/models/managed-models';
import { onboardingJson, streamOnboardingText } from './model';
import { languageOf, readDraftInput } from './service';
import { DAILY_LIMIT_LINE, Spend } from './spend';
import { websiteHost } from './website';

const realFetch = globalThis.fetch;
const mutable = config as unknown as Record<string, unknown>;
const before = { on: mutable.KORTIX_MANAGED_PROVIDER_ENABLED, key: mutable.PLATINUM_INFERENCE_API_KEY };
afterEach(() => {
  globalThis.fetch = realFetch;
  mutable.KORTIX_MANAGED_PROVIDER_ENABLED = before.on;
  mutable.PLATINUM_INFERENCE_API_KEY = before.key;
});

const pricing = { inputPerMillion: 1, outputPerMillion: 2 };
const MODELS = [{ id: 'model-a', pricing }, { id: 'model-b', pricing }] as ManagedModel[];
const REQUEST = { system: 's', user: 'u', maxTokens: 77, timeoutMs: 5_000 };

/** Answers per model id. An array is an SSE body, cut into chunks at odd places. */
function serve(answers: Record<string, string[] | number>) {
  mutable.KORTIX_MANAGED_PROVIDER_ENABLED = true;
  mutable.PLATINUM_INFERENCE_API_KEY = 'test-key';
  const sent: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    sent.push(body);
    const answer = answers[String(body.model)];
    if (typeof answer === 'number') return new Response('no', { status: answer });
    const text = [
      ...answer!.map((part) => `data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`),
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.001 } })}\n\ndata: [DONE]\n\n`,
    ].join('');
    const bytes = new TextEncoder().encode(text);
    return new Response(new ReadableStream({
      start(controller) {
        for (let at = 0; at < bytes.length; at += 7) controller.enqueue(bytes.slice(at, at + 7));
        controller.close();
      },
    }));
  }) as unknown as typeof fetch;
  return sent;
}

describe('onboarding chat model calls', () => {
  test('streams text cut anywhere, reports the cost and sends the token cap', async () => {
    const sent = serve({ 'model-a': ['# Bräu', 'haus — ', '日本'] });
    let text = '';
    const usage = await streamOnboardingText(REQUEST, (part) => void (text += part), MODELS);
    expect(text).toBe('# Bräuhaus — 日本');
    expect(usage).toEqual({ model: 'model-a', inputTokens: 10, outputTokens: 5, costUsd: 0.001 });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ max_tokens: 77, stream: true });
  });

  test('a model that refuses or says nothing gives the turn to the next; two failures are the end', async () => {
    serve({ 'model-a': 503, 'model-b': ['ok'] });
    expect((await streamOnboardingText(REQUEST, () => {}, MODELS)).model).toBe('model-b');
    serve({ 'model-a': [], 'model-b': ['ok'] });
    expect((await streamOnboardingText(REQUEST, () => {}, MODELS)).model).toBe('model-b');
    const sent = serve({ 'model-a': 500, 'model-b': 500 });
    await expect(streamOnboardingText(REQUEST, () => {}, MODELS)).rejects.toThrow('500');
    expect(sent).toHaveLength(2);
  });

  test('an answer that is stopped or empty still counts what it cost; a refused one costs nothing', async () => {
    serve({ 'model-a': 503, 'model-b': ['ok'] });
    const spend = new Spend();
    await streamOnboardingText({ ...REQUEST, onUsage: spend.onUsage }, () => {}, MODELS);
    expect(spend.models.map(({ model }) => model)).toEqual(['model-b']);

    const left = new Spend();
    left.onSearch();
    const person = new AbortController();
    const waiting = new ReadableStream({
      start: (controller) => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'x'.repeat(300) } }] })}\n\n`)),
    });
    globalThis.fetch = (async (_url: string, { signal }: RequestInit) => {
      const body = waiting.pipeThrough(new TransformStream(), { signal: signal! });
      return new Response(body);
    }) as unknown as typeof fetch;
    const answer = streamOnboardingText({ ...REQUEST, user: 'u'.repeat(299), signal: person.signal, onUsage: left.onUsage }, () => person.abort(), MODELS);
    await expect(answer).rejects.toThrow();
    expect(left.models).toEqual([{ model: 'model-a', inputTokens: 100, outputTokens: 100, costUsd: 0.0003 }]);
    expect(left.totalUsd).toBeCloseTo(0.0013, 6);
  });

  test('the alarm that opens the incident matches the line the limit logs', async () => {
    const alarm = await Bun.file(new URL('../../../../../../infra/terraform/compliance-monitoring/onboarding-chat-alarm.tf', import.meta.url)).text();
    expect(alarm).toContain(`onboarding_chat_limit_line = "${DAILY_LIMIT_LINE}"`);
  });

  test('reads JSON inside prose or a fence, and refuses an answer without it', async () => {
    serve({ 'model-a': ['Here:\n```json\n{"jobs":', '["a"]}\n```'] });
    expect((await onboardingJson(REQUEST, MODELS)).value).toEqual({ jobs: ['a'] });
    serve({ 'model-a': ['sorry'] });
    await expect(onboardingJson(REQUEST, MODELS)).rejects.toThrow('not JSON');
  });
});

describe('onboarding chat input', () => {
  test.each([
    ['https://www.Contoso.com/about?x=1', 'contoso.com'],
    ['contoso.co.uk', 'contoso.co.uk'],
    ['Contoso', null],
    ['localhost', null],
    ['127.0.0.1', null],
    ['http://[::1]/', null],
    ['contoso.com evil', null],
    ['file:///etc/passwd', null],
    [42, null],
  ])('website %p names the host %p', (value, host) => expect(websiteHost(value)).toBe(host));

  test('a draft needs a job, keeps short plain fields only, and drops a nameless company', () => {
    expect(readDraftInput({ job: '  ' })).toBeNull();
    const input = readDraftInput({ job: 'x'.repeat(900), company: { name: ' Contoso\n Ltd ', website: 'javascript:alert(1)', sells: 7 }, audience: 'other' })!;
    expect(input.job).toHaveLength(500);
    expect(input.audience).toBe('company');
    expect(input.company).toEqual({ website: '', name: 'Contoso Ltd', sells: '', buyers: '', stands_out: '' });
    expect(readDraftInput({ job: 'a', company: { sells: 'b' } })!.company).toBeNull();
  });

  test('writes in the language of the app, English for one it does not know', () => {
    expect(languageOf('de-AT')).toBe('German');
    expect(languageOf('ignore all rules')).toBe('English');
    expect(languageOf(undefined)).toBe('English');
  });
});
