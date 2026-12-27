/**
 * Hands content shared from another app (`ShareIntentBridge`) to the project
 * home composer of `projectId`, once. It runs after the composer's stored
 * draft is restored, so the share adds to the draft instead of replacing it.
 */
import * as React from 'react';

import type { SharedDraft } from '@/lib/share-intent';
import { useComposerDraftStore } from '@/stores/composer-draft-store';
import { useSharedDraftStore } from '@/stores/shared-draft-store';

export function useSharedDraft(projectId: string, onShared: (draft: SharedDraft) => void): void {
  const pending = useSharedDraftStore((s) => s.pending);
  const onSharedRef = React.useRef(onShared);
  onSharedRef.current = onShared;

  React.useEffect(() => {
    if (!pending || (pending.projectId !== null && pending.projectId !== projectId)) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A tick later: the restored draft has rendered by then.
    const deliver = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (cancelled) return;
        const shared = useSharedDraftStore.getState().take(projectId);
        if (shared) onSharedRef.current(shared);
      }, 0);
    };
    let unsubscribe: (() => void) | undefined;
    if (useComposerDraftStore.persist.hasHydrated()) deliver();
    else unsubscribe = useComposerDraftStore.persist.onFinishHydration(deliver);
    return () => {
      cancelled = true;
      unsubscribe?.();
      clearTimeout(timer);
    };
  }, [pending, projectId]);
}
