/**
 * The onboarding chat's AI calls. A new person has no credits before their
 * trial starts, so Kortix pays: the call goes to the managed inference
 * endpoint with the platform key, never through the LLM gateway, which charges
 * the workspace. `service.ts` holds the limits that keep that safe.
 */
import { config } from '../../../config';
import { logger } from '../../../lib/logger';
import { managedCandidates } from '../../../llm-gateway/resolution/descriptors';
import { automaticManagedModel, type ManagedModel } from '../../../llm-gateway/models/managed-models';
import { servedManagedModels } from '../../../llm-gateway/models/served-managed-models';

export interface ModelUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface ModelRequest {
  system: string;
  user: string;
  maxTokens: number;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Every call that costs money, also one that failed or was stopped. */
  onUsage?: (usage: ModelUsage) => void;
}

export class OnboardingModelError extends Error {}

/** The first automatic managed model, then one other: a model that fails is not asked twice. */
export function onboardingModels(served: readonly ManagedModel[] = servedManagedModels()): ManagedModel[] {
  const first = automaticManagedModel(served);
  const second = first && automaticManagedModel(served, (model) => model.id !== first.id);
  return [first, second].filter((model): model is ManagedModel => Boolean(model));
}

type Chunk = {
  choices?: Array<{ delta?: { content?: string | null } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number } | null;
};

/** The JSON payloads of an SSE body, across chunk borders. */
async function* ssePayloads(body: ReadableStream<Uint8Array>): AsyncGenerator<Chunk> {
  const reader = body.pipeThrough(new TextDecoderStream() as never).getReader() as ReadableStreamDefaultReader<string>;
  let rest = '';
  for (;;) {
    const { done, value } = await reader.read();
    rest += value ?? '';
    const lines = rest.split('\n');
    rest = done ? '' : lines.pop()!;
    for (const line of lines) {
      const data = line.startsWith('data:') ? line.slice(5).trim() : '';
      if (!data || data === '[DONE]') continue;
      try {
        yield JSON.parse(data) as Chunk;
      } catch {
        // A comment or a broken frame carries no text.
      }
    }
    if (done) return;
  }
}

/** For an answer that ended before the provider counted it: about 3 characters a token, at the list price. */
function estimatedUsage(model: ManagedModel, request: ModelRequest, written: number): ModelUsage {
  const inputTokens = Math.ceil((request.system.length + request.user.length) / 3);
  const outputTokens = Math.ceil(written / 3);
  const costUsd = (inputTokens * model.pricing.inputPerMillion + outputTokens * model.pricing.outputPerMillion) / 1_000_000;
  return { model: model.id, inputTokens, outputTokens, costUsd };
}

async function streamOne(model: ManagedModel, request: ModelRequest, onText: (text: string) => void): Promise<ModelUsage> {
  const upstream = managedCandidates(model)[0];
  if (!upstream) throw new OnboardingModelError('no managed transport');
  const timeout = AbortSignal.timeout(request.timeoutMs);
  let usage: ModelUsage | null = null;
  let written = 0;
  let refused = false;
  try {
    const res = await fetch(`${upstream.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${upstream.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: upstream.resolvedModel,
        stream: true,
        stream_options: { include_usage: true },
        max_tokens: request.maxTokens,
        // The person is watching: the text starts in under a second without it.
        reasoning_effort: 'none',
        messages: [
          { role: 'system', content: request.system },
          { role: 'user', content: request.user },
        ],
      }),
      signal: request.signal ? AbortSignal.any([request.signal, timeout]) : timeout,
    });
    if (!res.ok || !res.body) {
      refused = true;
      await res.body?.cancel().catch(() => {});
      throw new OnboardingModelError(`upstream answered ${res.status}`);
    }
    for await (const chunk of ssePayloads(res.body)) {
      const text = chunk.choices?.[0]?.delta?.content;
      if (text) {
        written += text.length;
        onText(text);
      }
      if (chunk.usage) {
        usage = {
          model: model.id,
          inputTokens: chunk.usage.prompt_tokens ?? 0,
          outputTokens: chunk.usage.completion_tokens ?? 0,
          costUsd: chunk.usage.cost ?? 0,
        };
      }
    }
    usage ??= estimatedUsage(model, request, written);
    return usage;
  } finally {
    if (!refused) request.onUsage?.(usage ?? estimatedUsage(model, request, written));
  }
}

/**
 * Stream one answer. A model that fails before its first word gives the turn
 * to the next one; after the first word the failure is the caller's, so the
 * person never sees a text start again.
 */
export async function streamOnboardingText(
  request: ModelRequest,
  onText: (text: string) => void,
  models: ManagedModel[] = onboardingModels(),
): Promise<ModelUsage> {
  let lastError: unknown = new OnboardingModelError('no managed model');
  for (const model of models) {
    let started = false;
    try {
      const usage = await streamOne(model, request, (text) => {
        started = true;
        onText(text);
      });
      if (started) return usage;
      lastError = new OnboardingModelError('empty answer');
    } catch (error) {
      if (started || request.signal?.aborted) throw error;
      lastError = error;
    }
    logger.warn('[onboarding-chat] model gave no answer', { model: model.id, error: String(lastError) });
  }
  throw lastError;
}

/** One JSON object. The model may wrap it in prose or a fence: the outermost braces win. */
export async function onboardingJson(
  request: ModelRequest,
  models?: ManagedModel[],
): Promise<{ value: Record<string, unknown>; usage: ModelUsage }> {
  let text = '';
  const usage = await streamOnboardingText(request, (part) => void (text += part), models);
  const parsed: unknown = (() => {
    try {
      return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
    } catch {
      return null;
    }
  })();
  if (!parsed || typeof parsed !== 'object') throw new OnboardingModelError('answer is not JSON');
  return { value: parsed as Record<string, unknown>, usage };
}

/** Whether this deployment can run the chat at all. */
export const onboardingChatAvailable = (): boolean =>
  config.KORTIX_SIGNUP_TRIAL_ENABLED && onboardingModels().length > 0;
