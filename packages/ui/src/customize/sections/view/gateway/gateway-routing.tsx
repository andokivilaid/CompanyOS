'use client';

/**
 * Routing — where a request goes when its model can't take it.
 *
 * This file owns the state: the workspace policy, saved on every edit
 * (`use-saved-policy.ts`), the debounced provider-availability preview, and
 * reset. `routing-roster.tsx` draws it; `routing-agents.tsx` draws and saves
 * each agent's own route.
 */

import {
  modelKeyToWire,
  qk,
  useGatewayRoutingPolicy,
  useModelDefaults,
  useProjectModelPickerCatalog,
  useProjectModels,
} from '@kortix/sdk/react';
import type { GatewayProjectRoutingPolicy } from '@kortix/sdk';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';

import { useTranslations } from '../../../../i18n';
import { cn } from '../../../../internal/lib/utils';
import { Button } from '../../../../primitives/button';
import { ConfirmDialog } from '../../../../primitives/confirm-dialog';
import { SettingsEmpty } from '../../../../primitives/settings-row';
import { Skeleton } from '../../../../primitives/skeleton';
import { dismissToast, errorToast, successToast, undoToast } from '../../../../primitives/toast';
import { GenerationControlsPanel } from './generation-controls';
import {
  type FallbackMode,
  isSelectableModel,
  MAX_FALLBACKS,
  MAX_RULES,
  ROUTING_TOAST,
  type RoutingModel,
} from './routing-parts';
import { RoutingRoster } from './routing-roster';
import { useSavedPolicy } from './use-saved-policy';

export { moveFallback } from './routing-parts';
export type { FallbackMode } from './routing-parts';

type ValidationDraft = Pick<
  GatewayProjectRoutingPolicy,
  'defaultModel' | 'defaultFallback' | 'rules'
>;

export function fallbackModeForPolicy(
  fallback: GatewayProjectRoutingPolicy['defaultFallback'],
): FallbackMode {
  if (fallback === null) return 'inherit';
  return fallback.models.length === 0 ? 'disabled' : 'custom';
}

export function validateRoutingDraft(
  draft: ValidationDraft,
  fallbackMode: FallbackMode = fallbackModeForPolicy(draft.defaultFallback),
): string | null {
  const validateChain = (primary: string | null, models: string[]) => {
    if (models.length > MAX_FALLBACKS)
      return `A fallback chain can contain at most ${MAX_FALLBACKS} models.`;
    if (new Set(models).size !== models.length) return 'Each fallback model can only appear once.';
    if (primary && models.includes(primary))
      return 'A fallback chain cannot include the primary model.';
    return null;
  };
  if (
    fallbackMode === 'custom' &&
    (!draft.defaultFallback || draft.defaultFallback.models.length === 0)
  ) {
    return 'A custom fallback chain needs at least one model.';
  }
  if (draft.defaultFallback) {
    const issue = validateChain(draft.defaultModel, draft.defaultFallback.models);
    if (issue) return issue;
  }
  if (draft.rules.length > MAX_RULES)
    return `A project can contain at most ${MAX_RULES} overrides.`;
  const primaries = new Set<string>();
  for (const rule of draft.rules) {
    if (!rule.model) return 'Every override needs a primary model.';
    if (primaries.has(rule.model)) return 'Each primary model can only have one override.';
    primaries.add(rule.model);
    const issue = validateChain(rule.model, rule.fallbackModels);
    if (issue) return issue;
  }
  return null;
}

/**
 * The deduped, order-stable set of model wire ids the routing draft
 * references: the resolved primary, the vision override, the default
 * fallback chain, and every per-model rule's primary + fallback chain.
 * Feeds the debounced routing-policy/preview availability check so a user
 * can't unknowingly save a chain that routes to a disconnected provider.
 */
export function collectPreviewTargets(
  policy: Pick<GatewayProjectRoutingPolicy, 'visionModel' | 'defaultFallback' | 'rules'>,
  primaryModel: string | null,
): string[] {
  const targets = new Set<string>();
  const track = (model: string | null | undefined) => {
    if (model && model !== 'auto') targets.add(model);
  };
  track(primaryModel);
  track(policy.visionModel);
  if (policy.defaultFallback) policy.defaultFallback.models.forEach(track);
  for (const rule of policy.rules) {
    track(rule.model);
    rule.fallbackModels.forEach(track);
  }
  return [...targets];
}

/**
 * The policy without a chain that falls back to its own first model: a default
 * changed after the chain was set can match one of its backups, and the API
 * refuses that.
 */
export function withoutPrimary(
  policy: GatewayProjectRoutingPolicy,
  primaryModel: string,
): GatewayProjectRoutingPolicy {
  return {
    ...policy,
    defaultFallback: policy.defaultFallback && {
      ...policy.defaultFallback,
      models: policy.defaultFallback.models.filter((wire) => wire !== primaryModel),
    },
    rules: policy.rules.map((rule) => ({
      ...rule,
      fallbackModels: rule.fallbackModels.filter((wire) => wire !== rule.model),
    })),
  };
}

