'use client';

import { ApiError, type Bot, modelRefToKey, resolveComposerModel } from '@kortix/sdk';
import { flattenModels, modelKeyToWire, modelProviderMode, useModelDefaults, useRuntimeProviders, useUpdateBot } from '@kortix/sdk/react';
import { useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';

import { behaviorBlock, withBehaviorKey } from '../../customize/sections/view/agent-editor';
import { useTranslations } from '../../i18n';
import { agentConfigQueryKey, useAgentConfig, useUpdateAgentConfig } from '../../internal/hooks/projects/use-agent-config';
import { useHeldWriteToast } from '../../internal/lib/held-write-toast';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectPageCans } from '../../internal/lib/use-project-can';
import { ModelSelector } from '../../session/models/model-selector';

/**
 * The model the Agent runs, one click from the chat: the session's model
 * selector, above the composer card and outside it. The pick is the Agent's
 * own model (`Bot.model`, the setting in the Agent's settings), so it holds
 * for every session the chat starts after it. With no pick the trigger names
 * the model the composer resolves for the Agent: its default, else the first
 * model the workspace can run.
 *
 * Thinking is the Agent's own level too (`behavior.variant` in its config, the
 * Thinking effort of its Model settings): the popover's right-hand pane, shown
 * when the model publishes levels. Auto clears it.
 *
 * A person who may not configure the Agent sees the model and cannot open it.
 *
 * My Kortix is built in and has no config block to write: its model is the
 * workspace's default for that Agent (`PUT /model-defaults`, scope `agent`),
 * so changing it takes `project.model.write`. It has no Thinking level.
 */
export function BotModelSwitcher({ projectId, bot }: { projectId: string; bot: Pick<Bot, 'bot_id' | 'model' | 'access' | 'builtin'> }) {
  const t = useTranslations('botPage');
  const update = useUpdateBot(projectId);
  const queryClient = useQueryClient();
  const defaults = useModelDefaults(projectId);
  const { data: providers, isLoading } = useRuntimeProviders();
  const models = useMemo(() => flattenModels(providers, { providerMode: modelProviderMode(providers) }), [providers]);
  // The composer's own order: the Agent's pick, the default that resolves for it, then the first model the workspace can run.
  const selected =
    resolveComposerModel({
      models,
      providers,
      picks: [bot.model ? modelRefToKey(bot.model) : undefined],
      serverDefault: defaults.resolveDefaultFor(bot.bot_id),
      globalDefault: defaults.accountDefault,
    }).model ?? null;
  const config = useAgentConfig(projectId, bot.bot_id);
  const saveConfig = useUpdateAgentConfig(projectId, bot.bot_id, { showErrors: false });
  const heldToast = useHeldWriteToast();
  const block = config.data?.block ? behaviorBlock(config.data.block) : undefined;
  const picked = selected ? models.find((m) => m.providerID === selected.providerID && m.modelID === selected.modelID) : undefined;
  const variants = picked?.variants ? Object.keys(picked.variants) : undefined;
  const builtin = bot.builtin === true;
  const mayWriteModels = useProjectPageCans(projectId)[PROJECT_ACTIONS.PROJECT_MODEL_WRITE]?.allowed === true;
  const readOnly = builtin ? !mayWriteModels : !bot.access.configure;
  // The save writes the whole block back: only from a block read after the last model change, or it would undo it.
  const canSetThinking =
    !readOnly && !builtin && !!block && config.data?.editable !== false && !config.isFetching && !update.isPending && !saveConfig.isPending;
  // Only a server answer has a reason to show: a dropped connection's message is the browser's own.
  // Caught on the promise, not in a `mutate` callback: those do not run once the person left the chat.
  const saveFailed = (error: unknown) =>
    heldToast.toastWriteFailure(error, error instanceof ApiError && error.data && error.message ? error.message : t('chat.modelSaveFailed'));

  return (
    <ModelSelector
      models={models}
      modelsLoading={isLoading}
      providers={providers}
      selectedModel={selected}
      projectId={projectId}
      // Inside the input card, beside the voice button: a quiet ghost control, as the card's other buttons.
      triggerVariant="ghost"
      triggerClassName="text-muted-foreground hover:text-foreground rounded-full"
      triggerLabelClassName="max-w-32"
      disabled={readOnly}
      reasoning={{
        variants,
        selectedVariant: block?.behavior?.variant ?? null,
        onVariantChange: canSetThinking
          ? (variant) => {
              if ((variant ?? null) === (block.behavior?.variant ?? null)) return;
              const savedHadBehavior = block.behavior !== undefined;
              void saveConfig.mutateAsync(withBehaviorKey(block, 'variant', variant ?? undefined, savedHadBehavior)).catch(saveFailed);
            }
          : undefined,
      }}
      defaultControls={{ accountDefault: defaults.accountDefault ?? null, onSetAccountDefault: (model) => void defaults.setAccountDefault(model) }}
      onSelect={(model) => {
        if (readOnly) return;
        if (builtin) {
          // The hook shows its own failure toast.
          void (model ? defaults.setAgentDefault(bot.bot_id, model) : defaults.clearAgentDefault(bot.bot_id)).catch(() => undefined);
          return;
        }
        const next = model ? modelKeyToWire(model) : null;
        if (next === (bot.model ?? null)) return;
        void update
          .mutateAsync({ botId: bot.bot_id, input: { model: next } })
          .catch(saveFailed)
          .finally(() => void queryClient.invalidateQueries({ queryKey: agentConfigQueryKey(projectId, bot.bot_id) }));
      }}
    />
  );
}
