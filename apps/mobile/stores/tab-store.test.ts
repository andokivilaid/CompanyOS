import { beforeEach, describe, expect, test } from 'bun:test';

import { storage } from './in-memory-async-storage';

const {
  useTabStore,
  flushTabStorePersistence,
  MAX_SESSION_HISTORY,
  MAX_TAB_STATE_ENTRIES,
  MAX_TAB_SCOPES,
} = await import('./tab-store');

const STORAGE_KEY = 'kortix-tab-state';
const PROJECT_A = 'project-a';
const PROJECT_B = 'project-b';

function resetStore() {
  useTabStore.setState({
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
  });
}

describe('tab store: goBack and goForward restore history entries', () => {
  beforeEach(() => {
    resetStore();
    flushTabStorePersistence();
    storage.clear();
  });

  /** ses_1 → page:files → dashboard → ses_2, ending on ses_2. */
  function navigateForward() {
    useTabStore.getState().navigateToSession('ses_1');
    useTabStore.getState().navigateToPage('page:files');
    useTabStore.getState().navigateToSession(null);
    useTabStore.getState().navigateToSession('ses_2');
  }

  test('goBack restores the dashboard, a page, and a session behind the current entry', () => {
    navigateForward();
    expect(useTabStore.getState().openTabOrder).toEqual(['ses_1', 'page:files', 'ses_2']);

    useTabStore.getState().goBack();
    expect(useTabStore.getState().activeSessionId).toBeNull();
    expect(useTabStore.getState().activePageId).toBeNull();
    expect(useTabStore.getState().historyIndex).toBe(2);

    useTabStore.getState().goBack();
    expect(useTabStore.getState().activePageId).toBe('page:files');
    expect(useTabStore.getState().activeSessionId).toBeNull();
    expect(useTabStore.getState().openPageIds).toEqual(['page:files']);
    expect(useTabStore.getState().openTabOrder).toEqual(['ses_1', 'page:files', 'ses_2']);

    useTabStore.getState().goBack();
    expect(useTabStore.getState().activeSessionId).toBe('ses_1');
    expect(useTabStore.getState().activePageId).toBeNull();
    expect(useTabStore.getState().openTabIds).toEqual(['ses_1', 'ses_2']);
    expect(useTabStore.getState().historyIndex).toBe(0);
  });

  test('goForward replays the dashboard, a page, and a session ahead of the current entry', () => {
    navigateForward();
    useTabStore.getState().goBack();
    useTabStore.getState().goBack();
    useTabStore.getState().goBack();
    expect(useTabStore.getState().historyIndex).toBe(0);

    useTabStore.getState().goForward();
    expect(useTabStore.getState().activeSessionId).toBeNull();
    expect(useTabStore.getState().activePageId).toBe('page:files');
    expect(useTabStore.getState().openPageIds).toEqual(['page:files']);
    expect(useTabStore.getState().historyIndex).toBe(1);

    useTabStore.getState().goForward();
    expect(useTabStore.getState().activeSessionId).toBeNull();
    expect(useTabStore.getState().activePageId).toBeNull();
    expect(useTabStore.getState().historyIndex).toBe(2);

    useTabStore.getState().goForward();
    expect(useTabStore.getState().activeSessionId).toBe('ses_2');
    expect(useTabStore.getState().activePageId).toBeNull();
    expect(useTabStore.getState().openTabIds).toEqual(['ses_1', 'ses_2']);
    expect(useTabStore.getState().historyIndex).toBe(3);
  });

  test('goBack and goForward at the edges do not change state', () => {
    useTabStore.getState().goForward();
    expect(useTabStore.getState().historyIndex).toBe(-1);
    expect(useTabStore.getState().sessionHistory).toEqual([]);
    expect(useTabStore.getState().activeSessionId).toBeNull();

    useTabStore.getState().goBack();
    expect(useTabStore.getState().historyIndex).toBe(-1);

    useTabStore.getState().navigateToSession('ses_1');
    expect(useTabStore.getState().historyIndex).toBe(0);

    useTabStore.getState().goBack();
    expect(useTabStore.getState().historyIndex).toBe(0);
    expect(useTabStore.getState().activeSessionId).toBe('ses_1');

    useTabStore.getState().goForward();
    expect(useTabStore.getState().historyIndex).toBe(0);
  });

  test('navigating back or forward to a closed tab reopens it at the end of the open order', () => {
    navigateForward();
    useTabStore.getState().closeTab('page:files');
    useTabStore.getState().closeTab('ses_1');
    expect(useTabStore.getState().openTabOrder).toEqual(['ses_2']);

    useTabStore.getState().goBack();
    expect(useTabStore.getState().activeSessionId).toBeNull();
    expect(useTabStore.getState().activePageId).toBeNull();

    useTabStore.getState().goBack();
    expect(useTabStore.getState().activePageId).toBe('page:files');
    expect(useTabStore.getState().openPageIds).toEqual(['page:files']);
    expect(useTabStore.getState().openTabOrder).toEqual(['ses_2', 'page:files']);

    useTabStore.getState().goBack();
    expect(useTabStore.getState().activeSessionId).toBe('ses_1');
    expect(useTabStore.getState().openTabIds).toEqual(['ses_2', 'ses_1']);
    expect(useTabStore.getState().openTabOrder).toEqual(['ses_2', 'page:files', 'ses_1']);

    useTabStore.getState().goForward();
    useTabStore.getState().goForward();
    useTabStore.getState().goForward();
    expect(useTabStore.getState().activeSessionId).toBe('ses_2');
    expect(useTabStore.getState().openTabIds).toEqual(['ses_2', 'ses_1']);
    expect(useTabStore.getState().openTabOrder).toEqual(['ses_2', 'page:files', 'ses_1']);
  });

  test('a missing history entry aborts the navigation without moving the index', () => {
    // A history hole is unreachable through the public API; setState builds one
    // to pin the defensive `!entry` abort in both directions.
    const withHoleAhead = new Array<string>(2);
    withHoleAhead[0] = 'ses_1';
    useTabStore.setState({
      sessionHistory: withHoleAhead,
      historyIndex: 0,
      activeSessionId: 'ses_1',
    });

    useTabStore.getState().goForward();
    expect(useTabStore.getState().historyIndex).toBe(0);
    expect(useTabStore.getState().activeSessionId).toBe('ses_1');

    const withHoleBehind = new Array<string>(2);
    withHoleBehind[1] = 'ses_2';
    useTabStore.setState({
      sessionHistory: withHoleBehind,
      historyIndex: 1,
      activeSessionId: 'ses_2',
    });

    useTabStore.getState().goBack();
    expect(useTabStore.getState().historyIndex).toBe(1);
    expect(useTabStore.getState().activeSessionId).toBe('ses_2');
  });
});

