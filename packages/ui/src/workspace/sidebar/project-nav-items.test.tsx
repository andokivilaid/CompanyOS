/**
 * The sidebar has an Apps row, to the Apps page, and an Artifacts row, to the
 * Artifacts page. The Apps page's rail panel lists the Apps and the artifacts.
 */
import { afterEach, expect, mock, test } from 'bun:test';
import type { App, Artifact } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
const win = new Window({ width: 1280, height: 800, url: 'http://localhost/workspaces/p1/sessions' });
// The DOM is happy-dom's, events included: React dispatches them on its nodes, and the rail panel
// watches its scroll size (ResizeObserver).
Object.assign(globalThis, {
  window: win,
  document: win.document,
  navigator: win.navigator,
  getComputedStyle: win.getComputedStyle.bind(win),
  ...Object.fromEntries(
    ['MutationObserver', 'ResizeObserver', 'Event', 'CustomEvent', 'FocusEvent', 'MouseEvent', 'PointerEvent', 'KeyboardEvent'].map((name) => [
      name,
      Reflect.get(win, name),
    ]),
  ),
});

const app = (overrides: Partial<App>): App => ({
  app_id: 'app-1', account_id: 'account-1', project_id: 'p1', slug: 'site', name: 'Site',
  url: 'https://site.apps.example.test', access_mode: 'public', access_revision: 1, desired_state: 'running',
  active_deployment_id: 'deployment-1', machine: { cpu: 1, memory_gb: 2, disk_gb: 10 }, idle_timeout_seconds: 300,
  last_request_at: null, created_at: '2026-10-07T00:00:00.000Z', updated_at: '2026-10-07T00:00:00.000Z',
  display: { listed: true },
  ...overrides,
});
const ADMIN_SERVICE = { name: 'http', protocol: 'http' as const, access: 'admins' as const, internal_port: 6791, processes: ['app'], url: null };
const doc: Artifact = {
  artifact_id: 'art-1', folder_id: null, project_id: 'p1', title: 'Launch plan', description: null, type: 'doc', kind: 'doc',
  path: 'artifacts/launch-plan', entry: 'index.md', visibility: 'project', shared_with_user_ids: [], pinned: false,
  created_by: { user_id: 'u1', name: 'Synthetic Person', email: null, avatar_url: null }, created_by_session_id: null,
  can_manage: true, view_url: 'https://files.example.test/launch-plan', web_url: 'https://app.example.test/a/art-1',
  public_url: null, public_content_url: null, created_at: '2026-10-07T00:00:00.000Z', updated_at: '2026-10-07T00:00:00.000Z',
};

// The project's data and the caller's rights, per test.
let apps: App[] = [];
let artifacts: Artifact[] = [];
let artifactsFlag = true;
let goalsFlag = false;
/** `kortix_v2_ux`: on, the plain sidebar lists the Bots under its Bots row. */
let botFlag = false;
let bots: Array<{
  bot_id: string;
  name: string;
  builtin?: boolean;
  archived_at?: string | null;
  unread?: boolean;
  needs_you_count?: number;
  access: { use: boolean; configure: boolean; share: boolean };
}> = [];
/** The caller's open task counts (`useBotTaskCounts`), per test. */
let taskCounts = { needs_you: 0, ready: 0, working: 0, scheduled: 0 };
/** How many times a component read a session list (`useProjectSessions`). */
let sessionListReads = 0;
let allowed = new Set<string>();
// App read and artifact read are separate rights: either list can be refused (403) while the other loads.
type Read = 'ok' | 'loading' | 'denied';
let appRead: Read = 'ok';
let artifactRead: Read = 'ok';
const query = <T,>(read: Read, data: T) =>
  read === 'ok'
    ? { data, isLoading: false, isError: false, error: null, isPlaceholderData: false }
    : read === 'loading'
      ? { data: undefined, isLoading: true, isError: false, error: null, isPlaceholderData: false }
      : { data: undefined, isLoading: false, isError: true, error: new Error('403 Forbidden'), isPlaceholderData: false };

const realSdkReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...realSdkReact,
  useProjectApps: () => query(appRead, apps),
  useArtifacts: (projectId: string | null) => (projectId ? query(artifactRead, artifacts) : query('ok', undefined)),
  useFeatureFlag: (_projectId: string, key: string) => ({
    enabled: (key === 'artifacts' && artifactsFlag) || (key === 'kortix_v2_ux' && botFlag) || (key === 'goals' && goalsFlag),
    isLoading: false,
  }),
  useBots: (projectId: string | null) => (projectId ? query('ok', bots) : query('ok', undefined)),
  usePrefetchBot: () => () => {},
  useBotTaskCounts: (projectId: string | null) => (projectId ? query('ok', taskCounts) : query('ok', undefined)),
  // Counted: the Agent navigation lists Agents, and the Sessions list is a place of its own (KRTX-5853).
  useProjectSessions: () => {
    sessionListReads += 1;
    return { sessions: [], data: undefined, isLoading: false, isError: false, error: null, hasNextPage: false, isFetchingNextPage: false, isFetchNextPageError: false, isScanning: false, fetchNextPage: async () => undefined, refetch: async () => undefined };
  },
}));
const realCan = await import('../../internal/lib/use-project-can');
mock.module('../../internal/lib/use-project-can', () => ({
  ...realCan,
  useProjectCan: (_projectId: string, action: string) => ({ allowed: allowed.has(action), isLoading: false }),
}));
// The Customize access rule: unsettled (no Customize row) unless a test says otherwise.
let capabilityAccess: { settled: boolean; tabs: string[] } = { settled: false, tabs: [] };
const realSettingsNav = await import('../../internal/layout/project-settings-nav');
mock.module('../../internal/layout/project-settings-nav', () => ({
  ...realSettingsNav,
  useCapabilityAccess: () => capabilityAccess,
}));
// A desktop mouse.
const realMedia = await import('../../hooks/use-media-query');
mock.module('../../hooks/use-media-query', () => ({ ...realMedia, useMediaQuery: () => true }));

// More's fold animates with motion: no animation runs in happy-dom (a cancelled one rejects on unmount).
const { MotionGlobalConfig } = await import('motion/react');
MotionGlobalConfig.skipAnimations = true;
const { PROJECT_ACTIONS } = await import('../../internal/lib/project-actions');
const { SidebarProvider } = await import('../../primitives/sidebar');
const { IntlTestProvider } = await import('../../test-utils/intl');
const { ProjectBotNavItems, ProjectNavItems } = await import('./project-nav-items');
const { UiProvider } = await import('../../providers/ui-provider');
const { ProjectGoalsNavItem } = await import('./footer/project-goals-nav');
const { ProjectBotsNavItem } = await import('./footer/project-bots-nav');
const { RailPagePanel, railPanelPageOf } = await import('./rail-page-panel');
const { useRailPins } = await import('./rail-pins');

let root: Root | undefined;
afterEach(async () => {
  const mounted = root;
  root = undefined;
  if (mounted) await act(async () => mounted.unmount());
  document.body.replaceChildren();
  apps = [];
  artifacts = [];
  artifactsFlag = true;
  goalsFlag = false;
  allowed = new Set();
  appRead = 'ok';
  artifactRead = 'ok';
  botFlag = false;
  capabilityAccess = { settled: false, tabs: [] };
  bots = [];
  taskCounts = { needs_you: 0, ready: 0, working: 0, scheduled: 0 };
  sessionListReads = 0;
  window.history.replaceState(null, '', '/workspaces/p1/sessions');
});

async function mountNav(nav: React.ReactNode = <ProjectNavItems projectId="p1" review={false} customize={false} />) {
  const host = document.createElement('ul');
  document.body.appendChild(host);
  const mounted = createRoot(host);
  root = mounted;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } });
  await act(async () => {
    mounted.render(
      <QueryClientProvider client={client}>
        <IntlTestProvider>
          <SidebarProvider defaultOpen>{nav}</SidebarProvider>
        </IntlTestProvider>
      </QueryClientProvider>,
    );
  });
  return host;
}

test('standalone Goals navigation stays hidden while the Goal feature is enabled', async () => {
  goalsFlag = true;
  const host = await mountNav(<ProjectGoalsNavItem projectId="p1" />);
  expect(host.querySelector('a[href="/workspaces/p1/goals"]')).toBeNull();
});

test('enabling the Goals UI restores navigation without changing the engine flag', async () => {
  goalsFlag = true;
  const host = await mountNav(
    <UiProvider config={{ standaloneGoalsEnabled: true }}>
      <ProjectGoalsNavItem projectId="p1" />
    </UiProvider>,
  );
  expect(host.querySelector('a[href="/workspaces/p1/goals"]')).not.toBeNull();
});

