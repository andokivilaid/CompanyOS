import { afterEach, expect, mock, test } from 'bun:test';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Window } from 'happy-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ProjectSession } from '@kortix/sdk';

const win = new Window({ url: 'http://localhost/workspaces/sidebar-sources' });
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, value: true });
Object.assign(globalThis, {
  window: win, document: win.document, navigator: win.navigator,
  Event: win.Event, CustomEvent: win.CustomEvent,
  getComputedStyle: win.getComputedStyle.bind(win),
  MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver,
});

function session(id: string, extra: Partial<ProjectSession> = {}): ProjectSession {
  return {
    session_id: id, project_id: 'sidebar-sources', account_id: 'account-1',
    branch_name: id, base_ref: 'dev', sandbox_provider: null, sandbox_id: null,
    sandbox_url: null, name: id, custom_name: null, agent_name: null,
    status: 'stopped', error: null, metadata: {}, runtime_sessions: [],
    created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
    ...extra,
  };
}
const slack = session('slack-1', { name: 'Slack conversation', metadata: { source: 'slack' }, initiator: { type: 'channel', id: 'slack', label: 'Slack' } });
const scheduled = session('Scheduled run', { metadata: { trigger_source: 'cron' }, initiator: { type: 'trigger', id: 'nightly', label: 'nightly' } });
let personal = [session('In-app conversation')];
let automated = [slack, scheduled];
let hasMoreAutomated = false;
let openRow: ProjectSession | undefined;
const { default: deMessages } = await import('../../../../../apps/web/translations/de.json');
const fetchMoreAutomated = mock(async () => undefined);
const sdkReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...sdkReact,
  useFeatureFlag: () => ({ enabled: false, isLoading: false }),
  useProjectSessionGroups: () => ({ data: [], isPending: false }),
  useWorkspaceGoals: () => ({ data: [] }),
  useProjectSession: () => ({ data: openRow }),
  useRuntimeSupports: () => false,
  useProjectSessions: (_id: string, options: { startedBy?: string; view?: string }) => {
    const rows = options.view ? [] : options.startedBy === 'me' ? personal : options.startedBy === 'automated' ? automated : [];
    return {
      sessions: rows, data: { pages: [{ items: rows, next_cursor: null }] },
      isError: false, error: null, hasNextPage: options.startedBy === 'automated' && hasMoreAutomated, isFetchingNextPage: false,
      isFetchNextPageError: false, isScanning: false, refetch: async () => undefined,
      fetchNextPage: options.startedBy === 'automated' ? fetchMoreAutomated : async () => undefined,
    };
  },
}));
mock.module('../../internal/hooks/use-review-session-summary', () => ({
  useSessionNeedsYouCounts: () => ({}),
  useSessionsAwaitingAnswer: () => new Set<string>(),
}));
const { MotionGlobalConfig } = await import('motion/react');
MotionGlobalConfig.skipAnimations = true;
const { IntlTestProvider } = await import('../../test-utils/intl');
const { SidebarProvider } = await import('../../primitives/sidebar');
const { useSessionFilterStore } = await import('../../internal/stores/session-filter-store');
const { useSessionExpandedStore } = await import('../../internal/stores/session-expanded-store');
const { ProjectSessionList } = await import('./project-session-list');
let root: Root | undefined;
let client: QueryClient | undefined;
const P = 'sidebar-sources';
const filters = useSessionFilterStore.getState;
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = undefined;
  client?.clear();
  filters().resetFilters(P);
  useSessionExpandedStore.getState().setExpanded(P, 'section:automated', false);
  document.body.replaceChildren();
  personal = [session('In-app conversation')];
  automated = [slack, scheduled];
  hasMoreAutomated = false;
  openRow = undefined;
  fetchMoreAutomated.mockClear();
});

async function renderSidebar(filterSlot: HTMLElement | null = null, locale = 'en') {
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const queryClient = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } });
  client = queryClient;
  await act(async () => root?.render(
    <QueryClientProvider client={queryClient}>
      <IntlTestProvider locale={locale} messages={locale === 'de' ? deMessages : undefined}><SidebarProvider><ProjectSessionList projectId={P} filterSlot={filterSlot} /></SidebarProvider></IntlTestProvider>
    </QueryClientProvider>,
  ));
  return host;
}
const openAutomated = () => useSessionExpandedStore.getState().setExpanded(P, 'section:automated', true);
const button = (host: HTMLElement, text: string) =>
  [...host.querySelectorAll('button')].find((node) => node.textContent?.includes(text));

test('default: in-app and scheduled sessions, no Slack-started one, linked or not; Slack adds them and Reset hides them', async () => {
  personal = [...personal, session('My Slack thread', { metadata: { source: 'slack' }, initiator: { type: 'member', id: 'u1', label: null } })];
  openAutomated();
  const host = await renderSidebar();
  expect(host.textContent).toContain('In-app conversation');
  expect(host.textContent).toContain('Scheduled run');
  expect(host.textContent).not.toContain('Slack');

  await act(async () => filters().toggleSourceFilter(P, 'slack'));
  for (const title of ['In-app conversation', 'Scheduled run', 'Slack conversation', 'My Slack thread']) {
    expect(host.textContent).toContain(title);
  }
  const link = [...host.querySelectorAll('a')].find((node) => node.textContent?.includes('Slack conversation'));
  expect(link?.getAttribute('href')).toBe('/workspaces/sidebar-sources/sessions/slack-1');

  await act(async () => filters().resetFilters(P));
  expect(host.textContent).toContain('In-app conversation');
  expect(host.textContent).toContain('Scheduled run');
  expect(host.textContent).not.toContain('Slack');
});

