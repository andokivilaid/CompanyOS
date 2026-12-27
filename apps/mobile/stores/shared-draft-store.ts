/**
 * Content shared into Kortix from another app, waiting for a project home's
 * composer (`components/share/ShareIntentBridge.tsx` holds it, `ProjectHome`
 * takes it). In memory only: a share survives the sign-in detour, not an app
 * restart.
 */
import { create } from 'zustand';

import type { SharedDraft } from '@/lib/share-intent';

export interface PendingSharedDraft extends SharedDraft {
  /** The project whose home takes it; null until the bridge picks one (any home takes it then). */
  projectId: string | null;
}

interface SharedDraftState {
  pending: PendingSharedDraft | null;
  hold: (draft: SharedDraft) => void;
  target: (projectId: string) => void;
  clear: () => void;
  /** Takes the pending draft for `projectId`, or null when none is for it. */
  take: (projectId: string) => SharedDraft | null;
}

export const useSharedDraftStore = create<SharedDraftState>()((set, get) => ({
  pending: null,
  hold: (draft) => set({ pending: { ...draft, projectId: null } }),
  target: (projectId) => set((state) => (state.pending ? { pending: { ...state.pending, projectId } } : state)),
  clear: () => set({ pending: null }),
  take: (projectId) => {
    const pending = get().pending;
    if (!pending || (pending.projectId !== null && pending.projectId !== projectId)) return null;
    set({ pending: null });
    return { text: pending.text, files: pending.files };
  },
}));
