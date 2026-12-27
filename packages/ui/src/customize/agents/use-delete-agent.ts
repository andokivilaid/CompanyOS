'use client';

import { ApiError, type Bot } from '@kortix/sdk';
import { qk, useDeleteBot } from '@kortix/sdk/react';
import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { createElement, useCallback } from 'react';

import { useTranslations } from '../../i18n';
import { agentConfigSaveOptions } from '../../internal/hooks/projects/use-agent-config';
import { BotMarkTile } from '../../internal/components/bot-mark';
import { uiRoutes } from '../../lib/routes';
import { errorToast, progressToast, successToast } from '../../primitives/toast';
import { useUiPathname, useUiRouter } from '../../providers/ui-provider';

/**
 * Resolves when the agent saves this workspace has out are done. They run one
 * at a time (`agentConfigSaveOptions`), so an empty one waits for those before
 * it. A save writes the whole agent: one that landed after its delete would
 * bring the agent back.
 */
export function agentSavesDone(queryClient: QueryClient, projectId: string): Promise<void> {
  return queryClient
    .getMutationCache()
    .build(queryClient, { ...agentConfigSaveOptions(projectId), mutationFn: async () => {} })
    .execute(undefined);
}

/**
 * Delete an agent, with nothing for the person to wait on: it leaves the
 * sidebar at once, its open page closes, and one toast per agent says
 * Deleting, then Deleted. The next agent can be deleted straight away; the
 * server saves deletes that run together in one go. A refusal says why, and
 * the agent is back in its place.
 */
export function useDeleteAgent(projectId: string) {
  const t = useTranslations('agentSettings.dialog');
  const queryClient = useQueryClient();
  const { mutateAsync } = useDeleteBot(projectId);
  const router = useUiRouter();
  const pathname = useUiPathname();
  return useCallback(
    async (agent: { slug: string; name: string }) => {
      const { slug, name } = agent;
      const id = `agent-delete-${projectId}-${slug}`;
      const page = uiRoutes().bots?.(projectId, slug);
      const home = uiRoutes().bots?.(projectId) ?? uiRoutes().project(projectId);
      if (page && pathname && (pathname === page || pathname.startsWith(`${page}/`))) router.push(home);
      // Its own face works in the toast: read before the delete takes it off the list.
      const bot = queryClient
        .getQueriesData<Bot[]>({ queryKey: qk.project.botLists(projectId) })
        .flatMap(([, list]) => list ?? [])
        .find((entry) => entry.bot_id === slug);
      const face = { bot_id: slug, color: bot?.color, avatar: bot?.avatar, status: 'working' as const };
      progressToast(t('deleting', { name }), { id, icon: createElement(BotMarkTile, { bot: face }) });
      try {
        await agentSavesDone(queryClient, projectId);
        await mutateAsync(slug);
        successToast(t('deleted', { name }), { id });
      } catch (error) {
        const code = error instanceof ApiError ? error.code : undefined;
        const reason =
          code === 'bot_is_default'
            ? t('deleteIsDefault')
            : code === 'bot_triggers_need_delete'
              ? t('deleteTriggersForbidden', { name })
              : t('deleteFailed', { name });
        errorToast(reason, { id });
      }
    },
    [mutateAsync, pathname, projectId, queryClient, router, t],
  );
}
