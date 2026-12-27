import { createRoute, z } from '@hono/zod-openapi';
import { PROJECT_ACTIONS } from '../../iam';
import {
  type CustomLlmProviderDefinition,
  CUSTOM_PROVIDER_MAX_MODELS,
  CustomLlmProviderInputSchema,
  customProviderIdError,
  probeCustomModels,
  customProviderIdFromSecret,
  customProviderSecretName,
} from '../../llm-gateway/custom-providers';
import { auth, errors, json } from '../../openapi';
import { listProjectCustomProviders, writeProjectCustomProvider } from '../../repositories/project-model-access';
import { config } from '../../config';
import { assertSafeEgressUrl, UnsafeEgressError } from '../../shared/ssrf-guard';
import { assertProjectCapability, loadProjectForUser } from '../lib/access';
import { projectsApp } from '../lib/app';
import { propagateProjectSecretsToActiveSandboxes } from '../lib/sandbox-env-sync';
import { firstGatewayKeyValue } from '../../llm-gateway/credentials/gateway-keys';
import { moveLegacyProviderKeysNamed } from '../../secrets/llm-credential-move';

const CustomLlmProviderSchema = z.object({
  id: z.string(),
  name: z.string(),
  base_url: z.string().nullable(),
  models: z.array(z.object({
    id: z.string(),
    name: z.string(),
    /** Context window in tokens; absent: the gateway serves 128k. */
    context: z.number().optional(),
    /** Max output tokens; absent: the context window, else 16k. */
    output: z.number().optional(),
    /** Reads images; absent: false. */
    attachment: z.boolean().optional(),
    /** Reasons and takes `reasoning_effort`; absent: false. */
    reasoning: z.boolean().optional(),
    /** The `reasoning_effort` values it takes; absent: low/medium/high. */
    reasoning_efforts: z.array(z.string()).optional(),
  })),
  secret_name: z.string(),
  has_key: z.boolean(),
  /** false: a `CUSTOM_<ID>_API_KEY` secret with no endpoint saved yet. */
  configured: z.boolean(),
}).openapi('CustomLlmProvider');
type CustomLlmProviderView = z.infer<typeof CustomLlmProviderSchema>;

const Params = z.object({ workspaceId: z.string(), providerId: z.string() });

function view(provider: CustomLlmProviderDefinition, secretNames: string[]): CustomLlmProviderView {
  const secretName = customProviderSecretName(provider.id);
  return { ...provider, secret_name: secretName, has_key: secretNames.includes(secretName), configured: true };
}

/**
 * Models → Custom: a project's own OpenAI-compatible endpoints, served by the
 * LLM gateway (llm-gateway/custom-providers.ts). The key is `CUSTOM_<ID>_API_KEY`,
 * a named account of provider `<id>` (a write through the secrets routes lands
 * there, `secrets/llm-credential-move.ts`), or a legacy project secret not
 * moved yet.
 */
