import type { BotMessage } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import type { QueryClient } from '@tanstack/react-query';

/** How often the chat reads after a decision (ms). */
export const FOLLOW_READ_MS = 2_500;
/** How long it reads for the Agent's words at most (ms): a session that sleeps takes about a minute to wake and answer. */
export const FOLLOW_MAX_MS = 90_000;

/** Whether an ask that was open has left: decided, dismissed or expired. Pure. */
export function askLeft(before: readonly string[], now: readonly string[]): boolean {
  const open = new Set(now);
  return before.some((id) => !open.has(id));
}

/** The `seq` of the Agent's newest message in the cached chat; -1 while there is none. */
function newestAgentSeq(client: QueryClient, projectId: string, botId: string): number {
  const data = client.getQueryData<{ pages: { messages: BotMessage[] }[] }>(qk.project.botMessages(projectId, botId));
  return Math.max(-1, ...(data?.pages ?? []).flatMap((page) => page.messages.filter((message) => message.author === 'agent').map((message) => message.seq)));
}

/**
 * Read the chat and its messages until the Agent answers a decision, at most
 * `FOLLOW_MAX_MS` long. The Agent hears a decision as a message to its
 * session: the person wrote nothing and no worker runs yet, so the chat, idle
 * by its own rules, would not read the answer. Returns the stop.
 */
export function followDecision(client: QueryClient, projectId: string, botId: string): () => void {
  const from = newestAgentSeq(client, projectId, botId);
  const read = () => {
    void client.invalidateQueries({ queryKey: qk.project.botChat(projectId, botId) });
    void client.invalidateQueries({ queryKey: qk.project.botMessages(projectId, botId) });
  };
  let left = Math.floor(FOLLOW_MAX_MS / FOLLOW_READ_MS);
  const timer = setInterval(() => {
    left -= 1;
    if (left < 0 || newestAgentSeq(client, projectId, botId) > from) clearInterval(timer);
    else read();
  }, FOLLOW_READ_MS);
  return () => clearInterval(timer);
}
