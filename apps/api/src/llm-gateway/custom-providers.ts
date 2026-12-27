import { z } from '@hono/zod-openapi';
import type { UpstreamDescriptor } from '@kortix/llm-gateway';
import { config } from '../config';
import { readCapped } from '../channels/core/download';
import { safeEgressFetch } from '../shared/ssrf-guard';
import { runtimeModelCatalog } from './models/runtime-catalog';

/**
 * A project's own OpenAI-compatible endpoint (Models → Custom): a self-hosted
 * or unlisted model the models.dev catalog does not carry. The definition is
 * stored in `projects.metadata.custom_llm_providers`, next to `model_access`,
 * and its optional key is the project secret `CUSTOM_<ID>_API_KEY`
 * (consumer `llm_gateway`). The gateway serves its models as `<id>/<model>`
 * like any BYOK provider: no Kortix credits, budgets and logs apply.
 */
export interface CustomLlmProviderDefinition {
  id: string;
  name: string;
  base_url: string;
  /** Each model's traits, from the input or the endpoint's `GET /models` (input wins). */
  models: ({ id: string; name: string } & ModelTraits)[];
}

/** Token limits, image input, reasoning and its effort levels of one model. Absent: unknown. */
export type ModelTraits = {
  context?: number; output?: number; attachment?: boolean; reasoning?: boolean; reasoning_efforts?: string[];
};

const EFFORT = /^[a-z][a-z0-9_-]{0,31}$/;
/** The effort labels in `value`, in order, deduplicated; undefined when none. Takes strings or `{ effort }`. */
function effortList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const labels = value.map((v) => (typeof v === 'string' ? v : (v as { effort?: unknown } | null)?.effort))
    .filter((v): v is string => typeof v === 'string' && EFFORT.test(v));
  const unique = [...new Set(labels)].slice(0, 10);
  return unique.length ? unique : undefined;
}

export const CUSTOM_PROVIDERS_METADATA_KEY = 'custom_llm_providers';
/** The largest `GET /models` body the save reads. */
const MODELS_RESPONSE_MAX_BYTES = 8 * 1024 * 1024;
/** The most models one custom provider holds: a full OpenRouter-size catalog fits. */
export const CUSTOM_PROVIDER_MAX_MODELS = 500;
const PROVIDER_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
// Synthetic providers the gateway owns. Catalog provider ids are checked live.
const RESERVED_IDS = new Set(['kortix', 'codex', 'auto']);

export const CustomLlmProviderInputSchema = z.object({
  name: z.string().trim().min(1).max(100),
  // The refine runs after a failed .url() check too, so it must not throw.
  base_url: z.string().trim().url().max(2048).refine((value) => {
    try {
      const url = new URL(value);
      return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password;
    } catch {
      return false;
    }
  }, 'Base URL must be http(s) and carry no credentials'),
  models: z.array(z.object({
    id: z.string().trim().min(1).max(200).regex(/^\S+$/, 'Model ids have no whitespace'),
    name: z.string().trim().min(1).max(100),
    /** Context window in tokens. Absent: read from the endpoint's `GET /models`. */
    context: z.number().int().positive().max(100_000_000).optional(),
    /** Max output tokens. Absent: read from the endpoint, else the context window. */
    output: z.number().int().positive().max(100_000_000).optional(),
    /** Reads images. Absent: read from the endpoint, else false. */
    attachment: z.boolean().optional(),
    /** Reasons before it answers (takes `reasoning_effort`). Absent: read from the endpoint, else false. */
    reasoning: z.boolean().optional(),
    /** The `reasoning_effort` values it takes, e.g. `["low","medium","high","xhigh","max"]`. Absent: read from the endpoint, else low/medium/high. */
    reasoning_efforts: z.array(z.string().regex(EFFORT)).min(1).max(10).optional(),
  })).max(CUSTOM_PROVIDER_MAX_MODELS).default([]),
  /**
   * Add every model the endpoint's `GET /models` lists (read server-side with
   * the provider's saved key) to `models`. An entry in `models` keeps its name
   * and traits. Without it, `models` is the whole list and needs one entry.
   */
  import_models: z.boolean().optional(),
}).refine((input) => input.import_models === true || input.models.length > 0, {
  message: 'Pass at least one model, or import_models: true',
  path: ['models'],
});
export type CustomLlmProviderInput = z.infer<typeof CustomLlmProviderInputSchema>;

