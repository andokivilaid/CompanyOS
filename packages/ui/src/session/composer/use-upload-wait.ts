'use client';

import type { SessionPromptPart } from '@kortix/sdk';
import { useCallback, useState } from 'react';

import type { AttachmentSubmission } from './attachment-submission';

/**
 * A first send's wait for its uploads. While it lasts `cancelSend` ends it:
 * `whenReady` rejects with an `AbortError`, which refuses the send, so the
 * composer gets its draft back. The uploads go on in the tray.
 */
export function useUploadWait(): {
  whenReady: (attachments?: AttachmentSubmission) => Promise<SessionPromptPart[]>;
  /** Set only while a send waits. */
  cancelSend: (() => void) | undefined;
} {
  const [wait, setWait] = useState<AbortController | null>(null);
  const whenReady = useCallback(async (attachments?: AttachmentSubmission) => {
    if (!attachments || attachments.readyAtSend) return attachments?.whenReady() ?? [];
    const controller = new AbortController();
    setWait(controller);
    try {
      return await attachments.whenReady({ signal: controller.signal });
    } finally {
      setWait((current) => (current === controller ? null : current));
    }
  }, []);
  return { whenReady, cancelSend: wait ? () => wait.abort() : undefined };
}