/** The `sidebar_rail` panel of the Apps, the Artifacts or the Agents page: its row links. */
async function mountRailPanel(page: 'apps' | 'artifacts' | 'bots' = 'apps') {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const mounted = createRoot(host);
  root = mounted;
  await act(async () => {
    mounted.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } })}>
        <IntlTestProvider>
          <SidebarProvider defaultOpen>
            <RailPagePanel projectId="p1" page={page} />
          </SidebarProvider>
        </IntlTestProvider>
      </QueryClientProvider>,
    );
  });
  return host;
}

/** The sidebar's links to the Apps page or the Artifacts gallery. */
const libraryRows = (host: HTMLElement) =>
  Array.from(host.querySelectorAll('a[href]'))
    .filter((a) => /^\/workspaces\/p1\/(apps|artifacts)$/.test(a.getAttribute('href') ?? ''))
    .map((a) => `${a.textContent?.trim()} ${a.getAttribute('href')}`);

/** The links a rail panel lists. */
const panelLinks = (panel: HTMLElement) => Array.from(panel.querySelectorAll('a[href]')).map((a) => a.getAttribute('href'));

test('an admins-only App is in the rail panel for an admin and absent for a member who is not one', async () => {
  apps = [app({}), app({ app_id: 'app-2', slug: 'ops', name: 'Ops', services: [ADMIN_SERVICE] })];
  artifacts = [doc];
  allowed = new Set([PROJECT_ACTIONS.PROJECT_APP_DEPLOY, PROJECT_ACTIONS.PROJECT_APP_ADMIN]);
  expect(panelLinks(await mountRailPanel())).toContain('/workspaces/p1/apps?app=app-2');
  const admin = root;
  root = undefined;
  if (admin) await act(async () => admin.unmount());
  document.body.replaceChildren();
  allowed = new Set([PROJECT_ACTIONS.PROJECT_APP_DEPLOY]);
  expect(panelLinks(await mountRailPanel())).toEqual(['/workspaces/p1/apps?app=app-1']);
});

test('an Apps row and an Artifacts row, each to its own page', async () => {
  apps = [app({})];
  artifacts = [doc];
  allowed = new Set([PROJECT_ACTIONS.PROJECT_APP_DEPLOY]);
  const host = await mountNav();
  expect(libraryRows(host)).toEqual(['Apps /workspaces/p1/apps', 'Artifacts /workspaces/p1/artifacts']);
});

test('a member who cannot deploy, with artifacts and no Apps, sees only Artifacts', async () => {
  artifacts = [doc];
  const host = await mountNav();
  expect(libraryRows(host)).toEqual(['Artifacts /workspaces/p1/artifacts']);
});

test('an open artifact makes Artifacts the current row, not Apps', async () => {
  artifacts = [doc];
  allowed = new Set([PROJECT_ACTIONS.PROJECT_APP_DEPLOY]);
  window.history.pushState({}, '', '/workspaces/p1/artifacts/art-1');
  try {
    const host = await mountNav();
    expect(host.querySelector('a[href="/workspaces/p1/artifacts"]')?.getAttribute('data-active')).toBe('true');
    expect(host.querySelector('a[href="/workspaces/p1/apps"]')?.getAttribute('data-active')).not.toBe('true');
  } finally {
    window.history.pushState({}, '', '/workspaces/p1/sessions');
  }
});

test('no Artifacts, no App and no right to deploy: no row at all', async () => {
  artifactsFlag = false;
  const host = await mountNav();
  expect(libraryRows(host)).toEqual([]);
});

test('the Artifacts gallery and an artifact are the Artifacts page, the Apps page is Apps; other routes are not', () => {
  expect(railPanelPageOf('p1', '/workspaces/p1/artifacts')).toBe('artifacts');
  expect(railPanelPageOf('p1', '/workspaces/p1/artifacts/art-1')).toBe('artifacts');
  expect(railPanelPageOf('p1', '/workspaces/p1/apps')).toBe('apps');
  expect(railPanelPageOf('p1', '/workspaces/p1/goals')).toBe('goals');
  expect(railPanelPageOf('p1', '/workspaces/p1/artifactsx')).toBeNull();
  expect(railPanelPageOf('p1', '/workspaces/p2/artifacts')).toBeNull();
});

