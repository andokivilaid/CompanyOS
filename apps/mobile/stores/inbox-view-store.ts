/**
 * How the Inbox is filtered, sorted and grouped. In memory: a row opened from
 * the Inbox replaces the page, and coming back finds the list as it was. A
 * relaunch starts unfiltered. Sign-out resets it (`resetUserStores`).
 */
import { create } from 'zustand';

import { DEFAULT_INBOX_VIEW, type InboxView } from '@/lib/notifications/inbox-menu';

interface InboxViewState {
  view: InboxView;
  setView: (view: InboxView) => void;
  reset: () => void;
}

export const useInboxViewStore = create<InboxViewState>()((set) => ({
  view: DEFAULT_INBOX_VIEW,
  setView: (view) => set({ view }),
  reset: () => set({ view: DEFAULT_INBOX_VIEW }),
}));
