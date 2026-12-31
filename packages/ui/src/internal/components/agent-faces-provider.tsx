'use client';

import { getProjectDetail, listBots, type AgentConfigResponse, type Bot, type ProjectDetail } from '@kortix/sdk';
import { contract, qk, useFeatureFlag } from '@kortix/sdk/react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useCallback, useMemo, useSyncExternalStore, type ReactNode } from 'react';

import { AgentFacesContext, type AgentFace, type AgentFaces } from './agent-faces';

/** The first element of `agentConfigQueryKey` (`internal/hooks/projects/use-agent-config.ts`). */
const AGENT_CONFIG_KEY = 'agent-config';

const inventory = contract('inventory');

/** Module-level, so React Query keeps the same object while no face changes. */
function rosterFaces(bots: Bot[]): Record<string, AgentFace> {
  return Object.fromEntries(
    bots.map((bot) => [bot.bot_id, { color: bot.color ?? null, avatar: bot.avatar ?? null, builtin: bot.builtin === true }]),
  );
}

/** Every agent of the workspace, with nothing set: its slug gives its face. */
function declaredFaces(detail: ProjectDetail): Record<string, AgentFace> {
  return Object.fromEntries((detail.config?.agents ?? []).map((agent) => [agent.name, {}]));
}

/** The faces in the agent configs the page already read, as one string: equal strings are equal faces. */
function configFacesJson(queryClient: QueryClient, projectId: string): string {
  const faces: Record<string, AgentFace> = {};
  for (const [key, data] of queryClient.getQueriesData<AgentConfigResponse>({ queryKey: [AGENT_CONFIG_KEY, projectId] })) {
    const behavior = data?.block?.behavior;
    if (data) faces[String(key[2])] = { color: behavior?.color ?? null, avatar: behavior?.avatar ?? null };
  }
  return JSON.stringify(faces);
}

/**
 * Gives every agent mark below it the avatar and color the person set. Mounted
 * once per workspace. It reads the sidebar's own cache entry
 * (`useBots(projectId, { archived: true })`) and the shell's workspace detail,
 * without a poll of its own, so a save or a refresh of an entry reaches every
 * mark. The roster lists primary agents only: another agent's saved face comes
 * from its config, once the page read it.
 */
export function AgentFacesProvider({ projectId, children }: { projectId: string; children: ReactNode }) {
  const queryClient = useQueryClient();
  const flag = useFeatureFlag(projectId, 'kortix_v2_ux');
  const { data: roster } = useQuery({
    queryKey: qk.project.botList(projectId, true),
    queryFn: () => listBots(projectId, { archived: true }),
    enabled: flag.enabled,
    ...inventory,
    // A failed roster with no list beside it still heals, at a pace slower than the poll of `useBots`: with one, only that poll reads.
    refetchInterval: (query) =>
      typeof inventory.refetchInterval === 'function' && inventory.refetchInterval(query) ? inventory.staleTime : false,
    select: rosterFaces,
  });

  const { data: declared } = useQuery({
    queryKey: qk.project.detail(projectId),
    queryFn: () => getProjectDetail(projectId),
    ...contract('config'),
    select: declaredFaces,
  });

  const subscribe = useCallback(
    (onChange: () => void) =>
      queryClient.getQueryCache().subscribe((event) => {
        const { queryKey } = event.query;
        if (queryKey[0] === AGENT_CONFIG_KEY && queryKey[1] === projectId) onChange();
      }),
    [queryClient, projectId],
  );
  const configsJson = useSyncExternalStore(
    subscribe,
    () => configFacesJson(queryClient, projectId),
    () => '{}',
  );

  const faces = useMemo<AgentFaces>(
    () => ({ ...declared, ...(JSON.parse(configsJson) as Record<string, AgentFace>), ...roster }),
    [declared, configsJson, roster],
  );
  return <AgentFacesContext value={faces}>{children}</AgentFacesContext>;
}