test('a Slack-only page with a next page keeps Load more, which reaches the older sessions', async () => {
  personal = [];
  automated = [slack];
  hasMoreAutomated = true;
  openAutomated();
  const host = await renderSidebar();
  expect(host.textContent).not.toContain('Slack conversation');
  await act(async () => button(host, 'Load more')?.click());
  expect(fetchMoreAutomated).toHaveBeenCalledTimes(1);
  automated = [slack, scheduled];
  hasMoreAutomated = false;
  await act(async () => filters().resetFilters(P));
  expect(host.textContent).toContain('Scheduled run');
  expect(host.textContent).not.toContain('Slack conversation');
  expect(host.textContent).not.toContain('Load more');
});

test('one Automated group holds every source, Slack included: no Slack section, no source mark on its rows', async () => {
  hasMoreAutomated = true;
  filters().toggleSourceFilter(P, 'slack');
  openAutomated();
  const host = await renderSidebar();
  const headings = [...host.querySelectorAll('[class~="group/section"]')].map((node) => node.textContent ?? '');
  expect(headings.filter((text) => text.startsWith('Slack'))).toEqual([]);
  const group = headings.find((text) => text.startsWith('Automated'));
  for (const text of ['Slack conversation', 'Scheduled run', 'Load more']) expect(group).toContain(text);
  const row = [...host.querySelectorAll('a')].find((node) => node.textContent?.includes('Slack conversation'));
  expect(row?.closest('li, [data-session-row]')?.querySelector('[data-session-indicators] svg, [data-session-indicators] img') ?? null).toBeNull();
});

test.each([false, true])('Slack sessions alone: the empty state, and Filters → Source → Slack still reachable (rail title slot: %p)', async (portaled) => {
  personal = [];
  automated = [slack];
  const filterSlot = portaled ? document.body.appendChild(document.createElement('div')) : null;
  const host = await renderSidebar(filterSlot);
  expect(host.textContent).toContain('Sessions you start will show up here');
  expect(host.textContent).not.toContain('Automated');

  const trigger = (filterSlot ?? host).querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]');
  await act(async () => trigger?.click());
  const source = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === 'Source');
  await act(async () => source?.click());
  const option = [...document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')].find((item) => item.textContent?.startsWith('Slack'));
  expect(option?.getAttribute('aria-checked')).toBe('false');
  // Counted from every list the sidebar loads, and every source is named, also one with no session.
  expect(option?.textContent).toBe('Slack1');
  const options = [...document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')].map((item) => item.textContent ?? '');
  for (const name of ['Email', 'Phone', 'Schedule', 'Webhook', 'Telegram', 'Discord', 'Teams', 'Manual']) {
    expect(options.some((text) => text.includes(name))).toBe(true);
  }
  await act(async () => option?.click());
  expect(host.textContent).toContain('Slack conversation');
});

test('a workspace with no session at all shows no filter menu', async () => {
  personal = [];
  automated = [];
  const host = await renderSidebar();
  expect(host.querySelector('button[aria-haspopup="menu"]')).toBeNull();
});

test('the open session unfolds its section, but a hidden Slack session does not unfold Automated', async () => {
  openRow = slack;
  const host = await renderSidebar();
  expect(host.textContent).not.toContain('Scheduled run');
  await act(async () => root?.unmount());
  openRow = scheduled;
  expect((await renderSidebar()).textContent).toContain('Scheduled run');
});

test('German: a row, its sub-agent and its menu show German dates, ages and "Teilen"', async () => {
  const twoHoursAgo = Date.now() - 2 * 60 * 60_000;
  personal = [session('Bericht', {
    created_at: new Date(2026, 0, 2, 12, 0).toISOString(), // local noon: the same text in every time zone
    runtime_session_id: 'root',
    runtime_sessions: [
      { id: 'root', title: null, parent_id: null, project_id: null, created_at: twoHoursAgo, updated_at: twoHoursAgo, archived_at: null },
      { id: 'child', title: 'Recherche', parent_id: 'root', project_id: null, created_at: twoHoursAgo, updated_at: twoHoursAgo, archived_at: null },
    ],
  })];
  useSessionExpandedStore.getState().setExpanded(P, 'Bericht', true);
  const host = await renderSidebar(null, 'de');

  expect(host.querySelector('.sr-only time')?.textContent).toBe('2. Jan. 2026, 12:00');
  const child = [...host.querySelectorAll('a')].find((node) => node.textContent?.includes('Recherche'));
  expect(child?.textContent).toBe('Recherche2 Std.');

  const trigger = [...host.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="menu"]')].at(-1);
  await act(async () => trigger?.click());
  const items = [...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent);
  expect(items).toContain('Teilen');
  expect(items).not.toContain('Share');
});
