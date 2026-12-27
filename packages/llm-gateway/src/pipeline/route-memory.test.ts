import { expect, test } from 'bun:test';
import type { AuthedPrincipal, GatewayTrace, ModelFallbackCondition, UpstreamDescriptor } from '../domain';
import { GatewayResolutionError } from '../errors';
import { createRouteMemory, refusedLoginsKey } from './route-memory';
import { handleChatCompletions } from './simple-handler';

const upstream = (model: string, billingMode: 'none' | 'credits'): UpstreamDescriptor => ({
  provider: `${model}-upstream`, kind: 'openai-compat', baseUrl: `https://${model}.example/v1`,
  apiKey: 'key', billingMode, markup: billingMode === 'none' ? 0 : 1,
  pricing: { inputPerMillion: 1, outputPerMillion: 2 },
});
const ok = () => new Response(JSON.stringify({ choices: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
const resting = () => {
  throw new GatewayResolutionError('provider_pool_rate_limited', 'All ChatGPT connections are resting.', 'Wait.', 300);
};

/** One gateway with a fake clock. Each `send` is one request of `sessionId`. */
function gateway(options: {
  policyId: string;
  fallbackOn?: ModelFallbackCondition;
  primary: () => UpstreamDescriptor[];
  fallbacks?: string[];
  respond: (host: string) => Response;
}) {
  let clock = 1_000_000;
  const routeMemory = createRouteMemory(() => clock);
  const resolved: string[] = [];
  const fetched: string[] = [];
  const traces: GatewayTrace[] = [];
  const send = async (sessionId = 'session-1') => {
    const principal: AuthedPrincipal = { userId: 'user', accountId: 'account', projectId: 'project', sessionId };
    const response = await handleChatCompletions({
      hooks: {
        authenticate: async () => principal,
        authorize: async () => ({ ok: true, principal }),
        resolveRoute: async () => ({
          policyId: options.policyId, primaryModel: 'primary', fallbackModels: options.fallbacks ?? ['fallback'],
          fallbackOn: options.fallbackOn ?? 'transient',
        }),
        resolveUpstream: async (_principal, model) => {
          resolved.push(model);
          return model === 'primary' ? options.primary() : [upstream(model, 'credits')];
        },
        assertBillingActive: async () => {},
        recordUsage: async () => {},
        recordTrace: async (trace) => { traces.push(trace); },
      },
      logger: { info() {}, warn() {}, error() {} },
      routeMemory,
      fetchImpl: async (url) => {
        const host = new URL(url).host.split('.')[0]!;
        fetched.push(host);
        return options.respond(host);
      },
    }, { authorization: 'Bearer token', rawBody: JSON.stringify({ model: 'primary', messages: [{ role: 'user', content: 'hi' }] }) });
    await response.text();
    await new Promise((resolve) => setTimeout(resolve, 0));
    return { status: response.status, trace: traces.at(-1)! };
  };
  const reset = () => { resolved.length = 0; fetched.length = 0; };
  return { send, resolved, fetched, reset, advance: (seconds: number) => { clock += seconds * 1000; } };
}

test('a resting ChatGPT pool is resolved once per hold, not on every request of the session', async () => {
  const gw = gateway({ policyId: 'project:default', primary: resting, respond: ok });
  expect((await gw.send()).trace.attemptFailures?.[0]).toMatchObject({ stage: 'resolve', code: 'provider_pool_rate_limited' });
  gw.reset();

  const held = await gw.send();
  expect(held.status).toBe(200);
  expect(gw.resolved).toEqual(['fallback']);
  expect(held.trace).toMatchObject({ servedModel: 'fallback', fallbackFrom: 'primary' });
  expect(held.trace.attemptFailures?.[0]).toMatchObject({ stage: 'held', code: 'provider_pool_rate_limited', status: 429 });

  // Another session of the same project learns it on its own request.
  gw.reset();
  await gw.send('session-2');
  expect(gw.resolved).toEqual(['primary', 'fallback']);

  // The pool reported 300 s: after that the routed model is resolved first again.
  gw.advance(301);
  gw.reset();
  await gw.send();
  expect(gw.resolved).toEqual(['primary', 'fallback']);
});

test('a usage limit with no retry hint is held for its reset, not the 600 s cap', async () => {
  const gw = gateway({
    policyId: 'project:default',
    primary: () => {
      throw new GatewayResolutionError('provider_pool_rate_limited', 'Resting.', 'Wait.', undefined, 180);
    },
    respond: ok,
  });
  expect((await gw.send()).trace.attemptFailures?.[0]).toMatchObject({ stage: 'resolve', holdSeconds: 180 });
  gw.advance(181);
  gw.reset();
  await gw.send();
  expect(gw.resolved).toEqual(['primary', 'fallback']);
});

test('a busy managed model is skipped for the hold after a fallback answered', async () => {
  const gw = gateway({
    policyId: 'platform-default-resilience',
    primary: () => [upstream('primary', 'credits')],
    respond: (host) => (host === 'primary' ? new Response('busy', { status: 503 }) : ok()),
  });
  await gw.send();
  expect(gw.fetched).toEqual(['primary', 'fallback']);
  gw.reset();

  await gw.send();
  expect(gw.fetched).toEqual(['fallback']);

  gw.advance(61);
  gw.reset();
  await gw.send();
  expect(gw.fetched).toEqual(['primary', 'fallback']);
});

test('a held request whose fallback fails tries the routed model last, and its answer releases the hold', async () => {
  let fallbackUp = true;
  let primaryBusy = true;
  const gw = gateway({
    policyId: 'platform-default-resilience',
    primary: () => [upstream('primary', 'credits')],
    respond: (host) => {
      if (host === 'fallback') return fallbackUp ? ok() : new Response('down', { status: 503 });
      return primaryBusy ? new Response('busy', { status: 503 }) : ok();
    },
  });
  await gw.send();
  fallbackUp = false;
  primaryBusy = false;
  gw.reset();

  const rescued = await gw.send();
  expect(rescued.status).toBe(200);
  expect(gw.fetched).toEqual(['fallback', 'primary']);
  expect(rescued.trace.servedModel).toBe('primary');

  gw.reset();
  await gw.send();
  expect(gw.fetched).toEqual(['primary']);
});

test('a request-specific 400 that an any-error chain rescued does not hold the route', async () => {
  const gw = gateway({
    policyId: 'project:default',
    fallbackOn: 'any-error',
    primary: () => [upstream('primary', 'none')],
    respond: (host) => (host === 'primary' ? new Response('bad request', { status: 400 }) : ok()),
  });
  await gw.send();
  gw.reset();
  await gw.send();
  expect(gw.fetched).toEqual(['primary', 'fallback']);
});

const REFUSAL = "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account.";
const login = (apiKey: string, poolSecretId = 'login'): UpstreamDescriptor => ({ ...upstream('primary', 'none'), apiKey, poolSecretId });
const refuse = (host: string) => (host === 'primary' ? new Response(JSON.stringify({ detail: REFUSAL }), { status: 400 }) : ok());

test('a ChatGPT login that does not run the model is asked once per hold, for every session it serves', async () => {
  const gw = gateway({ policyId: 'project:default', fallbackOn: 'any-error', primary: () => [login('key')], respond: refuse });
  await gw.send();
  expect(gw.fetched).toEqual(['primary', 'fallback']);
  gw.reset();

  const held = await gw.send('session-2');
  expect(held.status).toBe(200);
  expect(gw.fetched).toEqual(['fallback']);
  expect(held.trace).toMatchObject({ servedModel: 'fallback', fallbackFrom: 'primary' });
  expect(held.trace.attemptFailures?.[0]).toMatchObject({ stage: 'held', code: 'model_refused', status: 400, message: REFUSAL });

  gw.advance(601);
  gw.reset();
  await gw.send();
  expect(gw.fetched).toEqual(['primary', 'fallback']);
});

test('a reconnected or added ChatGPT login is asked at once', async () => {
  let logins = [login('old')];
  const gw = gateway({ policyId: 'project:default', fallbackOn: 'any-error', primary: () => logins, respond: refuse });
  await gw.send();
  for (const next of [[login('new')], [login('old'), login('other', 'login-2')]]) {
    logins = next;
    gw.reset();
    await gw.send();
    expect(gw.fetched).toContain('primary');
  }
});

test('a refused login is remembered by a bounded per-process number, not by its credential', () => {
  const key = (...apiKeys: string[]) =>
    refusedLoginsKey({ userId: 'user', accountId: 'account', projectId: 'project' }, 'primary', apiKeys.map((apiKey) => login(apiKey)));
  const first = key('first');
  expect(first).toMatch(/^logins\0account\0project\0k\d+\0primary$/);
  expect(key('first')).toBe(first);
  expect(key('second')).not.toBe(first);
  expect(key('second', 'first')).toBe(key('first', 'second'));
  // More logins than the ids it keeps: earlier credentials are forgotten.
  for (let i = 0; i < 10_000; i++) key(`login-${i}`);
  expect(key('first')).not.toBe(first);
});

test('a login that refused for one reason and failed for another is not held', async () => {
  const answers = [new Response(JSON.stringify({ detail: REFUSAL }), { status: 400 }), new Response('bad request', { status: 400 })];
  const gw = gateway({
    policyId: 'project:default', fallbackOn: 'any-error',
    primary: () => [login('a'), login('b', 'login-2')],
    respond: (host) => (host === 'primary' ? answers.shift() ?? ok() : ok()),
  });
  await gw.send();
  expect(gw.fetched).toEqual(['primary', 'primary', 'fallback']);
  gw.reset();
  await gw.send();
  expect(gw.fetched).toEqual(['primary']);
});

test('a held login keeps the error of a failed fallback, and is asked again on the next request', async () => {
  let fallbackUp = true;
  const gw = gateway({
    policyId: 'project:default', fallbackOn: 'any-error', primary: () => [login('key')],
    respond: (host) => (host === 'fallback' && !fallbackUp ? new Response(JSON.stringify({ error: { message: 'prompt is too long' } }), { status: 400 }) : refuse(host)),
  });
  await gw.send();
  fallbackUp = false;
  gw.reset();
  const failed = await gw.send();
  expect(gw.fetched).toEqual(['fallback']);
  expect(failed.status).toBe(400);
  expect(failed.trace.errorMessage).toContain('prompt is too long');

  gw.reset();
  await gw.send();
  expect(gw.fetched).toEqual(['primary', 'fallback']);
});

test('a busy first fallback is tried again behind a held login', async () => {
  let busy = true;
  const gw = gateway({
    policyId: 'project:default', fallbackOn: 'any-error', primary: () => [login('key')], fallbacks: ['first', 'second'],
    respond: (host) => (host === 'first' && busy ? new Response('busy', { status: 503 }) : refuse(host)),
  });
  await gw.send();
  expect(gw.fetched).toEqual(['primary', 'first', 'second']);
  busy = false;
  gw.reset();
  await gw.send();
  expect(gw.fetched).toEqual(['first']);
});

/** Two logins, `first` ranked first by the host; `answer` decides what each one says. */
function twoLogins(answer: (key: string) => Response, fallbackOn: ModelFallbackCondition = 'any-error') {
  const asked: string[] = [];
  const gw = gateway({
    policyId: 'project:default', fallbackOn,
    primary: () => ['first', 'second'].map((key) => ({ ...login(key, key), baseUrl: `https://${key}.example/v1` })),
    respond: (host) => { asked.push(host); return host === 'fallback' ? ok() : answer(host); },
  });
  return { gw, take: () => asked.splice(0) };
}
const refusal = () => new Response(JSON.stringify({ detail: REFUSAL }), { status: 400 });

test('a login that refused the model is not asked while another serves it, for every session, also when the host ranks it first', async () => {
  const { gw, take } = twoLogins((key) => (key === 'first' ? refusal() : ok()));
  await gw.send();
  expect(take()).toEqual(['first', 'second']);
  const later = await gw.send('session-2');
  expect(take()).toEqual(['second']);
  expect(later.trace).toMatchObject({ servedModel: 'primary' });
  expect(later.trace.attemptFailures ?? []).toEqual([]);

  gw.advance(601);
  await gw.send();
  expect(take()).toEqual(['first', 'second']);
});

test('the usage limit of the login that serves the model still starts a transient chain', async () => {
  let limited = false;
  const { gw, take } = twoLogins((key) => (key === 'first' ? refusal() : limited ? new Response('limit', { status: 429 }) : ok()), 'transient');
  await gw.send();
  take();
  limited = true;
  const rescued = await gw.send();
  expect(take()).toEqual(['second', 'fallback']);
  expect(rescued.status).toBe(200);
  expect(rescued.trace.attemptFailures?.[0]).toMatchObject({ status: 429 });
});

test('when the last serving login refuses too, the chain starts and both are held', async () => {
  let ended = false;
  const { gw, take } = twoLogins((key) => (key === 'first' || ended ? refusal() : ok()));
  await gw.send();
  take();
  ended = true;
  expect((await gw.send()).trace.servedModel).toBe('fallback');
  expect(take()).toEqual(['second', 'first', 'fallback']);
  expect((await gw.send('session-2')).trace.servedModel).toBe('fallback');
  expect(take()).toEqual(['fallback']);
});

test('a request-specific 400 does not leave a login out', async () => {
  const { gw, take } = twoLogins((key) => (key === 'first' ? new Response('bad request', { status: 400 }) : ok()));
  await gw.send();
  take();
  await gw.send();
  expect(take()[0]).toBe('first');
});