export function customProviderSecretName(id: string): string {
  return `CUSTOM_${id.toUpperCase().replace(/-/g, '_')}_API_KEY`;
}

/** The provider id a `CUSTOM_<ID>_API_KEY` secret names, or null. Lossy for `-` vs `_`. */
export function customProviderIdFromSecret(name: string): string | null {
  const match = /^CUSTOM_([A-Z0-9_]+)_API_KEY$/.exec(name);
  return match ? match[1]!.toLowerCase() : null;
}

/** Why `id` cannot name a custom provider, or null. */
export function customProviderIdError(id: string): 'invalid_body' | 'reserved_provider_id' | null {
  if (!PROVIDER_ID.test(id)) return 'invalid_body';
  if (RESERVED_IDS.has(id) || runtimeModelCatalog.snapshot().providers.some((p) => p.id === id)) {
    return 'reserved_provider_id';
  }
  return null;
}

export function readCustomProviders(metadata: unknown): CustomLlmProviderDefinition[] {
  const value = (metadata as Record<string, unknown> | null)?.[CUSTOM_PROVIDERS_METADATA_KEY];
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is CustomLlmProviderDefinition =>
    !!entry && typeof entry.id === 'string' && typeof entry.base_url === 'string' && Array.isArray(entry.models));
}

const positive = (value: unknown) => (typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined);

interface CustomModelWire {
  id?: unknown;
  context_window?: unknown; max_model_len?: unknown; context_length?: unknown;
  max_output_tokens?: unknown; max_completion_tokens?: unknown;
  architecture?: { input_modalities?: unknown } | null;
  modalities?: { input?: unknown } | null;
  top_provider?: { context_length?: unknown; max_completion_tokens?: unknown } | null;
  supported_parameters?: unknown;
  reasoning_efforts?: unknown; reasoning_levels?: unknown; supported_reasoning_levels?: unknown;
}

/**
 * What an OpenAI-compatible `GET /models` reports per model id, for every id it lists. Window:
 * `context_window` (Morph), `max_model_len` (vLLM), `context_length`
 * (OpenRouter). Output: `max_output_tokens`, `max_completion_tokens`. Images:
 * `architecture.input_modalities` (OpenRouter) or `modalities.input`. Reasoning:
 * `supported_parameters` naming `reasoning`. Effort levels: `reasoning_efforts`,
 * `reasoning_levels` or `supported_reasoning_levels` (strings or `{ effort }`).
 * Empty when the endpoint does not answer.
 */
export async function probeCustomModels(baseUrl: string, apiKey: string | null): Promise<Map<string, ModelTraits>> {
  const out = new Map<string, ModelTraits>();
  try {
    const res = await safeEgressFetch(`${baseUrl.replace(/\/+$/, '')}/models`, {
      headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(5_000),
      maxRedirects: 0,
      allowHttp: true,
      allowPrivateHosts: config.KORTIX_LLM_CUSTOM_PROVIDER_ALLOW_HOSTS,
    });
    if (!res.ok) return out;
    // The endpoint chooses the body size: read at most 8 MB (a 470-model
    // public catalog is 0.9 MB) and keep at most one id past the cap.
    const bytes = await readCapped(res, MODELS_RESPONSE_MAX_BYTES);
    if (!bytes) return out;
    const body = JSON.parse(new TextDecoder().decode(bytes)) as { data?: CustomModelWire[] };
    for (const model of Array.isArray(body?.data) ? body.data : []) {
      if (out.size > CUSTOM_PROVIDER_MAX_MODELS) break;
      if (typeof model?.id !== 'string') continue;
      const inputs = model.architecture?.input_modalities ?? model.modalities?.input;
      const params = model.supported_parameters;
      const traits: ModelTraits = {
        context: positive(model.context_window) ?? positive(model.max_model_len) ?? positive(model.context_length)
          ?? positive(model.top_provider?.context_length),
        output: positive(model.max_output_tokens) ?? positive(model.max_completion_tokens)
          ?? positive(model.top_provider?.max_completion_tokens),
        attachment: Array.isArray(inputs) ? inputs.includes('image') : undefined,
        reasoning: Array.isArray(params) ? params.some((p: unknown) => p === 'reasoning' || p === 'reasoning_effort') : undefined,
        reasoning_efforts: effortList(model.reasoning_efforts) ?? effortList(model.reasoning_levels)
          ?? effortList(model.supported_reasoning_levels),
      };
      // Every listed id, traits or not: `import_models` adds the whole list.
      out.set(model.id, Object.fromEntries(Object.entries(traits).filter(([, v]) => v !== undefined)));
    }
  } catch {
    // A dead or slow endpoint saves anyway; its models get the defaults.
  }
  return out;
}

