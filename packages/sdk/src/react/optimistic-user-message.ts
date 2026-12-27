import { ascendingId, useSyncStore } from '../browser/stores/sync-store';
import type { Message, Part } from '../core/runtime/runtime-types';

/**
 * The optimistic user message behind `beginOptimisticSend` and `beginOptimisticPlainTextSend`,
 * a leaf because `use-session-send.ts` imports FROM `use-session.ts`. Blank text adds no part;
 * an omitted `partId` is minted only for a part that is added.
 */
export function addOptimisticUserMessage(
  sessionId: string,
  messageId: string,
  text: string,
  partId?: string,
): void {
  const parts: Part[] = text.trim()
    ? [
        {
          id: partId ?? ascendingId('prt'),
          sessionID: sessionId,
          messageID: messageId,
          type: 'text' as const,
          text,
        },
      ]
    : [];
  // Minimal optimistic stub — omits `agent`/`model` (required on the real
  // `UserMessage`) since the server fills those in; same stub-message
  // convention used by the sync store's own SSE handlers.
  const info = {
    id: messageId,
    sessionID: sessionId,
    role: 'user',
    // No `time.created`: display order is by the BOX's `time.created`
    // (`compareMessagesForDisplay`), and a stub stamped from the browser's
    // clock sorted ABOVE real messages whenever the box ran behind it. An
    // untimed stub is "the newest thing the user did", on every clock.
    time: {},
  } as unknown as Message;
  useSyncStore.getState().optimisticAdd(sessionId, info, parts);
}
