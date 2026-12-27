/**
 * `/find`: search this session's transcript, OpenCode's find-in-session.
 * `/find <text>` jumps to the newest message that contains it; `/find` again
 * steps to older matches. The composer asks (`requestFind`); the transcript
 * of that session answers (`onFindRequest`) and scrolls the match into view.
 */

import type { SessionLogMessage } from '@kortix/sdk';

type Listener = (query: string) => void;

// replica-local: listeners in this TUI process, by session.
const listeners = new Map<string, Set<Listener>>();

export function requestFind(sessionId: string, query: string): boolean {
  const set = listeners.get(sessionId);
  if (!set || set.size === 0) return false;
  for (const listener of set) listener(query);
  return true;
}

export function onFindRequest(sessionId: string, listener: Listener): () => void {
  const set = listeners.get(sessionId) ?? new Set<Listener>();
  set.add(listener);
  listeners.set(sessionId, set);
  return () => {
    set.delete(listener);
    if (set.size === 0) listeners.delete(sessionId);
  };
}

/** A message's searchable text: what the person and the agent wrote. */
export function messageSearchText(message: SessionLogMessage): string {
  return message.blocks
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('\n');
}

/** The ids of messages that contain `query` (case-insensitive), newest first. */
export function findMatches(messages: readonly SessionLogMessage[], query: string): string[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  return messages
    .filter((message) => messageSearchText(message).toLowerCase().includes(needle))
    .map((message) => message.message_id)
    .reverse();
}

/** Where the next `/find` goes: a new query starts at the newest match, the same one steps back. */
export function nextFind(
  previous: { query: string; index: number } | null,
  query: string,
  count: number,
): { query: string; index: number } | null {
  if (count === 0) return null;
  const effective = query.trim() || previous?.query || '';
  if (!effective) return null;
  if (previous && previous.query === effective) return { query: effective, index: (previous.index + 1) % count };
  return { query: effective, index: 0 };
}
