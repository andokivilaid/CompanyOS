import { afterAll, afterEach, expect, mock, test } from 'bun:test';
import type { InboxNotification } from '@kortix/sdk';
import { Window } from 'happy-dom';
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';

/**
 * The Inbox page's actions (KRTX-1742), on the real page component in a DOM:
 * a filter narrows the rows, a stack opens in place, "Mark all as read" marks every row, a row click
 * marks that row read, "Notification settings" opens the Settings overlay,
 * and "Turn on" asks for browser permission from the click.
 */

const browser = new Window({ url: 'http://localhost' });
const originals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
  window: browser, document: browser.document, navigator: browser.navigator,
  HTMLElement: browser.HTMLElement, Element: browser.Element, Node: browser.Node,
  MouseEvent: browser.MouseEvent, PointerEvent: browser.PointerEvent,
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, value });
}
const requestPermission = mock(async () => 'granted');
const notification = { permission: 'default', requestPermission };
originals.set('Notification', Object.getOwnPropertyDescriptor(globalThis, 'Notification'));
Object.defineProperty(globalThis, 'Notification', { configurable: true, value: notification });
Object.defineProperty(browser, 'Notification', { configurable: true, value: notification });

const question: InboxNotification = {
  id: '0192f0c4-0000-7000-8000-000000000001',
  kind: 'question',
  title: 'Release notes',
  body: 'Continue with the changelog?',
  project_id: 'p1',
  project_name: 'Website',
  session_id: 'ses-b',
  trigger_slug: null,
  actor_user_id: null,
  url: '/projects/p1/sessions/ses-b?notification=0192f0c4-0000-7000-8000-000000000001',
  read: false,
  created_at: new Date(Date.now() - 5 * 60_000).toISOString(),
};
const finished: InboxNotification = {
  ...question,
  id: '0192f0c4-0000-7000-8000-000000000002',
  kind: 'turn_done',
  title: 'Weekly digest',
  body: '',
  session_id: 'ses-c',
  url: '/projects/p1/sessions/ses-c',
};

const markRead = mock(async (_ids: string[]) => {});
const markAllRead = mock(async () => {});
const fetchNextPage = mock(() => {});
let made: Record<string, unknown[]> = {};
const sdkReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...sdkReact,
  useNotificationInbox: () => ({
    data: { notifications: [question, finished], unread_count: 2 },
    unreadCount: 2,
    isError: false,
    markRead,
    markAllRead,
    refetch: async () => {},
  }),
  useNotificationPages: () => {
    const [pages, setPages] = useState([{ notifications: [question, finished] }]);
    return {
      data: { pages },
      hasNextPage: pages.length === 1,
      isFetching: false,
      isFetchingNextPage: false,
      isFetchNextPageError: false,
      fetchNextPage: () => {
        fetchNextPage();
        setPages((held) => [...held, { notifications: [older] }]);
      },
    };
  },
  useArtifacts: (_projectId: string | null, filter: { session_id: string }) => ({ data: made[filter.session_id] }),
}));
mock.module('../../artifacts/artifact-session', () => ({ ArtifactGalleryThumb: () => null }));
// Render the real page without tooltip positioning.
const Bare = ({ children }: { children: React.ReactNode }) => <>{children}</>;
mock.module('../../primitives/hint', () => ({ default: Bare, Hint: Bare }));
// happy-dom rejects a canceled animation: the open and closed states are what is tested here.
(await import('motion/react')).MotionGlobalConfig.skipAnimations = true;
const { NotificationInbox } = await import('./notification-inbox');
const { clearInboxFilters, setInboxFilters } = await import('./inbox-view-store');
const { TestUiHost } = await import('../../test-utils/ui-host');
const { IntlTestProvider } = await import('../../test-utils/intl');
const { defaultUiMessages } = await import('../../i18n');
const { useWebNotificationStore: store } = await import('../stores/web-notification-store');
const { useSettingsPanelStore: settingsStore } = await import('../stores/settings-panel-store');

// The page renders for a signed-in viewer only.
const page = () => (
  <IntlTestProvider locale="en" messages={defaultUiMessages} onError={() => {}}>
    <TestUiHost viewerId="synthetic-user" pathname="/projects/p1/inbox">
      <NotificationInbox />
    </TestUiHost>
  </IntlTestProvider>
);
const initial = store.getInitialState();
const settingsInitial = settingsStore.getInitialState();
const host = document.createElement('div');
document.body.append(host);
const root = createRoot(host);
// A row is an anchor: keep happy-dom from navigating the test window.
const stopNavigation = (event: Event) => event.preventDefault();
document.addEventListener('click', stopNavigation, true);

const button = (text: string) =>
  Array.from(host.querySelectorAll('button')).find((item) => item.textContent?.trim() === text || item.getAttribute('aria-label') === text);
const rowTitles = () =>
  Array.from(host.querySelectorAll('a[href^="/projects/"]')).map((a) => a.firstChild?.textContent);

