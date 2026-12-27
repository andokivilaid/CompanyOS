'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';

import {
  addMessageReaction,
  getAgentFeedback,
  listMessageReactions,
  removeMessageReaction,
  type MessageReactionGroup,
  type MessageReactionResult,
} from '../core/rest/projects-client';
import { contract } from './query-contracts';
import { qk } from './query-keys';

/** One reaction toggle, as `reactionsAfterToggle` applies it to a cached list. */
export interface MessageReactionToggle {
  sessionId: string;
  messageKey: string;
  emoji: string;
  viewerId: string;
  add: boolean;
  /** On the agent's latest reply, ✅/👍 or ❌/👎 also answers the agent "yes" or "no" (`MessageReactionInput.confirm`). */
  confirm?: boolean;
}

/**
 * The list with one plain reaction added or removed, so the chip moves before
 * the server answers. Pick groups (answers and votes) are left to the server.
 * Pure; exported for tests.
 */
export function reactionsAfterToggle(
  list: MessageReactionGroup[] | undefined,
  toggle: MessageReactionToggle,
): MessageReactionGroup[] | undefined {
  if (!list) return list;
  const matches = (group: MessageReactionGroup) =>
    group.session_id === toggle.sessionId && group.message_key === toggle.messageKey && group.emoji === toggle.emoji && group.option === null;
  const existing = list.find(matches);
  if (toggle.add) {
    if (existing?.user_ids.includes(toggle.viewerId)) return list;
    if (existing) {
      return list.map((group) => (group === existing ? { ...group, count: group.count + 1, user_ids: [...group.user_ids, toggle.viewerId] } : group));
    }
    return [
      ...list,
      { session_id: toggle.sessionId, message_key: toggle.messageKey, emoji: toggle.emoji, count: 1, user_ids: [toggle.viewerId], option: null },
    ];
  }
  if (!existing?.user_ids.includes(toggle.viewerId)) return list;
  const user_ids = existing.user_ids.filter((id) => id !== toggle.viewerId);
  if (user_ids.length === 0) return list.filter((group) => group !== existing);
  return list.map((group) => (group === existing ? { ...group, count: user_ids.length, user_ids } : group));
}

/**
 * The reactions on a set of threads (flag `channels`), one request for the
 * whole set. Polled every 15 s while mounted; a toggle updates it at once.
 */
export function useMessageReactions(projectId: string, sessionIds: readonly string[], options?: { enabled?: boolean }) {
  const ids = useMemo(() => [...new Set(sessionIds)].sort().slice(0, 100), [sessionIds]);
  const enabled = Boolean(projectId) && ids.length > 0 && options?.enabled !== false;
  return useQuery({
    queryKey: qk.project.reactions(projectId, ids),
    queryFn: () => listMessageReactions(projectId, ids),
    enabled,
    ...contract('volatile'),
    refetchInterval: enabled ? 15_000 : false,
  });
}

/**
 * Add or remove a reaction. The chip moves at once in every cached reaction
 * list of the project; the lists refetch when the server answers. An answer
 * (✅/👍 or ❌/👎 on a question) also refetches the open asks.
 */
export function useReactToMessage(projectId: string, viewerId: string | null) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (toggle: Omit<MessageReactionToggle, 'viewerId'>): Promise<MessageReactionResult | null> => {
      const input = { message_key: toggle.messageKey, emoji: toggle.emoji };
      if (toggle.add) return addMessageReaction(projectId, toggle.sessionId, toggle.confirm ? { ...input, confirm: true } : input);
      await removeMessageReaction(projectId, toggle.sessionId, input);
      return null;
    },
    onMutate: async (toggle) => {
      if (!viewerId) return;
      const scope = qk.project.reactionsScope(projectId);
      await queryClient.cancelQueries({ queryKey: scope });
      queryClient.setQueriesData<MessageReactionGroup[]>({ queryKey: scope }, (list) => reactionsAfterToggle(list, { ...toggle, viewerId }));
    },
    onSettled: (result) => {
      void queryClient.invalidateQueries({ queryKey: qk.project.reactionsScope(projectId) });
      if (result?.answer) {
        void queryClient.invalidateQueries({ queryKey: qk.project.asks(projectId) });
        void queryClient.invalidateQueries({ queryKey: qk.project.needsInput(projectId) });
      }
    },
  });
}

/** 👍/👎 counts on an agent's replies in the last 30 days (flag `channels`). */
export function useAgentFeedback(projectId: string, agentName: string, options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: qk.project.agentFeedback(projectId, agentName),
    queryFn: () => getAgentFeedback(projectId, agentName),
    enabled: Boolean(projectId && agentName) && options?.enabled !== false,
    ...contract('inventory'),
  });
}
