import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { GatewayResolutionError } from '@kortix/llm-gateway';

let customProviders: unknown[] = [];
// No account here has an EU data boundary (accounts/data-boundary-core.ts); its read would hit the mocked db.
const boundaryCore = await import('../accounts/data-boundary-core');
mock.module('../accounts/data-boundary-core', () => ({ ...boundaryCore, accountDataBoundary: async () => null, projectDataBoundary: async () => null }));
mock.module('../repositories/project-model-access', () => ({
  getProjectModelAccess: async () => ({ disabledProviders: [], disabledModels: [] }),
  getProjectGatewayResolution: async () => ({
    access: { disabledProviders: [], disabledModels: [] }, customProviders,
  }),
}));
let keys: Array<{ identifier: string; secretId?: string; value: string }> = [];
const resolveProjectSecretsForConsumer = mock(async (_input: { name: string }) => keys);
const realSecrets = await import('../projects/secrets');
mock.module('../projects/secrets', () => ({ ...realSecrets, resolveProjectSecretsForConsumer }));
let modelsResponse: () => Response = () => Response.json({ data: [] });
const safeEgressFetch = mock(async (_url: string, _init?: { headers?: Record<string, string> }) => modelsResponse());
// No named key in this suite: the one key reader (credentials/gateway-keys.ts)
// reads the named store first.
const realAccountResource = await import('../secrets/account-resource');
mock.module('../secrets/account-resource', () => ({
  ...realAccountResource,
  resolveProjectSharedProviderSecrets: async () => ({ coolingDown: false, secrets: [], withheld: 0 }),
  listGrantedGatewaySecretNames: async () => [],
}));
const realGuard = await import('../shared/ssrf-guard');
mock.module('../shared/ssrf-guard', () => ({ ...realGuard, safeEgressFetch }));

const {
  customProviderCatalog, customProviderIdError, customProviderIdFromSecret, customProviderSecretName,
  CustomLlmProviderInputSchema, probeCustomModels, upsertCustomProvider,
} = await import('./custom-providers');
const { resolveCandidates } = await import('./resolution/resolve-candidates');

const railway = { id: 'railway', name: 'Railway', base_url: 'https://llm.example.com/v1', models: [{ id: 'kimi-for-coding', name: 'Kimi' }] };
const principal = { accountId: 'acc', projectId: 'proj', userId: 'user', sessionId: 'sess' } as never;

