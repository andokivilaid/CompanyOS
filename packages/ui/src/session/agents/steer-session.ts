'use client';

import { createSessionPrompt, mintWireMessageId, type SessionPromptPart } from '@kortix/sdk';
import { useMutation } from '@tanstack/react-query';

/**
 * Send a message to another session through the API's prompt route, as a steer:
 * a running turn reads it at its next step, an idle session starts a turn. It
 * needs no runtime of its own, so a host can message a sub-agent or a board row
 * from beside the session that owns the app's runtime.
 */
export function useSteerSession(projectId: string | undefined, options: { onSent?: () => void; onError?: (error: unknown) => void } = {}) {
  return useMutation({
    mutationFn: async ({
      sessionId,
      text,
      files = [],
      ids,
    }: {
      sessionId: string;
      text: string;
      files?: SessionPromptPart[];
      /** The host's own names for the send, so it can match the delivered message. Omitted: minted here. */
      ids?: { clientMessageId: string; messageId: string };
    }) => {
      if (!projectId) throw new Error('No project');
      // Minted with no transcript to place it against: the server places it at delivery.
      const messageId = ids?.messageId ?? mintWireMessageId();
      return createSessionPrompt(projectId, sessionId, {
        clientMessageId: ids?.clientMessageId ?? messageId,
        messageId,
        remintOnDelivery: true,
        delivery: 'steer',
        // Images first, then the words, as the composer orders a prompt's parts.
        parts: [...files, ...(text ? [{ type: 'text' as const, text }] : [])],
        clientSentAtMs: Date.now(),
      });
    },
    onSuccess: () => options.onSent?.(),
    onError: (error) => options.onError?.(error),
  });
}