test('a stored rail pin of the Artifacts page becomes a pin of Apps, once', async () => {
  const seen: string[][] = [];
  function Pins() {
    seen.push(useRailPins('p1').pins);
    return null;
  }
  for (const [stored, pins] of [
    ['["artifacts","review"]', ['apps', 'review']],
    ['["apps","artifacts"]', ['apps']],
    ['["goals"]', ['goals']],
  ] as const) {
    localStorage.setItem('kortix:rail-pins:v2:p1', stored);
    const mounted = createRoot(document.createElement('div'));
    await act(async () => mounted.render(<Pins />));
    expect(seen.at(-1)).toEqual([...pins]);
    await act(async () => mounted.unmount());
  }
  localStorage.removeItem('kortix:rail-pins:v2:p1');
});

test('a reader refused App read (403) still finds their artifacts in the rail panel and the Artifacts row', async () => {
  apps = [app({})];
  artifacts = [doc];
  appRead = 'denied';
  const panel = await mountRailPanel('artifacts');
  expect(panelLinks(panel)).toEqual(['/workspaces/p1/artifacts/art-1']);
  expect(panel.querySelector('.animate-pulse')).toBeNull();
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  expect(libraryRows(await mountNav())).toEqual(['Artifacts /workspaces/p1/artifacts']);
});

test('a reader refused artifact read (403) still finds the Apps in the rail panel', async () => {
  apps = [app({})];
  artifacts = [doc];
  artifactRead = 'denied';
  const panel = await mountRailPanel();
  expect(Array.from(panel.querySelectorAll('a[href]')).map((a) => a.getAttribute('href'))).toEqual(['/workspaces/p1/apps?app=app-1']);
});

test('the Apps panel shows loading rows while the list is on its way, then the Apps only', async () => {
  apps = [app({})];
  artifacts = [doc];
  appRead = 'loading';
  const panel = await mountRailPanel();
  expect(panel.querySelectorAll('a[href]').length).toBe(0);
  expect(panel.querySelectorAll('.animate-pulse').length).toBeGreaterThan(0);
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  appRead = 'ok';
  const loaded = await mountRailPanel();
  expect(Array.from(loaded.querySelectorAll('a[href]')).map((a) => a.getAttribute('href'))).toEqual(['/workspaces/p1/apps?app=app-1']);
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  // The Artifacts panel lists the artifacts only.
  expect(panelLinks(await mountRailPanel('artifacts'))).toEqual(['/workspaces/p1/artifacts/art-1']);
});

test('kortix_v2_ux on: the Bots block lists each live Bot under its heading, My Kortix first', async () => {
  botFlag = true;
  const access = { use: true, configure: true, share: true };
  bots = [
    { bot_id: 'kortix', name: 'My Kortix', builtin: true, access },
    { bot_id: 'scout', name: 'Scout', access },
    { bot_id: 'gone', name: 'Gone', archived_at: '2026-12-01T00:00:00.000Z', access },
  ];
  const host = await mountNav(<ProjectBotsNavItem projectId="p1" />);
  const hrefs = Array.from(host.querySelectorAll('a[href]')).map((a) => a.getAttribute('href'));
  // The heading (its name and its All Bots grid), then one row per live Bot (an archived one is not drawn).
  expect(hrefs).toEqual(['/workspaces/p1/agent', '/workspaces/p1/agent', '/workspaces/p1/agent/kortix', '/workspaces/p1/agent/scout']);
  expect(host.querySelector('a[href="/workspaces/p1/agent/scout"]')?.textContent).toContain('Scout');
  expect(host.querySelector('button[aria-label="New agent"]')).not.toBeNull();
  expect(host.querySelector('[aria-busy]')).toBeNull();
});

test('kortix_v2_ux on: a Bot row shows one signal mark or nothing, never a needs-you count', async () => {
  botFlag = true;
  const access = { use: true, configure: true, share: true };
  bots = [
    { bot_id: 'scout', name: 'Scout', unread: true, needs_you_count: 4, access },
    { bot_id: 'ledger', name: 'Ledger', unread: true, access },
    { bot_id: 'quiet', name: 'Quiet', access },
  ];
  const host = await mountNav(<ProjectBotsNavItem projectId="p1" />);
  const scout = host.querySelector('a[href="/workspaces/p1/agent/scout"]')!;
  const ledger = host.querySelector('a[href="/workspaces/p1/agent/ledger"]')!;
  const quiet = host.querySelector('a[href="/workspaces/p1/agent/quiet"]')!;
  // Needs you wins over unread (#14647): one mark, never the count.
  expect(scout.querySelectorAll('[role="img"]')).toHaveLength(1);
  expect(scout.querySelector('[data-signal="needs_you"]')).not.toBeNull();
  expect(scout.textContent).toBe('Scout');
  expect(ledger.querySelector('[role="img"][aria-label="Unread"]')).not.toBeNull();
  expect(quiet.querySelector('[role="img"]')).toBeNull();
  expect(quiet.textContent).toBe('Quiet');
});