describe('tab store: a project always opens on its home', () => {
  beforeEach(() => {
    resetStore();
    flushTabStorePersistence();
    storage.clear();
  });

  test('reopening the same project drops the open page and thread but keeps its tabs', () => {
    useTabStore.getState().setScope(PROJECT_A);
    useTabStore.getState().navigateToSession('ses_1');
    useTabStore.getState().navigateToPage('page:files');
    expect(useTabStore.getState().activePageId).toBe('page:files');

    useTabStore.getState().setScope(PROJECT_A);

    const state = useTabStore.getState();
    expect(state.activePageId).toBeNull();
    expect(state.activeSessionId).toBeNull();
    expect(state.openTabIds).toEqual(['ses_1']);
    expect(state.openPageIds).toEqual(['page:files']);
  });

  test('switching projects opens each project on its home with its own tabs', () => {
    useTabStore.getState().setScope(PROJECT_A);
    useTabStore.getState().navigateToPage('page:agents');

    useTabStore.getState().setScope(PROJECT_B);
    expect(useTabStore.getState().activePageId).toBeNull();
    expect(useTabStore.getState().openPageIds).toEqual([]);
    useTabStore.getState().navigateToSession('ses_b');

    useTabStore.getState().setScope(PROJECT_A);
    expect(useTabStore.getState().activePageId).toBeNull();
    expect(useTabStore.getState().activeSessionId).toBeNull();
    expect(useTabStore.getState().openPageIds).toEqual(['page:agents']);

    useTabStore.getState().setScope(PROJECT_B);
    expect(useTabStore.getState().activeSessionId).toBeNull();
    expect(useTabStore.getState().openTabIds).toEqual(['ses_b']);
  });

  test('the first scope adopts tabs from before scoping but not the active page', () => {
    useTabStore.setState({ openPageIds: ['page:memory'], activePageId: 'page:memory' });

    useTabStore.getState().setScope(PROJECT_A);

    expect(useTabStore.getState().activePageId).toBeNull();
    expect(useTabStore.getState().openPageIds).toEqual(['page:memory']);
  });

  test('persisted state holds open tabs but no active page or thread', () => {
    useTabStore.getState().setScope(PROJECT_A);
    useTabStore.getState().navigateToSession('ses_1');
    useTabStore.getState().navigateToPage('page:files');

    // Writes are debounced so rapid scroll/navigation updates don't block the JS thread.
    expect(storage.get(STORAGE_KEY)).toBeUndefined();
    flushTabStorePersistence();

    const persisted = JSON.parse(storage.get(STORAGE_KEY) ?? '{}').state;
    expect(persisted).not.toHaveProperty('activePageId');
    expect(persisted).not.toHaveProperty('activeSessionId');
    expect(persisted.openPageIds).toEqual(['page:files']);
    expect(persisted.openTabIds).toEqual(['ses_1']);
  });

  test('caps sessionHistory, tabStateById (LRU), and scopes (LRU)', () => {
    useTabStore.getState().setScope('proj_0');
    for (let i = 0; i < MAX_SESSION_HISTORY + 15; i++) {
      useTabStore.getState().navigateToSession(`ses_${i}`);
    }
    expect(useTabStore.getState().sessionHistory).toHaveLength(MAX_SESSION_HISTORY);
    expect(useTabStore.getState().historyIndex).toBe(MAX_SESSION_HISTORY - 1);
    expect(useTabStore.getState().sessionHistory[0]).toBe('ses_15');
    expect(useTabStore.getState().sessionHistory.at(-1)).toBe(`ses_${MAX_SESSION_HISTORY + 14}`);

    for (let i = 0; i < MAX_TAB_STATE_ENTRIES + 10; i++) {
      useTabStore.getState().setTabState(`tab_${i}`, { scrollOffset: i * 10 });
    }
    // Touching an existing entry refreshes its recency so it survives the next eviction.
    useTabStore.getState().setTabState('tab_10', { scrollOffset: 999 });
    useTabStore.getState().setTabState('tab_extra', { scrollOffset: 1 });
    const tabKeys = Object.keys(useTabStore.getState().tabStateById);
    expect(tabKeys).toHaveLength(MAX_TAB_STATE_ENTRIES);
    expect(tabKeys).toContain('tab_10');
    expect(tabKeys).toContain('tab_extra');
    expect(tabKeys).not.toContain('tab_0');
    expect(tabKeys).not.toContain('tab_11');

    for (let i = 1; i <= MAX_TAB_SCOPES + 5; i++) {
      useTabStore.getState().setScope(`proj_${i}`);
    }
    const scopeKeys = Object.keys(useTabStore.getState().scopes);
    expect(scopeKeys.length).toBeLessThanOrEqual(MAX_TAB_SCOPES);
    expect(scopeKeys).not.toContain('proj_0');
  });

  test('storage written by older builds rehydrates without its active page or thread', async () => {
    storage.set(
      STORAGE_KEY,
      JSON.stringify({
        state: {
          activeSessionId: 'ses_1',
          activePageId: 'page:files',
          openTabIds: ['ses_1'],
          openPageIds: ['page:files'],
          openTabOrder: ['ses_1', 'page:files'],
          sessionHistory: ['ses_1', 'page:files'],
          historyIndex: 1,
          tabStateById: {},
          scopeKey: PROJECT_A,
          scopes: {},
        },
        version: 0,
      })
    );

    await useTabStore.persist.rehydrate();

    const state = useTabStore.getState();
    expect(state.activePageId).toBeNull();
    expect(state.activeSessionId).toBeNull();
    expect(state.openPageIds).toEqual(['page:files']);
    expect(state.scopeKey).toBe(PROJECT_A);
  });

  test('rehydrate during the debounce window reads the latest pending write instead of stale storage', async () => {
    storage.set(
      STORAGE_KEY,
      JSON.stringify({
        state: {
          openTabIds: ['ses_stale'],
          openPageIds: [],
          openTabOrder: ['ses_stale'],
          sessionHistory: ['ses_stale'],
          historyIndex: 0,
          tabStateById: {},
          scopeKey: PROJECT_A,
          scopes: {},
        },
        version: 0,
      })
    );

    useTabStore.getState().setScope(PROJECT_A);
    useTabStore.getState().navigateToSession('ses_fresh');

    // Still inside the 500ms debounce window: storage still holds the stale entry.
    expect(JSON.parse(storage.get(STORAGE_KEY) ?? '{}').state.openTabIds).toEqual(['ses_stale']);

    await useTabStore.persist.rehydrate();
    expect(useTabStore.getState().openTabIds).toEqual(['ses_fresh']);
  });

  test('flushTabStorePersistence swallows rejected AsyncStorage.setItem promises', async () => {
    const AsyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    const originalSetItem = AsyncStorage.setItem;
    let rejectionObserved = false;
    AsyncStorage.setItem = (() => {
      rejectionObserved = true;
      return Promise.reject(new Error('disk full'));
    }) as typeof AsyncStorage.setItem;

    try {
      useTabStore.getState().navigateToSession('ses_reject');
      expect(() => flushTabStorePersistence()).not.toThrow();
      // Let microtasks settle so any unhandled rejection would surface.
      await Promise.resolve();
      await Promise.resolve();
      expect(rejectionObserved).toBe(true);
    } finally {
      AsyncStorage.setItem = originalSetItem;
    }
  });
});