describe('custom provider definitions', () => {
  test('the key name round-trips through the secret name the old form wrote', () => {
    expect(customProviderSecretName('my-llm')).toBe('CUSTOM_MY_LLM_API_KEY');
    expect(customProviderIdFromSecret('CUSTOM_MY_LLM_API_KEY')).toBe('my_llm');
    expect(customProviderIdFromSecret('OPENAI_API_KEY')).toBeNull();
  });

  test('a catalog or gateway provider id is reserved, a bad id is invalid', () => {
    expect(customProviderIdError('anthropic')).toBe('reserved_provider_id');
    expect(customProviderIdError('kortix')).toBe('reserved_provider_id');
    expect(customProviderIdError('My LLM')).toBe('invalid_body');
    expect(customProviderIdError('my-llm')).toBeNull();
  });

  test('input refuses credentials in the URL and whitespace in a model id', () => {
    const base = { name: 'X', base_url: 'https://h.example/v1', models: [{ id: 'm', name: 'M' }] };
    expect(CustomLlmProviderInputSchema.safeParse(base).success).toBe(true);
    expect(CustomLlmProviderInputSchema.safeParse({ ...base, base_url: 'https://u:p@h.example' }).success).toBe(false);
    expect(CustomLlmProviderInputSchema.safeParse({ ...base, base_url: 'ftp://h.example' }).success).toBe(false);
    expect(CustomLlmProviderInputSchema.safeParse({ ...base, models: [{ id: 'a b', name: 'M' }] }).success).toBe(false);
    expect(CustomLlmProviderInputSchema.safeParse({ ...base, models: [] }).success).toBe(false);
  });

  test('a malformed base URL is a validation issue, not a throw', () => {
    const base = { name: 'X', models: [{ id: 'm', name: 'M' }] };
    for (const base_url of ['//h.example', 'not a url', 'https//x']) {
      expect(CustomLlmProviderInputSchema.safeParse({ ...base, base_url }).success).toBe(false);
    }
  });

  test('upsert replaces by id, strips the provider prefix and a trailing slash, and sorts', () => {
    const list = upsertCustomProvider([railway], 'acme', {
      name: 'Acme', base_url: 'http://acme.example/v1/', models: [{ id: 'acme/m1', name: 'M1' }, { id: 'm1', name: 'M1 again' }],
    });
    expect(list.map((p) => p.id)).toEqual(['acme', 'railway']);
    expect(list[0]).toEqual({ id: 'acme', name: 'Acme', base_url: 'http://acme.example/v1', models: [{ id: 'm1', name: 'M1 again' }] });
    expect(upsertCustomProvider(list, 'railway', { ...railway, models: [{ id: 'k2', name: 'K2' }] })[1]!.models).toEqual([{ id: 'k2', name: 'K2' }]);
  });

  test('the served catalog names each model <provider>/<model>', () => {
    expect(customProviderCatalog([railway])).toEqual({
      'railway/kimi-for-coding': expect.objectContaining({ name: 'Kimi', provider: 'railway', provider_name: 'Railway', tool_call: true }),
    });
  });

  test('a model serves its own limits; output falls back to the context, then 128k/16k', () => {
    const limits = (models: { id: string; name: string; context?: number; output?: number }[]) =>
      Object.values(customProviderCatalog([{ ...railway, models }])).map((m) => m.limit);
    expect(limits([{ id: 'a', name: 'A', context: 1_048_576, output: 393_216 }])).toEqual([{ context: 1_048_576, output: 393_216 }]);
    expect(limits([{ id: 'a', name: 'A', context: 1_048_576 }])).toEqual([{ context: 1_048_576, output: 1_048_576 }]);
    expect(limits([{ id: 'a', name: 'A' }])).toEqual([{ context: 128_000, output: 16_000 }]);
  });

  test('a model that reads images or reasons serves it, with the effort levels', () => {
    const [m] = Object.values(customProviderCatalog([{ ...railway, models: [{ id: 'a', name: 'A', attachment: true, reasoning: true }] }]));
    expect(m).toMatchObject({ attachment: true, reasoning: true, reasoning_options: [{ type: 'effort', values: ['low', 'medium', 'high'] }] });
    const [plain] = Object.values(customProviderCatalog([railway]));
    expect(plain).toMatchObject({ attachment: false, reasoning: false });
    expect(plain).not.toHaveProperty('reasoning_options');
  });

  test('upsert: an explicit switch wins over the endpoint, an unknown trait stays unset', () => {
    const detected = new Map([['m', { attachment: false, reasoning: true }]]);
    const [saved] = upsertCustomProvider([], 'p', { name: 'P', base_url: 'https://h.example/v1', models: [{ id: 'm', name: 'M', attachment: true }] }, detected);
    expect(saved!.models).toEqual([{ id: 'm', name: 'M', attachment: true, reasoning: true }]);
  });

  test('upsert stores detected limits; a limit in the input wins', () => {
    const detected = new Map([['m', { context: 1_048_576, output: 65_536 }]]);
    const [saved] = upsertCustomProvider([], 'p', { name: 'P', base_url: 'https://h.example/v1', models: [{ id: 'm', name: 'M', output: 8_000 }] }, detected);
    expect(saved!.models).toEqual([{ id: 'm', name: 'M', context: 1_048_576, output: 8_000 }]);
  });

  test('a model serves the effort levels its endpoint listed, else the standard three', () => {
    const five = ['low', 'medium', 'high', 'xhigh', 'max'];
    const catalog = customProviderCatalog([{ ...railway, models: [
      { id: 'five', name: 'Five', reasoning: true, reasoning_efforts: five },
      { id: 'stored-junk', name: 'Junk', reasoning: true, reasoning_efforts: ['has space', 7] as never },
      { id: 'off', name: 'Off', reasoning_efforts: five },
    ] }]);
    expect(catalog['railway/five']?.reasoning_options).toEqual([{ type: 'effort', values: five }]);
    expect(catalog['railway/stored-junk']?.reasoning_options).toEqual([{ type: 'effort', values: ['low', 'medium', 'high'] }]);
    expect(catalog['railway/off']).not.toHaveProperty('reasoning_options');
  });

  test('upsert stores detected effort levels; a list in the input wins', () => {
    const detected = new Map([['m', { reasoning: true, reasoning_efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }], ['n', { reasoning: true, reasoning_efforts: ['low', 'high'] }]]);
    const [saved] = upsertCustomProvider([], 'p', { name: 'P', base_url: 'https://h.example/v1', models: [
      { id: 'm', name: 'M' }, { id: 'n', name: 'N', reasoning_efforts: ['minimal', 'low'] },
    ] }, detected);
    expect(saved?.models).toEqual([
      { id: 'm', name: 'M', reasoning: true, reasoning_efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { id: 'n', name: 'N', reasoning: true, reasoning_efforts: ['minimal', 'low'] },
    ]);
  });

  test('input takes 1 to 10 effort labels without whitespace', () => {
    const parse = (reasoning_efforts: unknown) => CustomLlmProviderInputSchema.safeParse({
      name: 'P', base_url: 'https://h.example/v1', models: [{ id: 'm', name: 'M', reasoning_efforts }],
    }).success;
    expect(parse(['low', 'xhigh', 'max'])).toBe(true);
    expect(parse([])).toBe(false);
    expect(parse(['has space'])).toBe(false);
    expect(parse(Array.from({ length: 11 }, (_, i) => `e${i}`))).toBe(false);
  });
});

describe('probeCustomModels', () => {
  test('reads context_window, max_model_len, context_length and output fields, with the key', async () => {
    modelsResponse = () => Response.json({ data: [
      { id: 'morph', context_window: 1_048_576 },
      { id: 'vllm', max_model_len: 262_144 },
      {
        id: 'or', context_length: 200_000, top_provider: { max_completion_tokens: 64_000 },
        architecture: { input_modalities: ['text', 'image'] }, supported_parameters: ['tools', 'reasoning'],
      },
      { id: 'text-only', context_length: 32_000, architecture: { input_modalities: ['text'] }, supported_parameters: ['tools'] },
      { id: 'bare' },
    ] });
    const traits = await probeCustomModels('https://h.example/v1/', 'sk-1');
    // Every listed id: `import_models` adds the whole list, `bare` with no traits.
    expect(Object.fromEntries(traits)).toEqual({
      morph: { context: 1_048_576 },
      vllm: { context: 262_144 },
      or: { context: 200_000, output: 64_000, attachment: true, reasoning: true },
      'text-only': { context: 32_000, attachment: false, reasoning: false },
      bare: {},
    });
    expect(safeEgressFetch.mock.calls.at(-1)![0]).toBe('https://h.example/v1/models');
    expect(safeEgressFetch.mock.calls.at(-1)![1]!.headers).toEqual({ authorization: 'Bearer sk-1' });
  });

  test.each([undefined, null, 42, 'text', true])('nested metadata %j keeps optional-chain behavior', async (metadata) => {
    modelsResponse = () => Response.json({ data: [
      { id: 'm', context_window: -1, max_model_len: '32', context_length: 0.5, max_output_tokens: 0, architecture: metadata, modalities: metadata, top_provider: metadata, supported_parameters: metadata },
      { id: 'valid', context_window: 128, max_output_tokens: 16 },
    ] });
    expect(Object.fromEntries(await probeCustomModels('https://h.example/v1', null))).toEqual({
      m: {},
      valid: { context: 128, output: 16 },
    });
  });
  test('array checks and positive fallbacks keep their precedence', async () => {
    modelsResponse = () => Response.json({ data: [
      null, 42, 'text', { id: 12 },
      { id: 'm', context_window: -1, max_model_len: 64, context_length: 128, max_output_tokens: '16', max_completion_tokens: 8,
        architecture: { input_modalities: 'image' }, modalities: { input: ['image'] },
        supported_parameters: [null, {}, 'reasoning_effort'] },
    ] });
    expect(Object.fromEntries(await probeCustomModels('https://h.example/v1', null))).toEqual({
      m: { context: 64, output: 8, reasoning: true },
    });
  });
  test('an endpoint cannot make the save read an unbounded list', async () => {
    // More ids than a provider holds: the probe keeps one past the cap, so the route answers too_many_models.
    modelsResponse = () => Response.json({ data: Array.from({ length: 5_000 }, (_, i) => ({ id: `m-${i}` })) });
    expect((await probeCustomModels('https://h.example/v1', null)).size).toBe(501);
    // A body over 8 MB is not read at all.
    modelsResponse = () => new Response(`{"data":[{"id":"${'x'.repeat(9 * 1024 * 1024)}"}]}`);
    expect((await probeCustomModels('https://h.example/v1', null)).size).toBe(0);
  });

  test('reads effort levels from reasoning_efforts, reasoning_levels or supported_reasoning_levels', async () => {
    const five = ['low', 'medium', 'high', 'xhigh', 'max'];
    modelsResponse = () => Response.json({ data: [
      { id: 'efforts', reasoning_efforts: ['low', 'high'], reasoning_levels: five },
      { id: 'levels', reasoning_levels: five, supported_parameters: ['reasoning'] },
      { id: 'objects', supported_reasoning_levels: five.map((effort) => ({ effort })) },
      { id: 'mixed', reasoning_levels: ['low', 'low', { effort: 'max' }, null, 'BAD LABEL', 3] },
      { id: 'empty', reasoning_levels: [], supported_reasoning_levels: [], context_length: 8_000 },
    ] });
    const traits = await probeCustomModels('https://h.example/v1', null);
    expect(traits.get('efforts')?.reasoning_efforts).toEqual(['low', 'high']);
    expect(traits.get('levels')).toMatchObject({ reasoning: true, reasoning_efforts: five });
    expect(traits.get('objects')?.reasoning_efforts).toEqual(five);
    expect(traits.get('mixed')?.reasoning_efforts).toEqual(['low', 'max']);
    expect(traits.get('empty')?.reasoning_efforts).toBeUndefined();
  });

  test('a refused, failing or malformed endpoint yields no limits', async () => {
    modelsResponse = () => new Response('no', { status: 401 });
    expect((await probeCustomModels('https://h.example/v1', null)).size).toBe(0);
    modelsResponse = () => { throw new Error('ECONNREFUSED'); };
    expect((await probeCustomModels('https://h.example/v1', null)).size).toBe(0);
    modelsResponse = () => new Response('<html>');
    expect((await probeCustomModels('https://h.example/v1', null)).size).toBe(0);
  });
});

describe('resolveCandidates for a custom provider', () => {
  beforeEach(() => { customProviders = [railway]; keys = []; resolveProjectSecretsForConsumer.mockClear(); });

  test('a keyed model resolves to one guarded, BYOK-billed openai-compat upstream', async () => {
    keys = [{ identifier: 'CUSTOM_RAILWAY_API_KEY', secretId: 'sec_1', value: 'sk-1' }];
    const [descriptor, ...rest] = await resolveCandidates(principal, 'kortix/railway/kimi-for-coding');
    expect(rest).toEqual([]);
    expect(descriptor).toMatchObject({
      provider: 'railway', kind: 'openai-compat', baseUrl: 'https://llm.example.com/v1', apiKey: 'sk-1',
      credentialRef: 'sec_1', billingMode: 'none', markup: 0, resolvedModel: 'kimi-for-coding',
      egress: { allowPrivateHosts: [] },
    });
    expect(descriptor!.omitAuthorization).toBeUndefined();
    expect(resolveProjectSecretsForConsumer.mock.calls[0]![0]).toMatchObject({ name: 'CUSTOM_RAILWAY_API_KEY', consumer: 'llm_gateway' });
  });

  test('without a key the request carries no Authorization header', async () => {
    const [descriptor] = await resolveCandidates(principal, 'railway/kimi-for-coding');
    expect(descriptor).toMatchObject({ apiKey: '', omitAuthorization: true });
  });

  test('a model the provider does not list is model_not_found', async () => {
    const error = await resolveCandidates(principal, 'railway/other').catch((e) => e);
    expect(error).toBeInstanceOf(GatewayResolutionError);
    expect((error as GatewayResolutionError).code).toBe('model_not_found');
  });
});
