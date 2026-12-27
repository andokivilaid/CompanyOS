import * as P from '../rest/projects-client';
import type { SessionBindingContext } from './session-context';

/** A thread's message reactions (flag `channels`). */
export function bindSessionReactions(ctx: SessionBindingContext) {
  const { projectId, sessionId } = ctx;
  return {
    /**
     * React to one of this thread's messages (flag `channels`). `messageKey` is
     * `root`, `reply:<hash>` (`replyMessageKey`) or `question:<id>`. ✅/👍 or
     * ❌/👎 on an open question answers it when one option reads as yes or no.
     */
    react: (messageKey: string, emoji: string) => P.addMessageReaction(projectId, sessionId, { message_key: messageKey, emoji }),
    /** Remove a reaction. One that already answered its question leaves the answer in place. */
    unreact: (messageKey: string, emoji: string) => P.removeMessageReaction(projectId, sessionId, { message_key: messageKey, emoji }),
  };
}
