/**
 * Tab store — persists open tabs and navigation history across app restarts.
 *
 * Supports two tab types:
 * - Session tabs (chat sessions identified by session ID)
 * - Page tabs (Review, Browser, a project's page, …: `PAGE_TABS`)
 */

import { create, type StoreApi } from 'zustand';
import { persist, type PersistStorage, type StorageValue } from 'zustand/middleware';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { sanitizeLastViewed, type LastViewed } from '@/lib/session/last-viewed-thread';

/** Hard caps so persisted tab metadata stays bounded regardless of usage age. */
export const MAX_SESSION_HISTORY = 50;
export const MAX_TAB_STATE_ENTRIES = 30;
export const MAX_TAB_SCOPES = 20;
export const TAB_PERSIST_DEBOUNCE_MS = 500;

function capHistory(
  history: string[],
  historyIndex: number,
): { sessionHistory: string[]; historyIndex: number } {
  if (history.length <= MAX_SESSION_HISTORY) return { sessionHistory: history, historyIndex };
  const drop = history.length - MAX_SESSION_HISTORY;
  const nextHistory = history.slice(drop);
  const nextIndex = Math.max(0, Math.min(nextHistory.length - 1, historyIndex - drop));
  return { sessionHistory: nextHistory, historyIndex: nextIndex };
}

function appendHistory(
  history: string[],
  historyIndex: number,
  entry: string,
): { sessionHistory: string[]; historyIndex: number } {
  const currentEntry = historyIndex >= 0 ? history[historyIndex] : undefined;
  if (currentEntry === entry) return { sessionHistory: history, historyIndex };
  const next = [...history.slice(0, historyIndex + 1), entry];
  const capped = next.length > MAX_SESSION_HISTORY ? next.slice(next.length - MAX_SESSION_HISTORY) : next;
  return { sessionHistory: capped, historyIndex: capped.length - 1 };
}

function setLruEntry<V>(record: Record<string, V>, key: string, value: V, max: number): Record<string, V> {
  const next: Record<string, V> = {};
  const keys = Object.keys(record);
  const overflow = keys.length + (key in record ? 0 : 1) - max;
  let skipped = 0;
  for (const k of keys) {
    if (k === key) continue;
    if (skipped < overflow) {
      skipped += 1;
      continue;
    }
    next[k] = record[k];
  }
  next[key] = value;
  return next;
}

function capLruRecord<V>(record: Record<string, V>, max: number): Record<string, V> {
  const keys = Object.keys(record);
  if (keys.length <= max) return record;
  const next: Record<string, V> = {};
  for (const k of keys.slice(keys.length - max)) {
    next[k] = record[k];
  }
  return next;
}

// Debounced JSON persistence adapter: holds only the latest `StorageValue`
// reference in memory and defers `JSON.stringify` + `AsyncStorage.setItem`
// until writes settle (500ms) or the app backgrounds (`app/_layout.tsx` calls
// `flushTabStorePersistence`).
let pendingWrite: { name: string; value: StorageValue<Partial<TabState>> } | null = null;
let pendingTimer: ReturnType<typeof setTimeout> | null = null;

/** Immediately serialize and write any pending debounced tab-store update. */
export function flushTabStorePersistence(): void {
  if (pendingTimer !== null) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
  }
  const write = pendingWrite;
  pendingWrite = null;
  if (!write) return;
  try {
    void AsyncStorage.setItem(write.name, JSON.stringify(write.value)).catch(() => {});
  } catch {
    // Ignore serialization/storage errors so backgrounding never throws.
  }
}

function cancelPendingPersistence(): void {
  if (pendingTimer !== null) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
  }
  pendingWrite = null;
}

const debouncedTabStorage: PersistStorage<Partial<TabState>> = {
  getItem: async (name) => {
    if (pendingWrite?.name === name) {
      return pendingWrite.value;
    }
    const raw = await AsyncStorage.getItem(name);
    if (raw == null) return null;
    try {
      return JSON.parse(raw) as StorageValue<Partial<TabState>>;
    } catch {
      return null;
    }
  },
  setItem: (name, value) => {
    pendingWrite = { name, value };
    if (pendingTimer !== null) clearTimeout(pendingTimer);
    pendingTimer = setTimeout(() => {
      flushTabStorePersistence();
    }, TAB_PERSIST_DEBOUNCE_MS);
  },
  removeItem: (name) => {
    cancelPendingPersistence();
    return AsyncStorage.removeItem(name);
  },
};

// ---------------------------------------------------------------------------
// Page tab definitions
// ---------------------------------------------------------------------------