afterEach(async () => {
  await act(async () => root.render(null));
  store.setState(initial, true);
  settingsStore.setState(settingsInitial, true);
  requestPermission.mockClear();
  markRead.mockClear();
  markAllRead.mockClear();
  fetchNextPage.mockClear();
  clearInboxFilters();
  made = {};
});
afterAll(async () => {
  document.removeEventListener('click', stopNavigation, true);
  await act(async () => root.unmount());
  for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

const artifact = (id: string) => ({ artifact_id: id, project_id: 'p1', title: `Work ${id}`, type: 'doc', kind: 'doc', entry: null });
const older: InboxNotification = { ...finished, id: '0192f0c4-0000-7000-8000-000000000003', kind: 'shared', title: 'Old share', session_id: 'ses-old', url: '/projects/p1/sessions/ses-old' };

test('a filter keeps only what matches, and reads older pages until it has them', async () => {
  store.setState({ permission: 'granted', preferences: { ...initial.preferences, enabled: true } });
  await act(async () => root.render(page()));
  expect(rowTitles()).toEqual(['Release notes', 'Weekly digest']);
  expect(fetchNextPage).not.toHaveBeenCalled();
  await act(async () => setInboxFilters({ types: ['shared'] }));
  // The match is on the page the filter asked for.
  expect(fetchNextPage).toHaveBeenCalledTimes(1);
  expect(rowTitles()).toEqual(['Old share']);
  await act(async () => clearInboxFilters());
  expect(rowTitles()).toEqual(['Release notes', 'Weekly digest', 'Old share']);
});

test('a stack opens in place into the list of what the session made, and closes again', async () => {
  store.setState({ permission: 'granted', preferences: { ...initial.preferences, enabled: true } });
  made = { 'ses-c': [artifact('a1'), artifact('a2')] };
  await act(async () => root.render(page()));
  const stack = () => host.querySelector('[data-testid="inbox-outcomes"]') as HTMLButtonElement;
  const links = () => Array.from(host.querySelectorAll('a[href^="/workspaces/p1/artifacts/"]')).map((a) => a.getAttribute('aria-label'));
  expect(stack().getAttribute('aria-expanded')).toBe('false');
  expect(links()).toEqual([]);
  await act(async () => stack().click());
  expect(stack().getAttribute('aria-expanded')).toBe('true');
  expect(links()).toEqual(['Work a1', 'Work a2']);
  // Opening the stack is not opening the session.
  expect(markRead).not.toHaveBeenCalled();
  await act(async () => stack().click());
  expect(stack().getAttribute('aria-expanded')).toBe('false');
});

test('a stack of many shows nine first, then all of them on a click', async () => {
  store.setState({ permission: 'granted', preferences: { ...initial.preferences, enabled: true } });
  made = { 'ses-c': Array.from({ length: 12 }, (_, index) => artifact(`a${index}`)) };
  await act(async () => root.render(page()));
  const tiles = () => host.querySelectorAll('a[href^="/workspaces/p1/artifacts/"]').length;
  await act(async () => (host.querySelector('[data-testid="inbox-outcomes"]') as HTMLButtonElement).click());
  expect(tiles()).toBe(9);
  const all = Array.from(host.querySelectorAll('button')).find((button) => button.textContent === 'Show all 12') as HTMLButtonElement;
  await act(async () => all.click());
  expect(tiles()).toBe(12);
});

test('"Mark all as read" marks every row in one write', async () => {
  store.setState({ permission: 'granted', preferences: { ...initial.preferences, enabled: true } });
  await act(async () => root.render(page()));
  await act(async () => button('Mark all as read')?.click());
  expect(markAllRead).toHaveBeenCalledTimes(1);
  expect(markRead).not.toHaveBeenCalled();
});

test('opening a row marks that row read and goes to its subject', async () => {
  store.setState({ permission: 'granted', preferences: { ...initial.preferences, enabled: true } });
  await act(async () => root.render(page()));
  const row = host.querySelector('a[href="/projects/p1/sessions/ses-b"]') as HTMLAnchorElement | null;
  expect(row).not.toBeNull();
  await act(async () => row?.click());
  expect(markRead).toHaveBeenCalledTimes(1);
  expect(markRead.mock.calls[0]?.[0]).toEqual([question.id]);
});

test('"Notification settings" opens the Settings overlay on the Notifications pane', async () => {
  store.setState({ permission: 'granted', preferences: { ...initial.preferences, enabled: true } });
  await act(async () => root.render(page()));
  await act(async () => button('Notification settings')?.click());
  expect(settingsStore.getState().open).toBe(true);
  expect(settingsStore.getState().tab).toBe('sessions');
});

test('a fresh enabled profile grants browser permission from the page in one click', async () => {
  store.setState({ permission: 'default', preferences: { ...initial.preferences, enabled: true } });
  await act(async () => root.render(page()));
  const turnOn = button('Turn on');
  expect(turnOn).toBeDefined();
  await act(async () => turnOn?.click());
  expect(requestPermission).toHaveBeenCalledTimes(1);
  expect(store.getState().preferences.enabled).toBe(true);
  expect(store.getState().permission).toBe('granted');
});

for (const permission of ['default', 'granted'] as const) {
  test(`a saved opt-out turns on from the page with ${permission} permission`, async () => {
    store.setState({ permission, preferences: { ...initial.preferences, enabled: false } });
    await act(async () => root.render(page()));
    await act(async () => button('Turn on')?.click());
    expect(store.getState().preferences.enabled).toBe(true);
    expect(requestPermission).toHaveBeenCalledTimes(1);
  });
}

test('granted and denied permissions offer no browser prompt', async () => {
  store.setState({ permission: 'granted', preferences: { ...initial.preferences, enabled: true } });
  await act(async () => root.render(page()));
  expect(host.textContent).not.toContain('Turn on');
  store.setState({ permission: 'denied' });
  await act(async () => root.render(page()));
  expect(host.textContent).not.toContain('Turn on');
  expect(requestPermission).not.toHaveBeenCalled();
});
