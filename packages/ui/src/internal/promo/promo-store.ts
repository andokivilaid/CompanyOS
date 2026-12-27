import { create } from 'zustand';
import { persist } from 'zustand/middleware';

import { createSafeJSONStorage } from '../lib/storage/managed-storage';

export type PromoId = 'desktop' | 'phone' | 'mcp' | 'chrome' | 'computer' | 'backup';

/** What a dialog sets up. */
export type SetupId = Extract<PromoId, 'chrome' | 'mcp' | 'computer'>;

/** A new session tip waits this long after the last one, so two sessions in a row never both show one. */
export const TIP_QUIET_MS = 24 * 60 * 60 * 1000;

/** What this browser put away before the cards and the tips shared one record. Read once, never written. */
const LEGACY_KEYS: Partial<Record<PromoId, string>> = {
  desktop: 'kortix.download-app-promo.dismissed',
  phone: 'kortix.phone-app-promo.dismissed',
  mcp: 'kortix.mcp-promo.dismissed',
  chrome: 'kortix.chrome-promo.dismissed',
  computer: 'kortix.computer-promo.dismissed',
};

function legacyCards(): PromoId[] {
  try {
    return (Object.keys(LEGACY_KEYS) as PromoId[]).filter((id) => window.localStorage.getItem(LEGACY_KEYS[id]!) === '1');
  } catch {
    return [];
  }
}

const union = (a: readonly PromoId[], b: readonly PromoId[]): PromoId[] => [...new Set([...a, ...b])];

interface PromoState {
  /** The sidebar cards this browser put away or followed. */
  cards: PromoId[];
  /** The session tips it closed or followed. */
  tips: PromoId[];
  /** The last tip shown, and where. */
  lastTip: { id: PromoId; sessionId: string; at: number } | null;
  /** The tip on screen now. Its card steps aside, so one page never says a thing twice. Not kept. */
  tipOnScreen: PromoId | null;
  /** Opens the set-up of Chrome, a chat app or this computer. The sidebar holds those dialogs, so it is null without one. Not kept. */
  openSetup: ((id: SetupId) => void) | null;
  offerSetup: (openSetup: ((id: SetupId) => void) | null) => void;
  closeCards: (ids: readonly PromoId[]) => void;
  closeTip: (id: PromoId) => void;
  /** Its button was pressed: neither the card nor the tip has anything left to say. */
  follow: (id: PromoId) => void;
  tipShown: (id: PromoId, sessionId: string) => void;
  tipLeft: () => void;
}

/**
 * What this browser has already been shown: the sidebar's promo cards and the
 * tips inside sessions. Kept across a sign-out (`KEEP_STORAGE_KEYS`), like the
 * mobile introduction, so it registers no sign-out reset.
 */
export const usePromoStore = create<PromoState>()(
  persist(
    (set) => ({
      cards: legacyCards(),
      tips: [],
      lastTip: null,
      tipOnScreen: null,
      openSetup: null,
      offerSetup: (openSetup) => set({ openSetup }),
      closeCards: (ids) => set((state) => ({ cards: union(state.cards, ids) })),
      closeTip: (id) => set((state) => ({ tips: union(state.tips, [id]) })),
      follow: (id) => set((state) => ({ cards: union(state.cards, [id]), tips: union(state.tips, [id]) })),
      tipShown: (id, sessionId) =>
        set((state) =>
          state.lastTip?.id === id && state.lastTip.sessionId === sessionId
            ? { tipOnScreen: id }
            : {
                tipOnScreen: id,
                lastTip: { id, sessionId, at: Date.now() },
                // The last one had its day, so the next session gets the next thing.
                tips: state.lastTip ? union(state.tips, [state.lastTip.id]) : state.tips,
              },
        ),
      tipLeft: () => set({ tipOnScreen: null }),
    }),
    {
      name: 'kortix.promos',
      storage: createSafeJSONStorage(),
      version: 1,
      partialize: ({ cards, tips, lastTip }) => ({ cards, tips, lastTip }),
    },
  ),
);

/** Whether tip `id` may show in this session now: never closed, never shown in another session, and no other tip in the last day. */
export function tipAllowed(
  state: Pick<PromoState, 'tips' | 'lastTip'>,
  id: PromoId,
  sessionId: string,
  now: number,
): boolean {
  if (state.tips.includes(id)) return false;
  const last = state.lastTip;
  if (last?.id === id) return last.sessionId === sessionId;
  return !last || now - last.at >= TIP_QUIET_MS;
}