export interface PageTab {
  id: string;       // e.g. "page:files"
  label: string;    // e.g. "Files"
}

/**
 * All known page tabs. A page with no entry point is deleted, not kept here
 * (COR-156). Entry points: Review and Apps (drawer), Browser (a preview card or tool
 * link), Files (the drawer's `files` route), and project Settings / Schedules
 * / Secrets / Members (sub-pages).
 */
export const PAGE_TABS: Record<string, PageTab> = {
  'page:browser':           { id: 'page:browser',           label: 'Browser' },
  'page:apps':              { id: 'page:apps',              label: 'Apps' },
  'page:secrets-nav':       { id: 'page:secrets-nav',       label: 'Secrets' },
  'page:schedules':         { id: 'page:schedules',         label: 'Triggers' },
  'page:review':            { id: 'page:review',            label: 'Review' },
  'page:goals':             { id: 'page:goals',             label: 'Goals' },
  'page:files-nav':         { id: 'page:files-nav',         label: 'Files' },
  'page:settings':          { id: 'page:settings',          label: 'Settings' },
  'page:members':           { id: 'page:members',           label: 'Members' },
  'page:versions':          { id: 'page:versions',          label: 'Versions' },
};

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

/** The per-scope (per-project) slice of tab state. */
interface TabScopeSnapshot {
  activeSessionId: string | null;
  activePageId: string | null;
  openTabIds: string[];
  openPageIds: string[];
  openTabOrder: string[];
  sessionHistory: string[];
  historyIndex: number;
  tabStateById: Record<string, Record<string, unknown>>;
}

const emptyScope = (): TabScopeSnapshot => ({
  activeSessionId: null,
  activePageId: null,
  openTabIds: [],
  openPageIds: [],
  openTabOrder: [],
  sessionHistory: [],
  historyIndex: -1,
  tabStateById: {},
});

interface TabState {
  /** Currently active session/tab ID (null = dashboard or page tab) */
  activeSessionId: string | null;
  /** Currently active page tab ID (null = session or dashboard) */
  activePageId: string | null;
  /** List of open tab IDs (session IDs) */
  openTabIds: string[];
  /** List of open page tab IDs */
  openPageIds: string[];
  /** Combined open tabs (sessions + pages) ordered by when they were opened */
  openTabOrder: string[];
  /** Navigation history (session IDs, page IDs, and __dashboard__) */
  sessionHistory: string[];
  /** Current position in history */
  historyIndex: number;
  /** Per-tab ephemeral UI state (scroll positions, view state, etc.) */
  tabStateById: Record<string, Record<string, unknown>>;
  /** Which scope (project id, or 'home') the flat fields above belong to. */
  scopeKey: string | null;
  /** Saved tab state for every other scope, keyed by project id / 'home'. */
  scopes: Record<string, TabScopeSnapshot>;
  /** Per project: the session last on screen, or home (lib/session/last-viewed-thread). */
  lastViewed: Record<string, LastViewed>;

  navigateToSession: (sessionId: string | null) => void;
  navigateToPage: (pageId: string) => void;
  closeTab: (tabId: string) => void;
  closeAllTabs: () => void;
  goBack: () => void;
  goForward: () => void;
  setTabState: (tabId: string, patch: Record<string, unknown>) => void;
  clearTabState: (tabId: string) => void;
  /**
   * Open a project's tab scope on its home: snapshots the current flat state
   * under the old scope key and hydrates the flat state from the new scope
   * (empty for a never-visited project). Open tabs and history are remembered
   * PER PROJECT; the active page or thread is not. Opening a project, again
   * or after a restart, always shows project home.
   */
  setScope: (key: string) => void;
  /** Record what a project shows: a project session id, or null for home or a page. */
  rememberViewed: (projectId: string, sessionId: string | null, at: number) => void;
  /** Sign-out: drop every scope, tab, history entry, and tab state. */
  reset: () => void;
}

/**
 * Activate the history entry at `newIndex`: restore its dashboard, page, or
 * session, reopening the tab if it was closed. goBack and goForward own only
 * the boundary guard and the index arithmetic; this owns the entry branches.
 */
