'use client';

import { useInsertionEffect, useMemo, useSyncExternalStore } from 'react';
import {
  type PromptAttachmentController,
  type PromptAttachmentControllerOptions,
  type PromptAttachmentSnapshot,
  createPromptAttachmentController,
} from '../core/attachments/prompt-attachments';

/** The controller without its lifecycle and store plumbing, which the hook owns. */
export type UsePromptAttachmentsResult = Omit<
  PromptAttachmentController,
  'dispose' | 'subscribe' | 'getSnapshot'
> &
  PromptAttachmentSnapshot;

/**
 * Composer upload state. Uses the host's configured SDK transport; requires no
 * session runtime. The result keeps its identity until the snapshot changes.
 */
export function usePromptAttachments(
  projectId: string | null | undefined,
  options: PromptAttachmentControllerOptions = {},
): UsePromptAttachmentsResult {
  const concurrency = options.concurrency;
  const controller = useMemo(
    () => createPromptAttachmentController(projectId, { concurrency }),
    [projectId, concurrency],
  );
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );

  // Hidden chats keep their controller and draft uploads. React disconnects passive/layout
  // effects when Activity hides a chat, but insertion effects stay attached until unmount.
  // Let consumers transfer saved draft uploads in their unmount microtask first,
  // even when a parent owns the controller and its insertion cleanup runs before theirs.
  useInsertionEffect(
    () => () => queueMicrotask(() => queueMicrotask(() => controller.dispose())),
    [controller],
  );

  return useMemo(
    (): UsePromptAttachmentsResult => ({
      add: controller.add,
      addMany: controller.addMany,
      restore: controller.restore,
      retry: controller.retry,
      remove: controller.remove,
      abort: controller.abort,
      submit: controller.submit,
      reclaim: controller.reclaim,
      whenReady: controller.whenReady,
      forget: controller.forget,
      ...snapshot,
    }),
    [controller, snapshot],
  );
}
