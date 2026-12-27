import { describe, expect, test } from 'bun:test';
import { handleChatCompletions } from '../../../../../packages/llm-gateway/src/pipeline/simple-handler';
import { createGatewayRouteResolver } from './resolve-route';

const messages = [{ role: 'user', content: [
  { type: 'text', text: 'Describe this synthetic image.' },
  { type: 'image_url', image_url: { url: 'data:image/png;base64,aW1hZ2U=' } },
] }];

describe('image fallback routing', () => {
  for (const policy of ['exact', 'default', 'platform', 'direct']) {
    for (const fullChain of [false, true]) {
      const candidates = fullChain ? Array.from({ length: 8 }, (_, index) => `vision-candidate-${index}`) : ['text-only'];
      for (const unavailable of [false, true]) {
        test(`${policy} ${fullChain ? 'maximum chain' : 'short chain'} preserves the image when the vision fallback is ${unavailable ? 'unavailable' : 'available'}`, async () => {
          const resolver = createGatewayRouteResolver({
            defaultModel: 'vision-primary', visionModel: 'vision-backup',
            supportsImage: (model) => model.startsWith('vision-'),
            policies: policy === 'platform' ? [{ id: 'platform', models: ['vision-primary'], fallbackModels: candidates, fallbackOn: 'transient' }] : [],
            getProjectPolicy: async () => ({
              visionModel: 'vision-backup',
              defaultFallback: policy === 'default' ? { models: candidates, fallbackOn: 'transient' } : null,
              rules: policy === 'exact' ? [{ model: 'vision-primary', fallbackModels: candidates, fallbackOn: 'transient' }] : [],
            }),
          });
          const sent: Record<string, unknown>[] = [];
          const response = await handleChatCompletions({
            hooks: {
              authenticate: async () => ({ userId: 'u', accountId: 'a', projectId: 'p' }),
              authorize: async () => ({ ok: true, principal: { userId: 'u', accountId: 'a', projectId: 'p' } }),
              resolveRoute: resolver,
              resolveUpstream: async (_principal, model) => [{
                provider: 'synthetic', kind: 'openai-compat', baseUrl: 'https://synthetic.example/v1', apiKey: 'synthetic',
                resolvedModel: model, publicProvider: 'kortix', billingMode: 'none', markup: 0,
              }],
              assertBillingActive: async () => {}, recordUsage: async () => {},
            },
            logger: { info() {}, warn() {}, error() {} },
            fetchImpl: async (_url, init) => {
              const body = JSON.parse(String(init.body));
              sent.push(body);
              return body.model === 'text-only'
                ? Response.json({ error: { message: 'Images are unsupported.' } }, { status: 400 })
                : body.model !== 'vision-backup'
                  ? Response.json({ error: { message: 'Model is unavailable to this account.' } }, { status: 404 })
                  : unavailable
                    ? Response.json({ error: { message: 'private-provider-payload' } }, { status: 404 })
                    : Response.json({ choices: [{ message: { content: 'Synthetic image received.' } }] });
            },
          }, { authorization: 'Bearer synthetic', rawBody: JSON.stringify({ model: 'vision-primary', messages }) });
          expect(response.status).toBe(unavailable ? 503 : 200);
          const result = await response.text();
          expect(result).not.toContain('private-provider-payload');
          if (unavailable) expect(result).toContain('suggestion');
          const expectedModels = ['vision-primary', ...(fullChain && policy !== 'direct' ? candidates.slice(0, 7) : []), 'vision-backup'];
          expect(sent.map((body) => body.model)).toEqual(expectedModels);
          expect(sent.map((body) => body.messages)).toEqual(expectedModels.map(() => messages));
        });
      }
    }
  }
});

for (const targetIndex of [0, 7, 8]) {
  test(`keeps an existing vision target within budget at index ${targetIndex}`, async () => {
    const models = Array.from({ length: 8 }, (_, index) => `vision-candidate-${index}`);
    models.splice(targetIndex, 0, 'vision-backup');
    const resolver = createGatewayRouteResolver({
      defaultModel: 'vision-primary', visionModel: 'vision-backup', supportsImage: () => true,
      policies: [{ id: 'platform', models: ['vision-primary'], fallbackModels: models, fallbackOn: 'transient' }],
    });
    const route = await resolver({ userId: 'u', accountId: 'a' }, {
      requestedModel: 'vision-primary', requires: { imageInput: true },
    });
    expect(route.fallbackModels?.slice(0, 8)).toContain('vision-backup');
    expect(route.fallbackModels?.filter((model) => model === 'vision-backup')).toHaveLength(1);
    if (targetIndex < 8) expect(route.fallbackModels).toEqual(models);
  });
}
