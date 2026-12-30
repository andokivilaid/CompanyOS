'use client';

import type { Bot, NeedsYouItem } from '@kortix/sdk';
import type { JSONContent } from '@tiptap/core';
import { useEffect, useState } from 'react';

import { useUiViewerId } from '../../providers/ui-provider';
import { readDraft } from '../../session/composer/draft/composer-draft-store';

/** What a person does with something that waits on them. */
export type NeedsVerb = 'answer' | 'approve' | 'review';

/** The verb of a waiting item: a question is answered, a permission approved, work reviewed. Pure. */
export function needsVerb(kind: NeedsYouItem['kind']): NeedsVerb {
  if (kind === 'question') return 'answer';
  if (kind === 'review' || kind === 'change_request' || kind === 'goal' || kind === 'task_ready') return 'review';
  return 'approve';
}

/** An Agent with nothing new for this long is quiet (ms). */
export const QUIET_AFTER_MS = 30 * 86_400_000;

/** An Agent nobody talked to for a month, with nothing going on. Pure. */
export function isQuiet(bot: Pick<Bot, 'last_message' | 'updated_at' | 'unread' | 'working_count' | 'needs_you_count' | 'status'>, now: number): boolean {
  if (bot.unread || (bot.working_count ?? 0) > 0 || (bot.needs_you_count ?? 0) > 0 || bot.status === 'working' || bot.status === 'waiting') return false;
  const at = Date.parse(bot.last_message?.at ?? bot.updated_at ?? '');
  return !Number.isNaN(at) && now - at > QUIET_AFTER_MS;
}

/** `items` in the order of `held` (ids); one that `held` does not know keeps its place at the end. Pure. */
export function inHeldOrder<T>(items: readonly T[], held: readonly string[] | null, idOf: (item: T) => string): T[] {
  if (!held) return [...items];
  const at = new Map(held.map((id, index) => [id, index]));
  return [...items].sort((a, b) => (at.get(idOf(a)) ?? held.length) - (at.get(idOf(b)) ?? held.length));
}

/** The words of a composer document, in one line. Pure. */
export function documentText(node: JSONContent): string {
  if (node.type === 'text') return node.text ?? '';
  if (node.type === 'hardBreak') return ' ';
  const label = node.attrs?.label as unknown;
  if (!node.content) return typeof label === 'string' ? `@${label}` : '';
  return node.content.map(documentText).join(node.type === 'doc' ? ' ' : '');
}

/** The draft store's scope of an Agent's chat (`BotThreadedChat`). */
export const agentChatScope = (botId: string) => `agent-chat:${botId}`;

/** The message the person left unsent in an Agent's chat; null for none, and while that chat is open. */
export function useAgentDraft(botId: string, open: boolean): string | null {
  const viewerId = useUiViewerId();
  const [draft, setDraft] = useState<string | null>(null);
  useEffect(() => {
    if (open || !viewerId) return setDraft(null);
    // The composer of a chat just left writes its last words as it goes: read after it.
    const timer = setTimeout(() => {
      const stored = readDraft({ kind: 'session', sessionId: agentChatScope(botId) }, viewerId);
      setDraft(stored ? documentText(stored.doc).replace(/\s+/g, ' ').trim() || null : null);
    }, 0);
    return () => clearTimeout(timer);
  }, [botId, open, viewerId]);
  return draft;
}
