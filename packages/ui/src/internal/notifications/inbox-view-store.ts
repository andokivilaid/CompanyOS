import { type InboxFilters, type InboxGrouping, type InboxOrder, NO_INBOX_FILTERS } from '@kortix/shared/notification-inbox';
import { create } from 'zustand';

/** How the Inbox is filtered and arranged. In memory, so Back from an opened row finds the list as it was. */
export const useInboxViewStore = create<{ filters: InboxFilters; order: InboxOrder; group: InboxGrouping }>(() => ({
  filters: NO_INBOX_FILTERS,
  order: 'newest',
  group: 'status',
}));

export const setInboxFilters = (next: Partial<InboxFilters>) =>
  useInboxViewStore.setState((state) => ({ filters: { ...state.filters, ...next } }));

export const clearInboxFilters = () => useInboxViewStore.setState({ filters: NO_INBOX_FILTERS });
