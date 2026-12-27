import type { ModelKey } from '@kortix/sdk/react';
import { isClaudeSubscriptionModel } from './model-tags';

export const NO_MODEL_AVAILABLE_MESSAGE = 'No models available for this session yet.';
export const NO_MODEL_AVAILABLE_ACTION_MESSAGE =
  'Connect a model via provider first or upgrade your Kortix subscription.';

/**
 * Whether the picker may offer a model as a choice: on for the project
 * (`enabled`) and runnable for the caller (`available`). `/model-picker` keeps
 * a model a default names even when its provider is not connected, marked
 * `available: false`, so defaults stay editable; choosing it would only fail
 * after Send ("Connect Codex to use this model.", KRTX-3011).
 */
export function isRunnableModel(model: { enabled?: boolean; available?: boolean }): boolean {
  return model.enabled !== false && model.available !== false;
}

/**
 * What selecting an unavailable model row opens instead of choosing it: the
 * ChatGPT accounts modal for a ChatGPT model when members may connect one,
 * else the provider connection. `null` = the model is runnable.
 */
export function unavailableModelConnection(
  model: { enabled?: boolean; available?: boolean; availability?: 'login' | 'provider'; providerID?: string; provider?: string | null },
  options: { chatGptAvailable: boolean },
): 'chatgpt' | 'claude' | 'provider' | null {
  if (model.available !== false) return null;
  // A Claude subscription model needs the caller's own Claude login, never a project provider.
  if (model.providerID === 'claude-agent' || model.provider === 'claude-agent') return 'claude';
  return model.availability === 'login' && options.chatGptAvailable ? 'chatgpt' : 'provider';
}

/**
 * True when the project offers Claude plan models (`claude-agent`) that the
 * caller cannot run yet: their own Claude sign-in would unlock them. Anthropic
 * API-key models never count; a project that turned Claude models off offers none.
 */
export function claudePlanToConnect(
  models: ReadonlyArray<{ enabled?: boolean; available?: boolean; providerID?: string; provider?: string | null }>,
): boolean {
  return models.some((model) => isClaudeSubscriptionModel(model) && model.available === false && model.enabled !== false);
}

/** Providers that run on a member's own ChatGPT or Claude plan. */
const SUBSCRIPTION_PROVIDER_IDS = new Set(['codex', 'claude-agent']);

/**
 * True when a ChatGPT or Claude plan already serves a runnable model. The
 * composer's connect prompt reads it: once a plan is connected it has nothing
 * left to offer a project that already has Kortix models.
 */
export function hasRunnableSubscriptionModel(
  models: ReadonlyArray<{ enabled?: boolean; available?: boolean; providerID?: string; provider?: string | null }>,
): boolean {
  return models.some(
    (model) =>
      (SUBSCRIPTION_PROVIDER_IDS.has(model.providerID ?? '') ||
        SUBSCRIPTION_PROVIDER_IDS.has(model.provider ?? '')) &&
      isRunnableModel(model),
  );
}

export function resolveAvailableSelectedModel(
  selectedModel: ModelKey | null | undefined,
  isSelectableModel: (model: ModelKey) => boolean,
): ModelKey | null {
  if (!selectedModel) return null;
  return isSelectableModel(selectedModel) ? selectedModel : null;
}

/**
 * The name of the selected model when it cannot read an attached image, else null.
 *
 * Refuses only on an explicit `vision: false`. A model without capability data
 * (a custom provider) is never refused on a guess. Only images are checked: every
 * other file lands in the sandbox, where the agent reads it with tools.
 */
export function modelRejectingAttachedImages({
  files,
  models,
  selectedModel,
}: {
  files: ReadonlyArray<{ isImage: boolean }>;
  models: ReadonlyArray<{
    providerID: string;
    modelID: string;
    modelName: string;
    capabilities?: { vision?: boolean };
  }>;
  selectedModel: ModelKey | null | undefined;
}): string | null {
  if (!selectedModel || !files.some((file) => file.isImage)) return null;
  const model = models.find(
    (candidate) =>
      candidate.providerID === selectedModel.providerID &&
      candidate.modelID === selectedModel.modelID,
  );
  return model?.capabilities?.vision === false ? model.modelName : null;
}

/**
 * Whether this prompt must be refused because the project offers no model.
 *
 * `modelsLoading` is the "the answer is not in yet" input, and while it is
 * true this refuses NOTHING. An absent
 * `selectedModel` means two different things and only one of them is a
 * refusal: "the catalog says none is offered" (refuse) versus "the catalog has
 * not arrived" (wait). Reading the second as the first is what lost prompts on
 * a slow API — see the regression test in `model-availability.test.ts` and
 * `27-desktop-parity.spec.ts`. The sibling `noModelsConnected` tray in
 * `composer/composer.tsx` already gated itself on exactly this flag;
 * this send gate did not, so the tray stayed silent while the send was
 * refused with "No models available for this session yet."
 */
export function isModelRequiredButUnavailable({
  modelRequired,
  selectedModel,
  lockForQuestion,
  modelsLoading = false,
}: {
  modelRequired: boolean;
  selectedModel: ModelKey | null | undefined;
  lockForQuestion: boolean;
  /** The model catalog query is still in flight. */
  modelsLoading?: boolean;
}): boolean {
  if (modelsLoading) return false;
  return modelRequired && !lockForQuestion && !selectedModel;
}

/**
 * What a send does when no model can run it (KRTX-5442). Enter and Send both
 * open the provider setup when this viewer can reach the provider modal, so
 * Send stays clickable in that state. Without the modal (no project, or a host
 * without it) the send is refused with the no-model toast and Send stays off.
 */
export function noModelSendAction({
  modelUnavailable,
  canConnectProvider,
}: {
  modelUnavailable: boolean;
  canConnectProvider: boolean;
}): 'send' | 'open-provider-setup' | 'refuse' {
  if (!modelUnavailable) return 'send';
  return canConnectProvider ? 'open-provider-setup' : 'refuse';
}