/** The list with `id` replaced (or appended), sorted by id. A trait in the input wins over `detected`. */
export function upsertCustomProvider(
  list: CustomLlmProviderDefinition[],
  id: string,
  input: CustomLlmProviderInput,
  detected: Map<string, ModelTraits> = new Map(),
): CustomLlmProviderDefinition[] {
  const bare = (modelId: string) => (modelId.startsWith(`${id}/`) ? modelId.slice(id.length + 1) : modelId);
  const models = [...new Map(input.models.map((m) => [bare(m.id), m])).entries()].map(([modelId, m]) => {
    const found = detected.get(modelId) ?? {};
    const traits: ModelTraits = {
      context: m.context ?? found.context,
      output: m.output ?? found.output,
      attachment: m.attachment ?? found.attachment,
      reasoning: m.reasoning ?? found.reasoning,
      reasoning_efforts: m.reasoning_efforts ?? found.reasoning_efforts,
    };
    return { id: modelId, name: m.name, ...Object.fromEntries(Object.entries(traits).filter(([, v]) => v !== undefined)) };
  });
  const next = { id, name: input.name, base_url: input.base_url.replace(/\/+$/, ''), models };
  return [...list.filter((p) => p.id !== id), next].sort((a, b) => a.id.localeCompare(b.id));
}

/** The project's custom models in the served-catalog shape, keyed `<provider>/<model>`. */
export function customProviderCatalog(providers: CustomLlmProviderDefinition[]) {
  const out: Record<string, {
    name: string; provider: string; provider_name: string; tool_call: boolean; temperature: boolean;
    attachment: boolean; reasoning: boolean; reasoning_options?: { type: string; values: string[] }[];
    limit: { context: number; output: number };
  }> = {};
  for (const provider of providers) {
    for (const model of provider.models) {
      out[`${provider.id}/${model.id}`] = {
        name: model.name,
        provider: provider.id,
        provider_name: provider.name,
        tool_call: true,
        temperature: true,
        attachment: model.attachment === true,
        reasoning: model.reasoning === true,
        // The OpenAI `reasoning_effort` levels: the composer's effort control. The endpoint's own
        // levels when it listed them (e.g. xhigh/max), else the standard three.
        ...(model.reasoning
          ? { reasoning_options: [{ type: 'effort', values: effortList(model.reasoning_efforts) ?? ['low', 'medium', 'high'] }] }
          : {}),
        // The endpoint's own limits; 128k/16k only when it reports none. pi clamps `max_tokens` to the
        // room left in the window and OpenCode caps one reply at 65,536, so output = context is safe.
        limit: { context: model.context ?? 128_000, output: model.output ?? model.context ?? 16_000 },
      };
    }
  }
  return out;
}

/**
 * The upstream for a custom model. OpenAI-compatible `/chat/completions`,
 * billed to the endpoint owner. The gateway calls the base URL from inside
 * our network, so `egress` makes it refuse private addresses unless the
 * operator allowlisted the host.
 */
export function customProviderDescriptor(
  provider: CustomLlmProviderDefinition,
  modelId: string,
  apiKey: { value: string; secretId: string } | null,
): UpstreamDescriptor {
  return {
    provider: provider.id,
    kind: 'openai-compat',
    baseUrl: provider.base_url,
    apiKey: apiKey?.value ?? '',
    ...(apiKey ? { credentialRef: apiKey.secretId } : { omitAuthorization: true }),
    billingMode: 'none',
    markup: 0,
    resolvedModel: modelId,
    egress: { allowPrivateHosts: config.KORTIX_LLM_CUSTOM_PROVIDER_ALLOW_HOSTS },
  };
}
