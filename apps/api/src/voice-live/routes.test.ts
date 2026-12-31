// POST /v1/voice/live through the real Hono route. Authentication, the gateway's
// resolver and Google are faked at their module boundary; the route, the choice
// of the speech, the token request and the rate limit are the real code.
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import { GatewayResolutionError, type UpstreamDescriptor } from '@kortix/llm-gateway';

const KEY = 'synthetic-google-key';
let resolvable: Record<string, Partial<UpstreamDescriptor>[]>;
const resolved: string[] = [];
mock.module('../llm-gateway/hooks', () => ({
  authenticatePrincipal: async (token: string) =>
    token === 'session-token' ? { userId: 'u', accountId: 'a', projectId: 'p', sessionId: 's' } : null,
}));
mock.module('../llm-gateway/resolution/resolve-candidates', () => ({
  resolveCandidates: async (_principal: unknown, model: string) => {
    resolved.push(model);
    if (!resolvable[model]) throw new GatewayResolutionError('provider_not_connected', 'none', 'add one');
    return resolvable[model];
  },
}));
const { registerVoiceLiveRoutes, voiceLiveApp } = await import('./routes');
const { VOICE_LIVE_RATE } = await import('./service');
const { transcribeOnOwnKey } = await import('../projects/dictation/own-key');
registerVoiceLiveRoutes();

const realFetch = globalThis.fetch;
const calls: { url: string; key: string | null; body: any }[] = [];
let googleAnswer: () => Response;
let sessionId = '';
let sessions = 0;
beforeEach(() => {
  sessionId = `session-${++sessions}`;
  resolvable = {};
  resolved.length = calls.length = 0;
  googleAnswer = () => Response.json({ name: 'auth_tokens/synthetic' });
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, key: new Headers(init.headers).get('x-goog-api-key'), body: JSON.parse(String(init.body)) });
    return googleAnswer();
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

function post(credential: 'sandbox' | 'person' = 'sandbox', token = 'session-token') {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('authType' as never, (credential === 'sandbox' ? 'pat' : 'jwt') as never);
    if (credential === 'sandbox') {
      c.set('sessionId' as never, sessionId as never);
      c.set('sandboxId' as never, sessionId as never);
    }
    await next();
  });
  app.route('/v1/voice', voiceLiveApp);
  return app.request('/v1/voice/live', { method: 'POST', headers: { authorization: `Bearer ${token}` } });
}
const googleKey = [{ provider: 'google', apiKey: KEY }];

test('a workspace Google key answers a one-session token locked to the model, and never the key', async () => {
  resolvable['google/gemini-4-live'] = googleKey;
  const response = await post();
  const text = await response.text();
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(JSON.parse(text)).toMatchObject({ engine: 'gemini', token: 'auth_tokens/synthetic', model: 'gemini-4-live' });
  expect(text).not.toContain(KEY);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({
    url: 'https://generativelanguage.googleapis.com/v1beta/auth_tokens',
    key: KEY,
    body: { uses: 1, fieldMask: 'model', bidiGenerateContentSetup: { model: 'models/gemini-4-live' } },
  });
});

test('managed speech wins, and Google is not called', async () => {
  resolvable = { 'whisper-large-v3-turbo': [{ provider: 'platinum' }], 'google/gemini-4-live': googleKey };
  expect(await (await post()).json()).toEqual({ engine: 'managed' });
  expect(calls).toHaveLength(0);
});

test('no key, a Google plan login, or a key Google refuses: unavailable, with what to do', async () => {
  expect(await (await post()).json()).toMatchObject({ engine: 'unavailable', message: expect.stringContaining('Add one in Models') });
  resolvable['google/gemini-4-live'] = [{ provider: 'google', apiKey: 'oauth', refreshableCredential: true }];
  expect((await (await post()).json()).engine).toBe('unavailable');
  expect(calls).toHaveLength(0);
  resolvable['google/gemini-4-live'] = googleKey;
  googleAnswer = () => Response.json({ error: { message: `bad ${KEY}` } }, { status: 403 });
  const refused = await (await post()).text();
  expect(refused).toContain('Google refused');
  expect(refused).not.toContain(KEY);
});

test("only a session's own credential, and a bounded number of times", async () => {
  resolvable['google/gemini-4-live'] = googleKey;
  expect((await post('person')).status).toBe(403);
  expect((await post('sandbox', 'revoked')).status).toBe(401);
  for (let i = 1; i < VOICE_LIVE_RATE.limit; i++) expect((await post()).status).toBe(200);
  const limited = await post();
  expect(limited.status).toBe(429);
  expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
});

const scope = { accountId: 'a', projectId: 'p', userId: 'u' };
const clip = new Blob([new Uint8Array([1, 2, 3])]);
const said = (text: string) => () => Response.json({ candidates: [{ content: { parts: [{ text: 'thinking', thought: true }, { text }] } }] });

test('dictation on the own key: the words, no charge, the container named as Gemini names it', async () => {
  expect(await transcribeOnOwnKey(scope, clip, 'm4a')).toBeNull();
  resolvable['google/gemini-3.5-flash-lite'] = googleKey;
  googleAnswer = said(' Tere, maailm. ');
  expect(await transcribeOnOwnKey(scope, clip, 'm4a')).toMatchObject({ ok: true, text: 'Tere, maailm.', seconds: 0, costUsd: 0 });
  expect(calls[0]!.body.contents[0].parts[0].inlineData).toEqual({ mimeType: 'audio/m4a', data: 'AQID' });
  googleAnswer = said('(nothing)');
  expect(await transcribeOnOwnKey(scope, clip, 'webm')).toMatchObject({ ok: true, text: '' });
  googleAnswer = () => new Response('{}', { status: 429 });
  expect(await transcribeOnOwnKey(scope, clip, 'webm')).toMatchObject({ ok: false, status: 503, code: 'dictation_busy' });
});
