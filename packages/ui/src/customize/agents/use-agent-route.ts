'use client';

/**
 * Where one agent's requests go when its model cannot take them: its own
 * backups, or the route it inherits. The agent page and the Routing tab read
 * and save it here. Every change saves at once, with an Undo.
 */

import {
  type GatewayFallbackChain,
  modelRefToKey,
  previewGatewayRoute,
  type RuntimeAgentConfig,
} from '@kortix/sdk';
import {
  gatewayRoutingPolicyKey,
  modelKeyToWire,
  useGatewayRoutingPolicy,
  useModelDefaults,
} from '@kortix/sdk/react';
import { useIsFetching, useIsMutating, useQueries, useQueryClient } from '@tanstack/react-query';

import { useTranslations } from '../../i18n';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { errorToast, undoToast } from '../../primitives/toast';
import { ROUTING_TOAST } from '../sections/view/gateway/routing-parts';

/** `own`: the agent's backups. `exception`: a rule for its model. `workspace`: everything else. */
export type AgentRouteSource = 'own' | 'exception' | 'workspace';

export function useAgentRoute({
  projectId,
  agentName,
  label,
  pinnedModel,
}: {
  projectId: string;
  agentName: string;
  /** The agent's name as people read it. */
  label: string;
  /** The model pinned in the agent's config, when there is one. */
  pinnedModel?: RuntimeAgentConfig['model'];
}) {
  const t = useTranslations('gatewayRouting');
  const queryClient = useQueryClient();
  const canWrite = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_MODEL_WRITE).allowed === true;
  const routing = useGatewayRoutingPolicy(projectId);
  const defaults = useModelDefaults(projectId);

  // The last pick shows at once; a failed save falls back to what is stored.
  const stored = routing.data?.agents?.[agentName] ?? null;
  const saving = routing.setAgent.isPending ? routing.setAgent.variables : undefined;
  const own = saving?.agentName === agentName ? saving.chain : stored;

  // Unknown until the defaults load: the workspace default must not stand in for the agent's own model.
  const defaultsKey = ['model-defaults', projectId];
  const modelKnown = !!pinnedModel || !!defaults.data;
  const model = pinnedModel ? modelRefToKey(pinnedModel) : defaults.resolveDefaultFor(agentName);
  const workspaceModel = modelKnown ? routing.data?.effective.defaultModel : undefined;
  const primary = (model ? modelKeyToWire(model) : workspaceModel) || null;
  // The preview carries no agent session, so it answers the route this agent inherits.
  const targets = primary && routing.data ? [...new Set([primary, ...(own?.models ?? [])])] : [];
  const previews = useQueries({
    // One entry per model, so one model's route never stands in for another's.
    // Under the policy's key, so every routing change refreshes it.
    queries: targets.map((requestedModel) => ({
      queryKey: [...gatewayRoutingPolicyKey(projectId), 'agent-preview', requestedModel],
      queryFn: () => previewGatewayRoute(projectId, { requestedModel, imageInput: false }),
      retry: false,
    })),
  });

  // An own chain starts as a copy of the route on screen, so it waits until that route is settled.
  const routingKey = gatewayRoutingPolicyKey(projectId);
  const reads = useIsFetching({ queryKey: routingKey }) + useIsFetching({ queryKey: defaultsKey });
  const saves = useIsMutating({ mutationKey: routingKey }) + useIsMutating({ mutationKey: defaultsKey });
  const settled = reads + saves === 0;

  // The first target is the primary: its route is what the agent inherits.
  const primaryPreview = previews[0];
  const failed = modelKnown ? !!primaryPreview?.isError : !defaults.isLoading;
  const route = failed ? undefined : primaryPreview?.data?.route;
  const workspaceChain = modelKnown ? routing.data?.effective.defaultFallback : undefined;
  const inherited: GatewayFallbackChain | undefined = primary
    ? route && { models: route.fallbackModels, fallbackOn: route.fallbackOn }
    : workspaceChain;
  const availability: Record<string, boolean> = Object.fromEntries(
    previews.flatMap(({ data }) => (data?.models ?? []).map((entry) => [entry.model, entry.available])),
  );
  const source: AgentRouteSource = own
    ? 'own'
    : route?.policyId.startsWith('project:exact:')
      ? 'exception'
      : 'workspace';

  const onError = (error: Error) => errorToast(error.message);
  const restore = (chain: GatewayFallbackChain | null) =>
    chain
      ? routing.setAgent.mutate({ agentName, chain }, { onError })
      : routing.resetAgent.mutate(agentName, { onError });
  const saved = (message: string) => () =>
    undoToast(message, {
      id: ROUTING_TOAST,
      undoLabel: t('undo'),
      onUndo: () => restore(own),
    });

  return {
    /** False until the workspace policy loads. */
    ready: !!routing.data,
    canWrite,
    primary,
    own,
    chain: own ?? inherited,
    source,
    availability,
    /** The inherited route could not be read, and there is no own chain to show. */
    failed: failed && !own,
    canCopy: !!inherited && settled,
    resetting: routing.resetAgent.isPending || routing.setAgent.isPending,
    retry: () =>
      void (modelKnown
        ? primaryPreview?.refetch()
        : queryClient.invalidateQueries({ queryKey: defaultsKey })),
    save: (chain: GatewayFallbackChain) =>
      routing.setAgent.mutate(
        { agentName, chain },
        { onSuccess: saved(t('agentSaved', { agent: label })), onError },
      ),
    copyInherited: () => {
      if (!inherited) return;
      const models = inherited.models.filter((wire) => wire !== primary);
      routing.setAgent.mutate(
        { agentName, chain: { ...inherited, models } },
        { onSuccess: saved(t('agentSaved', { agent: label })), onError },
      );
    },
    reset: () =>
      routing.resetAgent.mutate(agentName, {
        onSuccess: saved(t('agentFollows', { agent: label })),
        onError,
      }),
  };
}

export type AgentRoute = ReturnType<typeof useAgentRoute>;
