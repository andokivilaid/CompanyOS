'use client';

/**
 * React Query bindings for the full v2 agent-config editor (the "agent builder",
 * agent-first spec §2.2). `useAgentConfig` reads an agent's whole `agents.<name>`
 * block; `useUpdateAgentConfig` writes it back to kortix.yaml. On a successful
 * save we write the response into this hook's cache and invalidate the
 * project-detail query the agents list is drawn from, so every surface
 * reflects the fresh manifest.
 */

import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import {
  type AgentConfigBlock,
  type AgentConfigResponse,
  getAgentConfig,
  getProjectCapabilities,
  updateAgentConfig,
} from '@kortix/sdk';
import { contract, invalidateProject, qk } from '@kortix/sdk/react';

export function agentConfigQueryKey(projectId: string, agentName: string) {
  return ['agent-config', projectId, agentName] as const;
}

/**
 * Whether a viewer may change one agent's config. With `path_access` on, the
 * agent-config read names the viewer's level on the agent's file (`access`),
 * and that level decides (manage saves, write saves or suggests, read
 * suggests). Without it, `project.agent.write` decides. Pure.
 */
export function agentConfigCanWrite(
  config: Pick<AgentConfigResponse, 'access'> | undefined,
  agentWrite: boolean,
): boolean {
  return config?.access ? true : agentWrite;
}

/**
 * Keyed on the route's agent name, not on project-detail having listed it, so
 * the agent page runs this read in parallel with detail instead of after it.
 * An agent missing from the manifest answers 404; the global retry policy
 * never retries a 4xx, and the page's not-found state comes from detail.
 * `config` freshness: this app's own save writes the cache (below).
 */
export function useAgentConfig(projectId: string | undefined, agentName: string | undefined) {
  return useQuery({
    queryKey: agentConfigQueryKey(projectId ?? '', agentName ?? ''),
    queryFn: () => getAgentConfig(projectId!, agentName!),
    enabled: !!projectId && !!agentName,
    ...contract('config'),
  });
}

/**
 * Start the agent page's config read before the navigation, on card intent.
 * Same key and freshness as {@link useAgentConfig}, so the page renders from
 * it; a fresh entry is not read again.
 */
export function prefetchAgentConfig(queryClient: QueryClient, projectId: string, agentName: string) {
  void queryClient.prefetchQuery({
    queryKey: agentConfigQueryKey(projectId, agentName),
    queryFn: () => getAgentConfig(projectId, agentName),
    ...contract('config'),
  });
}

type AgentConfigSaveResponse = Awaited<ReturnType<typeof updateAgentConfig>>;

export function applyAgentConfigSaveResponse(
  queryClient: QueryClient,
  projectId: string,
  agentName: string,
  response: AgentConfigSaveResponse,
) {
  queryClient.setQueryData<AgentConfigResponse>(
    agentConfigQueryKey(projectId, agentName),
    (current) => ({
      // The read's other fields (the person's `access` level, A7.2) stay: a save does not change them.
      ...current,
      agent: response.agent,
      schema_version: response.schema_version,
      // A save succeeds only on an editable manifest; the server decides.
      editable: current?.editable ?? true,
      default_agent: current?.default_agent ?? null,
      block: response.block,
    }),
  );
}

/**
 * How every save of a workspace's agents runs. One at a time, whoever started
 * them (`scope`): all of them write kortix.yaml, and a dialog closed and
 * opened again must not race its own earlier save. `onError`: every caller
 * says itself what failed, so the app adds no second, generic toast.
 */
export function agentConfigSaveOptions(projectId: string) {
  return { scope: { id: `agent-config:${projectId}` }, onError: () => {} };
}

/** `options.showErrors: false`: the caller shows the server's reason itself, so the app does not show it too. */
export function useUpdateAgentConfig(projectId: string, agentName: string, options?: { showErrors?: boolean }) {
  const qc = useQueryClient();
  return useMutation({
    ...agentConfigSaveOptions(projectId),
    mutationFn: (block: AgentConfigBlock) => updateAgentConfig(projectId, agentName, block, options),
    onSuccess: (response) => {
      // The save response is the committed block, so the cache takes it as is.
      // A refetch would repeat the forced Git read for data already in hand.
      applyAgentConfigSaveResponse(qc, projectId, agentName, response);
      // The agents list + its per-agent badges come from project-detail.
      void invalidateProject(qc, projectId);
    },
  });
}

export function agentCapabilitiesQueryKey(projectId: string, agentName: string) {
  return ['agent-capabilities', projectId, agentName] as const;
}

/**
 * The project's catalog: every tool, skill and extension any agent can be
 * given (`getProjectCapabilities`). Under the project's key, so adding or
 * removing a skill refreshes it. An agent's grants stay in its draft.
 */
export function useProjectCapabilities(projectId: string, enabled = true) {
  return useQuery({
    queryKey: [...qk.project.scope(projectId), 'capabilities'] as const,
    queryFn: () => getProjectCapabilities(projectId),
    enabled: enabled && !!projectId,
    ...contract('config'),
  });
}