const activateHistoryEntry = (
  set: StoreApi<TabState>['setState'],
  get: StoreApi<TabState>['getState'],
  newIndex: number,
) => {
  const entry = get().sessionHistory[newIndex];

  if (entry === '__dashboard__') {
    set({
      historyIndex: newIndex,
      activeSessionId: null,
      activePageId: null,
    });
    return;
  }

  if (entry?.startsWith('page:')) {
    const { openPageIds, openTabOrder } = get();
    const nextOpenPageIds = openPageIds.includes(entry)
      ? openPageIds
      : [...openPageIds, entry];
    const nextOpenTabOrder = openTabOrder.includes(entry)
      ? openTabOrder
      : [...openTabOrder, entry];
    set({
      historyIndex: newIndex,
      activeSessionId: null,
      activePageId: entry,
      openPageIds: nextOpenPageIds,
      openTabOrder: nextOpenTabOrder,
    });
    return;
  }

  if (!entry) return;

  const { openTabIds, openTabOrder } = get();
  const nextOpenTabIds = openTabIds.includes(entry)
    ? openTabIds
    : [...openTabIds, entry];
  const nextOpenTabOrder = openTabOrder.includes(entry)
    ? openTabOrder
    : [...openTabOrder, entry];

  set({
    historyIndex: newIndex,
    activeSessionId: entry,
    activePageId: null,
    openTabIds: nextOpenTabIds,
    openTabOrder: nextOpenTabOrder,
  });
};