export function registerCustomProvidersRoutes(): void {
  projectsApp.openapi(createRoute({
    method: 'get', path: '/{workspaceId}/custom-providers', tags: ['projects'],
    operationId: 'custom_providers.list',
    'x-kortix-action': 'project.read',
    'x-kortix-exposure': 'agent',
    summary: 'List the custom LLM providers of a project', ...auth,
    request: { params: Params.omit({ providerId: true }) },
    responses: { 200: json(z.object({ providers: z.array(CustomLlmProviderSchema) }), 'Custom providers'), ...errors(403, 404) },
  }), async (c) => {
    const { workspaceId: projectId } = c.req.valid('param');
    const loaded = await loadProjectForUser(c, projectId, 'read');
    if (!loaded) return c.json({ error: 'Not found' }, 404);
    const { providers, secretNames } = await listProjectCustomProviders(projectId);
    const configured = new Set(providers.map((provider) => customProviderSecretName(provider.id)));
    // A key saved by the old Custom form (an opencode.jsonc snippet) has no
    // endpoint in Kortix yet: listed so the owner can add one.
    const legacy = secretNames.filter((name) => !configured.has(name)).flatMap((name) => {
      const id = customProviderIdFromSecret(name);
      return id ? [{ id, name: id, base_url: null, models: [], secret_name: name, has_key: true, configured: false }] : [];
    });
    return c.json({ providers: [...providers.map((provider) => view(provider, secretNames)), ...legacy] });
  });

  projectsApp.openapi(createRoute({
    method: 'put', path: '/{workspaceId}/custom-providers/{providerId}', tags: ['projects'],
    operationId: 'custom_providers.set',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_MODEL_WRITE,
    'x-kortix-exposure': 'agent',
    summary: 'Create or replace a custom LLM provider', ...auth,
    request: { params: Params, body: { content: { 'application/json': { schema: CustomLlmProviderInputSchema } } } },
    responses: { 200: json(CustomLlmProviderSchema, 'The saved provider'), ...errors(400, 403, 404) },
  }), async (c) => {
    const { workspaceId: projectId, providerId } = c.req.valid('param');
    const input = c.req.valid('json');
    const loaded = await loadProjectForUser(c, projectId, 'read');
    if (!loaded) return c.json({ error: 'Not found' }, 404);
    await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_MODEL_WRITE);
    const idError = customProviderIdError(providerId);
    if (idError === 'reserved_provider_id') {
      return c.json({ error: `"${providerId}" is a built-in provider. Connect it under Providers instead.`, code: idError }, 400);
    }
    if (idError) {
      return c.json({ error: 'Provider ID can use lowercase letters, numbers, dashes and underscores (64 at most)', code: idError }, 400);
    }
    // The gateway enforces this on every request; checking here turns a dead
    // endpoint into a clear error at save time.
    try {
      await assertSafeEgressUrl(input.base_url, {
        allowHttp: true,
        allowPrivateHosts: config.KORTIX_LLM_CUSTOM_PROVIDER_ALLOW_HOSTS,
      });
    } catch (error) {
      if (!(error instanceof UnsafeEgressError)) throw error;
      return c.json({
        error: 'The base URL must be a public address the Kortix gateway can reach.',
        code: 'unsafe_base_url',
      }, 400);
    }
    // Save the key first: the endpoint's `GET /models` usually needs it.
    const key = await firstGatewayKeyValue({
      accountId: loaded.row.accountId, projectId, userId: loaded.userId, grantUserId: loaded.userId,
      providerId, name: customProviderSecretName(providerId),
    });
    const detected = await probeCustomModels(input.base_url, key);
    if (input.import_models) {
      if (detected.size === 0) {
        return c.json({
          error: `${input.base_url.replace(/\/+$/, '')}/models listed no models${key ? '' : ' (no key is saved for this provider)'}. Pass the models with --model.`,
          code: 'models_not_listed',
        }, 400);
      }
      const listed = new Set(input.models.map((model) => model.id));
      const imported = [...detected.keys()].filter((id) => !listed.has(id)).map((id) => ({ id, name: id }));
      const total = input.models.length + imported.length;
      if (total > CUSTOM_PROVIDER_MAX_MODELS) {
        return c.json({
          error: `The endpoint lists ${total} models; a custom provider holds at most ${CUSTOM_PROVIDER_MAX_MODELS}. Pass the ones you want with --model.`,
          code: 'too_many_models',
        }, 400);
      }
      input.models = [...input.models, ...imported];
    }
    const next = await writeProjectCustomProvider(projectId, providerId, input, detected);
    // A key saved before its endpoint existed is a legacy secret (no provider
    // to file it under yet): now that the provider exists it moves to the named store.
    await moveLegacyProviderKeysNamed(projectId, customProviderSecretName(providerId));
    const { secretNames } = await listProjectCustomProviders(projectId);
    // Running sessions re-read the served model list.
    void propagateProjectSecretsToActiveSandboxes(projectId, { refreshModels: true });
    return c.json(view(next!.find((provider) => provider.id === providerId)!, secretNames));
  });

  projectsApp.openapi(createRoute({
    method: 'delete', path: '/{workspaceId}/custom-providers/{providerId}', tags: ['projects'],
    operationId: 'custom_providers.delete',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_MODEL_WRITE,
    'x-kortix-exposure': 'agent',
    summary: 'Remove a custom LLM provider', ...auth,
    request: { params: Params },
    responses: { 204: { description: 'Removed' }, ...errors(403, 404) },
  }), async (c) => {
    const { workspaceId: projectId, providerId } = c.req.valid('param');
    const loaded = await loadProjectForUser(c, projectId, 'read');
    if (!loaded) return c.json({ error: 'Not found' }, 404);
    await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_MODEL_WRITE);
    if (!(await writeProjectCustomProvider(projectId, providerId, null))) return c.json({ error: 'Not found' }, 404);
    void propagateProjectSecretsToActiveSandboxes(projectId, { refreshModels: true });
    return c.body(null, 204);
  });
}
