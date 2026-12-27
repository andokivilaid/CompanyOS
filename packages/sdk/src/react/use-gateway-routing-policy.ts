"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  getGatewayRoutingPolicy,
  previewGatewayRoute,
  resetGatewayAgentFallback,
  resetGatewayRoutingPolicy,
  setGatewayAgentFallback,
  setGatewayRoutingPolicy,
  type GatewayFallbackChain,
  type GatewayProjectRoutingPolicy,
  type GatewayRoutePreviewInput,
} from "../core/rest/projects-client";
import { qk } from "./query-keys";

export const gatewayRoutingPolicyKey = (projectId: string | null | undefined) =>
  ["gateway-routing-policy", projectId] as const;

export function useGatewayRoutingPolicy(projectId: string | null | undefined) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: gatewayRoutingPolicyKey(projectId),
    queryFn: () => getGatewayRoutingPolicy(projectId as string),
    enabled: !!projectId,
    retry: false,
  });
  const invalidate = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: gatewayRoutingPolicyKey(projectId) }),
    queryClient.invalidateQueries({ queryKey: qk.project.modelAccess(projectId ?? '') }),
  ]);
  // Agent chains save on every pick: one scope sends them in the order they were made.
  const agentScope = { id: `gateway-agent-fallback:${projectId}` };

  return Object.assign(query, {
    /** @deprecated True for every project: the LLM gateway is the only model path. Removed in the next major. */
    llmGatewayEnabled: !!projectId,
    set: useMutation({
      mutationKey: gatewayRoutingPolicyKey(projectId),
      mutationFn: (policy: GatewayProjectRoutingPolicy) =>
        setGatewayRoutingPolicy(projectId as string, policy),
      onSuccess: invalidate,
    }),
    reset: useMutation({
      mutationKey: gatewayRoutingPolicyKey(projectId),
      mutationFn: () => resetGatewayRoutingPolicy(projectId as string),
      onSuccess: invalidate,
    }),
    /** Give one agent its own fallback chain, in place of the workspace's. */
    setAgent: useMutation({
      scope: agentScope,
      mutationFn: (input: { agentName: string; chain: GatewayFallbackChain }) =>
        setGatewayAgentFallback(projectId as string, input.agentName, input.chain),
      onSuccess: invalidate,
    }),
    /** Remove one agent's own chain, so it inherits the workspace's again. */
    resetAgent: useMutation({
      scope: agentScope,
      mutationFn: (agentName: string) => resetGatewayAgentFallback(projectId as string, agentName),
      onSuccess: invalidate,
    }),
    preview: useMutation({
      mutationFn: (input: GatewayRoutePreviewInput) =>
        previewGatewayRoute(projectId as string, input),
    }),
  });
}
