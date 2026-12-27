import { describe, expect, test } from 'bun:test';

import { createGateway } from './create-gateway';
import type { GatewayHooks, ModelCatalog, UpstreamDescriptor } from './domain';
import type { FetchImpl } from './http';

// Piece B: the Anthropic Messages ingress (`gateway.messages`) must run
// through the SAME pipeline as `gateway.chatCompletions` — these tests drive
// it end to end (translate in -> pipeline -> translate out) rather than just
// the pure translation functions covered by ingress/anthropic-messages.test.ts.

const principal = { userId: 'u1', accountId: 'a1', projectId: 'p1', keyId: 'k1' };

const managed: UpstreamDescriptor = {
  provider: 'openrouter',
  kind: 'openai-compat',
  baseUrl: 'https://up.test/v1',
  apiKey: 'sk',
  billingMode: 'credits',
  markup: 1,
};

function makeHooks(over: Partial<GatewayHooks> = {}): GatewayHooks {
  return {
    authenticate: async (token) => (token === 'good' ? principal : null),
    resolveUpstream: async () => [managed],
    assertBillingActive: async () => {},
    recordUsage: async () => {},
    recordTrace: async () => {},
    ...over,
  };
}

describe('gateway.messages (Anthropic Messages ingress)', () => {
  test('400 on invalid JSON, in the Anthropic error envelope', async () => {
    const res = await createGateway(makeHooks()).messages({
      authorization: 'Bearer good',
      rawBody: 'not json',
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { type: string; error: { type: string } };
    expect(body.type).toBe('error');
    expect(body.error.type).toBe('invalid_request_error');
  });

  test('non-streaming: translates an Anthropic request through the SAME pipeline as chatCompletions and back to an Anthropic message', async () => {
    let seenBody: Record<string, unknown> = {};
    const fetchImpl: FetchImpl = async (_url, init) => {
      seenBody = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-1',
          model: 'anthropic/claude-sonnet-4-6',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'hi there' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 2 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const res = await createGateway(makeHooks(), { fetchImpl }).messages({
      authorization: 'Bearer good',
      rawBody: JSON.stringify({
        model: 'anthropic/claude-sonnet-4-6',
        system: 'be nice',
        max_tokens: 32,
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });

    // Pipeline dispatched an OpenAI chat.completions body upstream, not an
    // Anthropic-shaped one — the translation happens only at the edges.
    expect(seenBody.messages).toEqual([
      { role: 'system', content: 'be nice' },
      { role: 'user', content: 'hello' },
    ]);

    expect(res.status).toBe(200);
    // KRTX-3369: the Anthropic envelope keeps the chat answer's model names.
    expect(res.headers.get('x-kortix-model')).toBe('anthropic/claude-sonnet-4-6');
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      type: 'message',
      role: 'assistant',
      model: 'anthropic/claude-sonnet-4-6',
      content: [{ type: 'text', text: 'hi there' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 10, output_tokens: 2 },
    });
  });

  test('a fallback answer keeps the model and fallback headers on the Anthropic envelope', async () => {
    const primaryUpstream: UpstreamDescriptor = { ...managed, provider: 'provider-a', baseUrl: 'https://primary.test/v1' };
    const fallbackUpstream: UpstreamDescriptor = { ...managed, provider: 'provider-b', baseUrl: 'https://fallback.test/v1' };
    let calls = 0;
    const fetchImpl: FetchImpl = async (url) => {
      calls += 1;
      if (String(url).startsWith(primaryUpstream.baseUrl)) return new Response('down', { status: 503 });
      return new Response(JSON.stringify({
        id: 'chatcmpl-1',
        model: 'fallback-model',
        choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const res = await createGateway(makeHooks({
      resolveRoute: async () => ({
        policyId: 'project:default',
        primaryModel: 'primary-model',
        fallbackModels: ['fallback-model'],
        fallbackOn: 'any-error',
      }),
      resolveUpstream: async (_principal, model) => [model === 'primary-model' ? primaryUpstream : fallbackUpstream],
    }), { fetchImpl }).messages({
      authorization: 'Bearer good',
      rawBody: JSON.stringify({
        model: 'primary-model',
        max_tokens: 8,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(calls).toBe(2);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-kortix-requested-model')).toBe('primary-model');
    expect(res.headers.get('x-kortix-model')).toBe('fallback-model');
    expect(res.headers.get('x-kortix-fallback-from')).toBe('primary-model');
    expect(res.headers.get('x-kortix-fallback-reason')).toBe('upstream_unavailable');
    expect(res.headers.get('x-kortix-fallback-detail')).toBe('down');
    expect((await res.json()) as Record<string, unknown>).toMatchObject({ model: 'fallback-model' });
  });

  test('streaming: relays an Anthropic SSE event stream translated live from the upstream OpenAI chunks', async () => {
    const sseBody =
      `data: ${JSON.stringify({ id: 'c1', model: 'x', choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })}\n\n` +
      `data: ${JSON.stringify({ id: 'c1', model: 'x', choices: [{ index: 0, delta: { content: 'yo' }, finish_reason: null }] })}\n\n` +
      `data: ${JSON.stringify({ id: 'c1', model: 'x', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n` +
      'data: [DONE]\n\n';
    const fetchImpl: FetchImpl = async () =>
      new Response(sseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } });

    const res = await createGateway(makeHooks(), { fetchImpl }).messages({
      authorization: 'Bearer good',
      rawBody: JSON.stringify({
        model: 'x',
        max_tokens: 8,
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    const text = await new Response(res.body).text();
    const events = text
      .split('\n\n')
      .filter(Boolean)
      .map((block) => block.split('\n')[0].replace('event: ', ''));
    expect(events).toEqual([
      'message_start',
      'content_block_start',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ]);
  });
});

describe('gateway.messages — upstream error reasons reach the client', () => {
  // The provider's own rejection ("Unsupported parameter: …") used to collapse
  // into "Upstream request failed", so Claude Code users saw no cause.
  for (const stream of [false, true]) {
    test(`stream:${stream} carries the provider's error message`, async () => {
      const fetchImpl: FetchImpl = async () =>
        new Response(
          JSON.stringify({ error: { message: 'Unsupported parameter: metadata', type: 'invalid_request_error' } }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      const res = await createGateway(makeHooks(), { fetchImpl }).messages({
        authorization: 'Bearer good',
        rawBody: JSON.stringify({ model: 'm', max_tokens: 5, stream, messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { type: string; error: { type: string; message: string } };
      expect(body.type).toBe('error');
      expect(body.error.type).toBe('invalid_request_error');
      expect(body.error.message).toContain('Unsupported parameter: metadata');
    });
  }
});

// Piece: `gateway.responses` (the OpenAI Responses API ingress Codex CLI
// >=0.157 requires, since it only supports `wire_api = "responses"`) must
// run through the SAME auth/routing/dispatch/settlement pipeline as
// `gateway.chatCompletions` and `gateway.messages` — driven end to end here
// (translate in -> pipeline -> translate out), mirroring the Anthropic
// Messages integration tests above.
describe('gateway.responses (OpenAI Responses API ingress)', () => {
  test('401 on a missing/invalid token, before any upstream call', async () => {
    const gateway = createGateway(makeHooks());
    expect((await gateway.responses({ authorization: undefined, rawBody: '{}' })).status).toBe(401);
    expect((await gateway.responses({ authorization: 'Bearer bad', rawBody: '{}' })).status).toBe(401);
  });

  test('400 on invalid JSON, in the Responses API error envelope (no top-level "type")', async () => {
    const res = await createGateway(makeHooks()).responses({
      authorization: 'Bearer good',
      rawBody: 'not json',
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { type?: unknown; error: { type: string } };
    expect(body.type).toBeUndefined();
    expect(body.error.type).toBe('invalid_request_error');
  });

  test('non-streaming: translates a Responses request through the SAME pipeline as chatCompletions, settles usage, and translates the response back', async () => {
    let seenBody: Record<string, unknown> = {};
    let usageRecorded: unknown = null;
    const fetchImpl: FetchImpl = async (_url, init) => {
      seenBody = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-1',
          model: 'codex/gpt-6-sol',
          choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 2 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const res = await createGateway(
      makeHooks({ recordUsage: async (usage) => { usageRecorded = usage; } }),
      { fetchImpl },
    ).responses({
      authorization: 'Bearer good',
      rawBody: JSON.stringify({ model: 'codex/gpt-6-sol', instructions: 'be terse', input: 'ping', store: false }),
    });

    // Pipeline dispatched an OpenAI chat.completions body upstream, not a
    // Responses-shaped one — translation happens only at the edges, and
    // model resolution (including codex/* pooled-credential selection) runs
    // exactly as it does for chatCompletions/messages since it only ever
    // sees this chat.completions-shaped body and the model string.
    expect(seenBody.messages).toEqual([
      { role: 'system', content: 'be terse' },
      { role: 'user', content: 'ping' },
    ]);

    expect(res.status).toBe(200);
    expect(res.headers.get('x-kortix-requested-model')).toBe('codex/gpt-6-sol');
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      object: 'response',
      status: 'completed',
      model: 'codex/gpt-6-sol',
      output_text: 'pong',
      usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
    });
    // Usage settlement (metering) ran identically to every other ingress.
    expect(usageRecorded).not.toBeNull();
  });

  test('streaming: relays a Responses SSE event stream translated live from the upstream OpenAI chunks, including a tool call', async () => {
    const sseBody =
      `data: ${JSON.stringify({ id: 'c1', model: 'codex/gpt-6-sol', choices: [{ index: 0, delta: { content: 'ok, ' }, finish_reason: null }] })}\n\n` +
      `data: ${JSON.stringify({ id: 'c1', model: 'codex/gpt-6-sol', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'shell', arguments: '' } }] }, finish_reason: null }] })}\n\n` +
      `data: ${JSON.stringify({ id: 'c1', model: 'codex/gpt-6-sol', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"cmd":"ls"}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 20, completion_tokens: 4 } })}\n\n` +
      'data: [DONE]\n\n';
    const fetchImpl: FetchImpl = async () =>
      new Response(sseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } });

    const res = await createGateway(makeHooks(), { fetchImpl }).responses({
      authorization: 'Bearer good',
      rawBody: JSON.stringify({ model: 'codex/gpt-6-sol', input: 'list files', stream: true, store: false }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    const text = await new Response(res.body).text();
    const events = text
      .split('\n\n')
      .filter(Boolean)
      .map((block) => block.split('\n')[0].replace('event: ', ''));
    expect(events[0]).toBe('response.created');
    expect(events).toContain('response.output_text.delta');
    expect(events).toContain('response.output_item.added');
    expect(events).toContain('response.function_call_arguments.delta');
    expect(events[events.length - 1]).toBe('response.completed');
  });

  test('upstream error reasons reach the client in the Responses API envelope', async () => {
    const fetchImpl: FetchImpl = async () =>
      new Response(
        JSON.stringify({ error: { message: 'Connect Codex to use this model.', type: 'invalid_request_error' } }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    const res = await createGateway(makeHooks(), { fetchImpl }).responses({
      authorization: 'Bearer good',
      rawBody: JSON.stringify({ model: 'codex/gpt-6-sol', input: 'hi' }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { type?: unknown; error: { message: string } };
    expect(body.type).toBeUndefined();
    expect(body.error.message).toContain('Connect Codex to use this model.');
  });

  // `resolveUpstream` (whatever credential it returns — pooled, personal, or
  // project-shared; see apps/api/src/llm-gateway/resolution/resolve-candidates.ts
  // and its exhaustive priority-order unit tests, unmodified by this ingress)
  // is invoked with the same principal/model regardless of which ingress
  // handled the request. This proves `gateway.responses` never substitutes
  // its own resolution path — it reaches the pipeline's `resolveUpstream`
  // hook exactly like chatCompletions/messages do.
  test('model resolution (pooled/personal/project-shared codex credentials) is the same hook chatCompletions uses, unmodified by this ingress', async () => {
    const seenModels: string[] = [];
    const codexUpstream: UpstreamDescriptor = {
      provider: 'openai-codex',
      kind: 'openai-responses',
      baseUrl: 'https://chatgpt.com/backend-api/codex',
      apiKey: 'pooled-access-token',
      billingMode: 'credits',
      markup: 1,
    };
    const fetchImpl: FetchImpl = async (url) => {
      expect(String(url)).toContain('chatgpt.com/backend-api/codex');
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-1',
          model: 'codex/gpt-6-sol',
          choices: [{ index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };
    const gateway = createGateway(
      makeHooks({
        resolveUpstream: async (_principal, model) => {
          seenModels.push(model);
          return [codexUpstream];
        },
      }),
      { fetchImpl },
    );
    const res = await gateway.responses({
      authorization: 'Bearer good',
      rawBody: JSON.stringify({ model: 'codex/gpt-6-sol', input: 'hi', store: false }),
    });
    expect(res.status).toBe(200);
    expect(seenModels).toEqual(['codex/gpt-6-sol']);
  });
});

describe('gateway.listModels — scope plumbing', () => {
  function gatewayWithSpy() {
    const seen: Array<{ managedOnly?: boolean } | undefined> = [];
    const gateway = createGateway(
      makeHooks({
        listModels: async (_principal, opts): Promise<ModelCatalog> => {
          seen.push(opts);
          return opts?.managedOnly ? { 'grok-4.6': { name: 'Grok 4.6' } } : { 'a/b': { name: 'B' } };
        },
      }),
    );
    return { seen, gateway };
  }

  test.each([
    [{ managedOnly: true }, { 'grok-4.6': { name: 'Grok 4.6' } }],
    [undefined, { 'a/b': { name: 'B' } }],
  ])('passes the options %p straight to the catalog hook', async (opts, models) => {
    const { seen, gateway } = gatewayWithSpy();
    const res = await gateway.listModels('Bearer good', opts);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ models });
    expect(seen).toEqual([opts]);
  });

  test('the scope never bypasses auth', async () => {
    const { gateway } = gatewayWithSpy();
    expect((await gateway.listModels(undefined, { managedOnly: true })).status).toBe(401);
    expect((await gateway.listModels('Bearer bad', { managedOnly: true })).status).toBe(401);
  });
});

test('Claude passthrough caller records inclusive counts in both ledgers without billing or payloads', async () => {
  const usages: import('./domain/usage').UsageEvent[] = [];
  const traces: import('./domain/trace').GatewayTrace[] = [];
  const upstream = Bun.serve({ port: 0, fetch: () => Response.json({ model: 'claude-opus-5-5', usage: { input_tokens: 11, output_tokens: 53, cache_read_input_tokens: 23, cache_creation_input_tokens: 37 }, content: [{ text: 'synthetic private response' }] }) });
  try {
    const gateway = createGateway(makeHooks({
      authenticate: async () => ({ ...principal, sessionId: 'synthetic-session' }),
      claudeCredentials: async () => ({ credentials: [{ secretId: 'synthetic-key', apiKey: 'synthetic-token' }] }),
      recordUsage: async (event) => { usages.push(event); },
      recordTrace: async (trace) => { traces.push(trace); },
    }), { claudeCodeUpstream: `http://localhost:${upstream.port}` });
    const response = await gateway.claudeCode({ method: 'POST', path: '/v1/messages', search: '', headers: new Headers({ authorization: 'Bearer good' }), body: new TextEncoder().encode('{"model":"claude-opus-5-5"}') });
    expect(response.status).toBe(200);
    await response.text();
    expect(usages).toHaveLength(1);
    expect(usages[0]).toMatchObject({ provider: 'claude-agent', model: 'claude-agent/opus', promptTokens: 71, completionTokens: 53, cachedTokens: 23, cacheWriteTokens: 37, finalCost: 0, upstreamCost: 0, billingMode: 'none', sessionId: 'synthetic-session' });
    expect(traces).toHaveLength(1);
    expect(traces[0]).toMatchObject({ requestId: usages[0]?.requestId, resolvedModel: 'claude-opus-5-5', servedModel: 'claude-agent/opus', ok: true, request: null, response: null });
  } finally { upstream.stop(true); }
});

for (const damaged of ['missing-output', 'malformed-delta']) {
  test(`Claude HTTP caller relays ${damaged} but marks both ledgers incomplete`, async () => {
    const usages: import('./domain/usage').UsageEvent[] = [];
    const traces: import('./domain/trace').GatewayTrace[] = [];
    const text = damaged === 'missing-output'
      ? '{"model":"claude-opus-5-5","usage":{"input_tokens":100}}'
      : 'data: {"type":"message_start","message":{"model":"claude-opus-5-5","usage":{"input_tokens":11,"output_tokens":1}}}\n\ndata: {broken}\n\ndata: {"type":"message_stop"}\n\n';
    const upstream = Bun.serve({ port: 0, fetch: () => new Response(text, { headers: { 'content-type': damaged === 'missing-output' ? 'application/json' : 'text/event-stream' } }) });
    try {
      const gateway = createGateway(makeHooks({
        claudeCredentials: async () => ({ credentials: [{ secretId: 'synthetic-key', apiKey: 'synthetic-token' }] }),
        recordUsage: async (event) => { usages.push(event); },
        recordTrace: async (trace) => { traces.push(trace); },
      }), { claudeCodeUpstream: `http://localhost:${upstream.port}` });
      const response = await gateway.claudeCode({ method: 'POST', path: '/v1/messages', search: '', headers: new Headers({ authorization: 'Bearer good' }), body: new TextEncoder().encode('{"model":"claude-opus-5-5"}') });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(text);
      expect(usages).toHaveLength(1);
      expect(usages[0]).toMatchObject({ promptTokens: damaged === 'missing-output' ? 100 : 11, completionTokens: damaged === 'missing-output' ? 0 : 1, usageEstimated: true });
      expect(traces).toHaveLength(1);
      expect(traces[0]).toMatchObject({ ok: false, metadata: { usageEstimated: true } });
    } finally { upstream.stop(true); }
  });
}