test('kortix_v2_ux on: every row shown, no More menu and no Customize sidebar, no Tasks row', async () => {
  botFlag = true;
  taskCounts = { needs_you: 2, ready: 1, working: 5, scheduled: 1 };
  artifacts = [doc];
  const host = await mountNav(<ProjectBotNavItems projectId="p1" />);
  const off = await mountNav();
  const hrefs = Array.from(host.querySelectorAll('a[href]')).map((a) => a.getAttribute('href'));
  const offHrefs = Array.from(off.querySelectorAll('a[href]')).map((a) => a.getAttribute('href'));
  // Every row the flag-off sidebar draws is a visible row here.
  for (const href of offHrefs.filter((h) => !h?.startsWith('/workspaces/p1/agent'))) expect(hrefs).toContain(href);
  // No Tasks row.
  expect(host.querySelector('a[href^="/workspaces/p1/tasks"]')).toBeNull();
  // No More menu, so nothing hides behind it and "Customize sidebar" is gone.
  const mores = Array.from(host.querySelectorAll('button')).filter((button) => button.textContent?.includes('More'));
  expect(mores).toHaveLength(0);
  expect(host.textContent).not.toContain('Customize sidebar');
  // No Bots row among the nav rows: the Bots block has its own place after them.
  expect(host.querySelector('a[href^="/workspaces/p1/agent"]')).toBeNull();
});

test('kortix_v2_ux off: no Bots row and no spinner', async () => {
  bots = [{ bot_id: 'scout', name: 'Scout', access: { use: true, configure: true, share: true } }];
  taskCounts = { needs_you: 2, ready: 1, working: 0, scheduled: 0 };
  const host = await mountNav();
  expect(host.querySelector('a[href^="/workspaces/p1/agent"]')).toBeNull();
  // The plain rows: no Tasks row and no agents' More fold. The plain More row (a menu: Customize sidebar) stays.
  expect(host.querySelector('a[href^="/workspaces/p1/tasks"]')).toBeNull();
  const mores = Array.from(host.querySelectorAll('button')).filter((button) => button.textContent?.includes('More'));
  expect(mores.every((button) => /^(menu|dialog)$/.test(button.getAttribute('aria-haspopup') ?? ''))).toBe(true);
  expect(host.querySelector('[aria-busy]')).toBeNull();
});

test('kortix_v2_ux on, an Agent open: the sidebar Agents and the rail Agents panel list Agents only, no session list', async () => {
  botFlag = true;
  const access = { use: true, configure: true, share: true };
  bots = [
    { bot_id: 'kortix', name: 'My Kortix', builtin: true, access },
    { bot_id: 'scout', name: 'Scout', access },
    { bot_id: 'ledger', name: 'Ledger', access },
  ];
  window.history.replaceState(null, '', '/workspaces/p1/agent/scout');
  const sidebar = await mountNav(<ProjectBotsNavItem projectId="p1" />);
  // The open Agent's settings rows (`?settings=`) show once its config read settles: not part of this check.
  const agentLinks = panelLinks(sidebar).filter((href) => !href?.includes('?settings='));
  expect(agentLinks).toEqual(['/workspaces/p1/agent', '/workspaces/p1/agent', '/workspaces/p1/agent/kortix', '/workspaces/p1/agent/scout', '/workspaces/p1/agent/ledger']);
  expect(sidebar.querySelector('a[href="/workspaces/p1/agent/scout"]')?.getAttribute('aria-current')).toBe('page');
  const plain = root;
  root = undefined;
  if (plain) await act(async () => plain.unmount());
  document.body.replaceChildren();
  // The `sidebar_rail` Agents panel: the Agents, and no Sessions tab or section under the open one.
  const panel = await mountRailPanel('bots');
  expect(panelLinks(panel)).toEqual(['/workspaces/p1/agent/kortix', '/workspaces/p1/agent/scout', '/workspaces/p1/agent/ledger']);
  expect(panel.querySelector('[role="tab"]')).toBeNull();
  expect(panel.textContent).not.toContain('Sessions');
  expect(sessionListReads).toBe(0);
});
