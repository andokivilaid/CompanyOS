import type { Bot, NeedsYouItem } from '@kortix/sdk';
import { useConfigSuggestions, useNeedsYou } from '@kortix/sdk/react';
import { useEffect, useMemo } from 'react';

/**
 * The open change requests of one Agent, each once: what its own work opened
 * (`own`, its needs-you items), and what another Agent or a person opened to
 * change the Agent itself (`all` holds everyone's, `updates` the ids that touch its file). Pure.
 */
export function agentChangeRequests(own: readonly NeedsYouItem[], all: readonly NeedsYouItem[], updates: readonly string[]): NeedsYouItem[] {
  const byId = new Map<string, NeedsYouItem>();
  for (const item of own) if (item.kind === 'change_request') byId.set(item.id, item);
  for (const item of all) if (item.kind === 'change_request' && updates.includes(item.id)) byId.set(item.id, item);
  return [...byId.values()];
}

const NONE: readonly NeedsYouItem[] = [];

/** The change requests of this Agent that wait on the person: the header's count and the panel's Review list read the same ones. */
export function useAgentChangeRequests(projectId: string, bot: Pick<Bot, 'bot_id' | 'agent_name'>, enabled = true): NeedsYouItem[] {
  const own = useNeedsYou(projectId, { bot: bot.bot_id, enabled }).data?.items ?? NONE;
  const all = useNeedsYou(projectId, { enabled }).data?.items ?? NONE;
  // Any open change request can be one of this Agent's file; with none open there is nothing to ask for.
  const open = all.filter((item) => item.kind === 'change_request').map((item) => item.id).join('\n');
  const { data: held, refetch } = useConfigSuggestions(enabled && open ? projectId : null, { path: `/Config/agents/${bot.agent_name}.yaml` });
  // The feed polls, this read does not: it reads again when the open ones change.
  useEffect(() => {
    if (enabled && open) void refetch({ cancelRefetch: false });
  }, [enabled, open, refetch]);
  return useMemo(() => agentChangeRequests(own, all, (held?.suggestions ?? []).map((one) => `cr:${one.change_request.cr_id}`)), [own, all, held]);
}
