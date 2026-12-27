'use client';

/**
 * What agents may do on connectors: per agent × connector, the accounts it
 * runs as and the rule set of each (`agent_connector_access`). The agent
 * page's Connectors view and a connector's Agents tab read the same cells, so
 * they always agree, and write through the one `setAgentConnectorAccess`.
 */

import {
  getAgentConfig,
  getAgentConnectorAccess,
  listConnectorAccess,
  setAgentConnectorAccess,
  setAgentScope,
  type AgentConnectorAccessInput,
} from '@kortix/sdk';
import { qk, useFeatureFlag } from '@kortix/sdk/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';

import { withConnectorGrant } from '../connectors/agent-access';

const accessKey = (projectId: string) => ['connector-access', projectId] as const;

export function useAgentConnectorAccess(projectId: string, agentName: string) {
  return useQuery({
    queryKey: [...accessKey(projectId), 'agent', agentName],
    queryFn: () => getAgentConnectorAccess(projectId, agentName),
    retry: false,
  });
}

/**
 * The connectors whose default account is one the caller is not shown
 * (another member's private account, `has_hidden_default`, AD53): the agent
 * page says each runs as another member's account. Flag on or off, as the
 * API answers it; an older API sends no field and lists none.
 */
export function useHiddenDefaultConnectors(projectId: string, agentName: string) {
  const cells = useAgentConnectorAccess(projectId, agentName).data?.connectors;
  return useMemo(() => (cells ?? []).filter((cell) => cell.has_hidden_default === true), [cells]);
}

export function useConnectorAccess(projectId: string, slug: string) {
  return useQuery({
    queryKey: [...accessKey(projectId), 'connector', slug],
    queryFn: () => listConnectorAccess(projectId, slug),
    retry: false,
  });
}

/**
 * Save one agent × connector. `remove` drops its access rows and takes the
 * connector out of its kortix.yaml grant too (read from the merged agent
 * config, imports included), so the connector leaves the agent entirely.
 */
export function useSaveConnectorAccess(projectId: string) {
  const queryClient = useQueryClient();
  // With `path_access` on, the agent's file holds both: one save drops the accounts and the grant (one version, A7.7).
  const pathAccess = useFeatureFlag(projectId, 'path_access').enabled;
  return useMutation({
    mutationFn: async (input: {
      agent: string;
      slug: string;
      accounts: AgentConnectorAccessInput[];
      /** The project's connector slugs, to list the rest when the grant is `all`. */
      remove?: { allSlugs: readonly string[] };
    }) => {
      const saved = await setAgentConnectorAccess(
        projectId,
        input.agent,
        input.slug,
        input.accounts,
        input.remove && pathAccess ? { revoke: { allSlugs: input.remove.allSlugs } } : undefined,
      );
      if (!input.remove) return;
      // The API dropped the connector in the same save, or the agent keeps an account it does not show (`false`).
      if (saved.revoked !== undefined) return;
      const { block } = await getAgentConfig(projectId, input.agent);
      const current = block?.connectors;
      const list = current === 'all' ? 'all' : Array.isArray(current) ? current : [];
      if (list !== 'all' && !list.includes(input.slug)) return;
      await setAgentScope(projectId, input.agent, {
        connectors: withConnectorGrant({ connectors: list, policySets: {}, kortix: 'off' }, input.slug, false, input.remove.allSlugs),
      });
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: accessKey(projectId) });
      void queryClient.invalidateQueries({ queryKey: qk.project.detail(projectId) });
    },
  });
}