export const useTabStore = create<TabState>()(
  persist(
    (set, get, api) => ({
      activeSessionId: null,
      activePageId: null,
      openTabIds: [],
      openPageIds: [],
      openTabOrder: [],
      sessionHistory: [],
      historyIndex: -1,
      tabStateById: {},
      scopeKey: null,
      scopes: {},
      lastViewed: {},

      setScope: (key) => {
        const s = get();
        const home = { activeSessionId: null, activePageId: null };

        // Reopening the same project: only drop the active page or thread.
        if (s.scopeKey === key) {
          set(home);
          return;
        }

        // Migration / first run: no scope owned the flat state yet — adopt it
        // as this scope's state so pre-scoping tabs aren't lost.
        if (!s.scopeKey) {
          set({ scopeKey: key, ...home });
          return;
        }

        // Snapshot the outgoing scope (LRU-capped), hydrate the incoming one.
        const next = s.scopes[key] ?? emptyScope();
        const scopes = setLruEntry(
          s.scopes,
          s.scopeKey,
          {
            activeSessionId: null,
            activePageId: null,
            openTabIds: s.openTabIds,
            openPageIds: s.openPageIds,
            openTabOrder: s.openTabOrder,
            sessionHistory: s.sessionHistory,
            historyIndex: s.historyIndex,
            tabStateById: s.tabStateById,
          },
          MAX_TAB_SCOPES,
        );
        set({
          scopeKey: key,
          scopes,
          openTabIds: next.openTabIds,
          openPageIds: next.openPageIds,
          openTabOrder: next.openTabOrder,
          sessionHistory: next.sessionHistory,
          historyIndex: next.historyIndex,
          tabStateById: next.tabStateById,
          ...home,
        });
      },

      navigateToSession: (sessionId) => {
        set((state) => {
          const entry = sessionId ?? '__dashboard__';
          const { sessionHistory: nextHistory, historyIndex: nextIndex } = appendHistory(
            state.sessionHistory,
            state.historyIndex,
            entry,
          );

          if (!sessionId) {
            return {
              activeSessionId: null,
              activePageId: null,
              sessionHistory: nextHistory,
              historyIndex: nextIndex,
            };
          }

          const newOpenTabIds = state.openTabIds.includes(sessionId)
            ? state.openTabIds
            : [...state.openTabIds, sessionId];
          const newOpenTabOrder = state.openTabOrder.includes(sessionId)
            ? state.openTabOrder
            : [...state.openTabOrder, sessionId];

          return {
            activeSessionId: sessionId,
            activePageId: null,
            openTabIds: newOpenTabIds,
            openTabOrder: newOpenTabOrder,
            sessionHistory: nextHistory,
            historyIndex: nextIndex,
          };
        });
      },

      navigateToPage: (pageId) => {
        set((state) => {
          const newOpenPageIds = state.openPageIds.includes(pageId)
            ? state.openPageIds
            : [...state.openPageIds, pageId];
          const newOpenTabOrder = state.openTabOrder.includes(pageId)
            ? state.openTabOrder
            : [...state.openTabOrder, pageId];

          const { sessionHistory: nextHistory, historyIndex: nextIndex } = appendHistory(
            state.sessionHistory,
            state.historyIndex,
            pageId,
          );

          return {
            activeSessionId: null,
            activePageId: pageId,
            openPageIds: newOpenPageIds,
            openTabOrder: newOpenTabOrder,
            sessionHistory: nextHistory,
            historyIndex: nextIndex,
          };
        });
      },

      closeTab: (tabId) => {
        set((state) => {
          const nextOpenTabOrder = state.openTabOrder.filter((id) => id !== tabId);
          const { [tabId]: _removed, ...nextTabStateById } = state.tabStateById;
          // Page tab
          if (tabId.startsWith('page:')) {
            return {
              openPageIds: state.openPageIds.filter((id) => id !== tabId),
              activePageId: state.activePageId === tabId ? null : state.activePageId,
              openTabOrder: nextOpenTabOrder,
              tabStateById: nextTabStateById,
            };
          }
          // Session tab
          return {
            openTabIds: state.openTabIds.filter((id) => id !== tabId),
            activeSessionId:
              state.activeSessionId === tabId ? null : state.activeSessionId,
            openTabOrder: nextOpenTabOrder,
            tabStateById: nextTabStateById,
          };
        });
      },

      closeAllTabs: () => {
        set({
          openTabIds: [],
          openPageIds: [],
          activeSessionId: null,
          activePageId: null,
          openTabOrder: [],
          tabStateById: {},
        });
      },

      goBack: () => {
        const { historyIndex } = get();
        if (historyIndex <= 0) return;
        activateHistoryEntry(set, get, historyIndex - 1);
      },

      goForward: () => {
        const { historyIndex, sessionHistory } = get();
        if (historyIndex >= sessionHistory.length - 1) return;
        activateHistoryEntry(set, get, historyIndex + 1);
      },

      setTabState: (tabId, patch) => {
        set((state) => ({
          tabStateById: setLruEntry(
            state.tabStateById,
            tabId,
            {
              ...(state.tabStateById[tabId] || {}),
              ...patch,
            },
            MAX_TAB_STATE_ENTRIES,
          ),
        }));
      },

      clearTabState: (tabId) => {
        set((state) => {
          const { [tabId]: _removed, ...rest } = state.tabStateById;
          return { tabStateById: rest };
        });
      },

      rememberViewed: (projectId, sessionId, at) => {
        set((state) => ({ lastViewed: { ...state.lastViewed, [projectId]: { sessionId, at } } }));
      },

      reset: () => {
        cancelPendingPersistence();
        set(api.getInitialState());
        flushTabStorePersistence();
      },
    }),
    {
      name: 'kortix-tab-state',
      storage: debouncedTabStorage,
      // The active page or thread is not persisted: a restart opens project
      // home, or the thread `lastViewed` names when it was on screen within
      // 30 minutes (components/session/use-last-viewed-thread.ts).
      // ProjectScreen's route stack owns where back goes.
      partialize: (state) => ({
        openTabIds: state.openTabIds,
        openPageIds: state.openPageIds,
        openTabOrder: state.openTabOrder,
        sessionHistory: state.sessionHistory,
        historyIndex: state.historyIndex,
        tabStateById: state.tabStateById,
        scopeKey: state.scopeKey,
        scopes: state.scopes,
        lastViewed: state.lastViewed,
      }),
      // Guard rehydration against corrupted AsyncStorage data.
      // If any persisted field is missing or the wrong type, reset it to a safe default
      // to prevent ".filter is not a function" / "Cannot read properties of undefined" crashes.
      onRehydrateStorage: () => (state) => {
        if (!state) return;
        state.openTabIds = Array.isArray(state.openTabIds) ? state.openTabIds : [];
        state.openPageIds = Array.isArray(state.openPageIds) ? state.openPageIds : [];
        state.openTabOrder = Array.isArray(state.openTabOrder) ? state.openTabOrder : [];
        const rawHistory = Array.isArray(state.sessionHistory) ? state.sessionHistory : [];
        const rawIndex = typeof state.historyIndex === 'number' ? state.historyIndex : -1;
        const cappedHistory = capHistory(rawHistory, rawIndex);
        state.sessionHistory = cappedHistory.sessionHistory;
        state.historyIndex = cappedHistory.historyIndex;
        state.tabStateById = state.tabStateById && typeof state.tabStateById === 'object'
          ? capLruRecord(state.tabStateById, MAX_TAB_STATE_ENTRIES)
          : {};
        // Storage written by older builds still holds the last active page or
        // thread. Drop it so a restart opens project home.
        state.activeSessionId = null;
        state.activePageId = null;
        if (state.scopeKey != null && typeof state.scopeKey !== 'string') {
          state.scopeKey = null;
        }
        state.scopes = state.scopes && typeof state.scopes === 'object' && !Array.isArray(state.scopes)
          ? capLruRecord(state.scopes, MAX_TAB_SCOPES)
          : {};
        state.lastViewed = sanitizeLastViewed(state.lastViewed);
      },
    },
  ),
);