export function editablePolicySignature(policy: GatewayProjectRoutingPolicy): string {
  // The shared header owns defaultModel. A successful header change refetches
  // this document, but must not replace unsaved fallback (or vision) edits
  // made on this screen.
  return JSON.stringify({
    visionModel: policy.visionModel,
    defaultFallback: policy.defaultFallback,
    rules: policy.rules,
    modelGenerationConfig: policy.modelGenerationConfig ?? {},
  });
}

/**
 * Whether the "Advanced" disclosure (vision override + per-model generation
 * defaults) should start OPEN for this policy. Advanced is collapsed by
 * default — it holds fine-tuning, not the primary routing decision — but a
 * project that already sets a vision override or any generation parameter
 * must not have that config hidden behind an extra click the moment someone
 * opens the tab.
 */
export function hasAdvancedRoutingConfig(
  policy: Pick<GatewayProjectRoutingPolicy, 'visionModel' | 'modelGenerationConfig'>,
): boolean {
  if (policy.visionModel) return true;
  const config = policy.modelGenerationConfig;
  if (!config) return false;
  return Object.values(config).some((entry) => entry && Object.keys(entry).length > 0);
}

export function GatewayRouting({
  projectId,
  canWrite,
  projectDefaultPending,
}: {
  projectId: string;
  canWrite: boolean;
  projectDefaultPending: boolean;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const t = useTranslations('gatewayRouting');
  const queryClient = useQueryClient();
  const routing = useGatewayRoutingPolicy(projectId);
  const modelDefaults = useModelDefaults(projectId);
  const catalogModels = useProjectModels(projectId);
  const pickerCatalog = useProjectModelPickerCatalog(projectId);
  const [resetOpen, setResetOpen] = useState(false);
  const [availability, setAvailability] = useState<Record<string, boolean>>({});
  const previewRequestId = useRef(0);

  const projectDefaultWire = modelDefaults.projectDefault
    ? modelKeyToWire(modelDefaults.projectDefault)
    : null;
  const primaryModel = projectDefaultWire ?? routing.data?.effective.defaultModel ?? '';

  const { draft, edit } = useSavedPolicy({
    stored: routing.data?.project,
    signature: editablePolicySignature,
    save: async (policy) => {
      // The shared header owns the default model: send the one it shows, never the draft's.
      const defaultModel = modelDefaults.data ? projectDefaultWire : policy.defaultModel;
      const next = withoutPrimary({ ...policy, defaultModel }, primaryModel);
      const issue = validateRoutingDraft({ ...next, defaultModel: primaryModel });
      if (issue) throw new Error(issue);
      await routing.set.mutateAsync(next);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['model-defaults', projectId] }),
        queryClient.invalidateQueries({ queryKey: qk.project.modelPicker(projectId) }),
      ]);
    },
    onSaved: (undo) =>
      undoToast(t('saved'), { id: ROUTING_TOAST, undoLabel: t('undo'), onUndo: undo }),
    onError: (error) =>
      errorToast(error instanceof Error ? error.message : tI18nComplete.raw('text4501be681694')),
  });

  // An Undo that outlives this tab could write over a change made somewhere else.
  useEffect(() => () => dismissToast(ROUTING_TOAST), []);

  const previewRoute = routing.preview.mutateAsync;

  // Debounced availability preview: whenever the draft's referenced models
  // change, ask the gateway which of them currently have a connected
  // provider so the route can say which backup would be skipped.
  useEffect(() => {
    if (!draft || !primaryModel) {
      setAvailability({});
      return;
    }
    const targets = collectPreviewTargets(draft, primaryModel);
    const requestId = ++previewRequestId.current;
    const timer = setTimeout(() => {
      Promise.all(
        targets.map(async (model) => {
          try {
            const result = await previewRoute({
              requestedModel: model,
              imageInput: false,
            });
            const match = result.models.find((entry) => entry.model === model);
            // Fail open: an unresolved lookup shouldn't paint an unrelated model as broken.
            return [model, match?.available ?? true] as const;
          } catch {
            // A preview request failure (network, auth) isn't evidence the
            // provider is disconnected — don't surface a false warning.
            return [model, true] as const;
          }
        }),
      ).then((entries) => {
        if (previewRequestId.current !== requestId) return; // superseded by a newer edit
        setAvailability(Object.fromEntries(entries));
      });
    }, 400);
    return () => clearTimeout(timer);
  }, [draft, primaryModel, previewRoute]);

  const models = useMemo(() => {
    const byWire = new Map<string, RoutingModel>();
    for (const model of catalogModels) {
      const wire = modelKeyToWire(model);
      if (wire !== 'auto') byWire.set(wire, model);
    }
    const current = draft
      ? [
          draft.defaultModel,
          ...(draft.defaultFallback?.models ?? []),
          ...draft.rules.flatMap((rule) => [rule.model, ...rule.fallbackModels]),
        ]
      : [];
    for (const wire of current) {
      if (!wire || wire === 'auto' || byWire.has(wire)) continue;
      byWire.set(wire, {
        providerID: 'kortix',
        providerName: 'Kortix',
        modelID: wire,
        modelName: wire,
      });
    }
    return [...byWire.values()].sort((a, b) => a.modelName.localeCompare(b.modelName));
  }, [catalogModels, draft]);

  if (routing.isError) {
    return (
      <SettingsEmpty
        action={
          <Button variant="outline" onClick={() => routing.refetch()}>
            {tI18nComplete.raw('text942087cc2d41')}
          </Button>
        }
      >
        {tI18nComplete.raw('textb728bd912cde')}
      </SettingsEmpty>
    );
  }

  if (routing.isPending || !draft || !routing.data) {
    return (
      <div className="space-y-8">
        {['h-14', 'h-40', 'h-14'].map((height, index) => (
          <div key={index} className="space-y-3">
            <Skeleton className="h-8 w-24 motion-reduce:animate-none" />
            <Skeleton className={cn('rounded-xl motion-reduce:animate-none sm:-mx-4', height)} />
          </div>
        ))}
      </div>
    );
  }

  const { effective, platform, project } = routing.data;
  const writable = canWrite && routing.data.capabilities?.write !== false;
  // Edits queue behind a save by themselves; only these change what an edit would be made of.
  const busy = routing.reset.isPending || projectDefaultPending || modelDefaults.isLoading;

  const setMode = (mode: FallbackMode) => {
    if (mode === fallbackModeForPolicy(draft.defaultFallback)) return;
    if (mode === 'inherit') return edit({ ...draft, defaultFallback: null });
    if (mode === 'disabled') {
      return edit({ ...draft, defaultFallback: { models: [], fallbackOn: 'transient' } });
    }
    const others = models
      .filter(isSelectableModel)
      .map((model) => modelKeyToWire(model))
      .filter((wire) => wire !== primaryModel);
    // No model id is hardcoded: the platform fallback already follows the
    // served lineup; otherwise take the first other model.
    const inherited = effective.defaultFallback.models.filter((wire) => others.includes(wire));
    const start = inherited.length ? inherited.slice(0, MAX_FALLBACKS) : others.slice(0, 1);
    if (!start.length) return errorToast(t('noModels'));
    edit({
      ...draft,
      defaultFallback: { models: start, fallbackOn: effective.defaultFallback.fallbackOn },
    });
  };

  return (
    <>
      <RoutingRoster
        projectId={projectId}
        models={models}
        availability={availability}
        primaryModel={primaryModel}
        mode={fallbackModeForPolicy(draft.defaultFallback)}
        chain={draft.defaultFallback ?? effective.defaultFallback}
        rules={draft.rules}
        visionModel={draft.visionModel}
        // What "Auto" resolves to: the inherited model, not this project's own
        // override (choosing Auto clears that override).
        autoVisionModel={(project.visionModel ? platform.visionModel : effective.visionModel) ?? null}
        generationControls={
          <GenerationControlsPanel
            model={primaryModel}
            catalogModel={pickerCatalog?.models?.[primaryModel]}
            value={draft.modelGenerationConfig?.[primaryModel]}
            disabled={!writable || busy}
            onChange={(next) =>
              edit(
                {
                  ...draft,
                  modelGenerationConfig: { ...draft.modelGenerationConfig, [primaryModel]: next },
                },
                { wait: 600 },
              )
            }
          />
        }
        writable={Boolean(writable)}
        busy={busy}
        onMode={setMode}
        onChain={(defaultFallback) => edit({ ...draft, defaultFallback })}
        onRules={(rules) => edit({ ...draft, rules })}
        onVisionModel={(visionModel) => edit({ ...draft, visionModel })}
        onReset={() => setResetOpen(true)}
      />

      <ConfirmDialog
        open={resetOpen}
        onOpenChange={setResetOpen}
        title={tI18nComplete.raw('text7918f9e61a56')}
        description={tI18nComplete.raw('textaf87e03f3626')}
        confirmLabel={tI18nComplete.raw('textf665e07f2a78')}
        confirmVariant="destructive"
        isPending={routing.reset.isPending}
        onConfirm={() =>
          routing.reset.mutate(undefined, {
            onSuccess: () => {
              setResetOpen(false);
              dismissToast(ROUTING_TOAST);
              void queryClient.invalidateQueries({ queryKey: ['model-defaults', projectId] });
              successToast(tI18nComplete.raw('textd70047735b1c'));
            },
            onError: (error) =>
              errorToast(
                error instanceof Error ? error.message : tI18nComplete.raw('text71ea14bcd4ab'),
              ),
          })
        }
      />
    </>
  );
}
