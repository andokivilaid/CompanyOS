import type { BotChatSessionRef } from './use-bot-browser';

/** The sessions a terminal can open on: the working ones first, each part newest first (pure). */
export function terminalSessions(sessions: readonly BotChatSessionRef[]): BotChatSessionRef[] {
  const at = (session: BotChatSessionRef) => Date.parse(session.created_at) || 0;
  return [...sessions].sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running') || at(b) - at(a));
}
