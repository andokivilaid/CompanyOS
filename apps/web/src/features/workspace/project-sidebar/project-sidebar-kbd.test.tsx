/**
 * The mobile sidebar sheet rendered the desktop-only Ctrl/Cmd+J shortcut hint
 * inline in the New-session row — invisible at rest but revealed by the
 * sticky hover a tap leaves behind, so phone users saw a keyboard shortcut
 * that does not apply to them (KRTX-2005). The hint renders on desktop only
 * now; the row itself stays.
 */
import { afterEach, expect, jest, mock, test } from 'bun:test';
import React, { act } from 'react';
import { environmentManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { configureKortix, PROJECT_ACTIONS } from '@kortix/sdk';
import { permissionProbeKey, qk } from '@kortix/sdk/react';
import { createRoot, type Root } from 'react-dom/client';
import { Window } from 'happy-dom';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

const win = new Window();
const globals = globalThis as Record<string, unknown>;
globals.window = win;
globals.document = win.document;
globals.navigator = win.navigator;
globals.location = win.location;
globals.history = win.history;
globals.requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
globals.cancelAnimationFrame = (id: number) => clearTimeout(id);
// The mobile sheet is a dialog: its focus guards and dismiss layer
// read DOM constructor globals at mount. Bun ships its own `Event` family, so
// `key in globals` alone would leave happy-dom's document rejecting bun-realm
// event objects. Mirror the happy-dom window OVER bun's DOM classes, except
// the async/network primitives bun's own loop must keep.
const KEEP_BUN = new Set([
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
  'queueMicrotask', 'structuredClone', 'fetch', 'Request', 'Response',
  'Headers', 'FormData', 'Blob', 'URL', 'URLSearchParams', 'AbortController',
  'AbortSignal', 'crypto', 'performance', 'console', 'process', 'Buffer',
  'TextEncoder', 'TextDecoder', 'atob', 'btoa', 'WebSocket', 'Worker',
  'MessageChannel', 'MessagePort', 'SharedArrayBuffer', 'Atomics',
]);
for (const key of Object.getOwnPropertyNames(win)) {
  if (KEEP_BUN.has(key) || key === 'window' || key === 'document' || key === 'self') continue;
  try {
    const value = (win as unknown as Record<string, unknown>)[key];
    if (value !== null && (typeof value === 'function' || typeof value === 'object')) {
      globals[key] = value;
    }
  } catch {
    // Cross-realm accessors that throw on read are globals bun already provides.
  }
}

const translate = Object.assign((key: string) => key, { raw: (key: string) => key });
const translationsMock = () => ({ useTranslations: () => translate, useLocale: () => 'en' });
mock.module('@/i18n/use-translations', translationsMock);
mock.module('@kortix/ui/i18n', translationsMock);
let newSessionCalls = 0;
mock.module('@kortix/ui/internal/hooks/projects/use-new-project-session', () => ({
  useNewProjectSession: () => () => {
    newSessionCalls += 1;
  },
}));
// The `chat` flag, read by the sidebar through the SDK hook.
let channelsOn = false;
// The `sidebar_rail` flag: the desktop icon rail.
let railOn = false;
// The `agent_rail` flag: the rail of My Kortix, the primary agents, the shared pages and Customize.
let agentRailOn = false;
// Every other flag: a project that turned on every other experiment.
let otherFlagsOn = false;
let standaloneGoalsEnabled = false;
// A host with permission probes: each probe answers from the seeded cache. Without them every probe is allowed.
let accountApiEnabled = false;
const realSdkReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...realSdkReact,
  useFeatureFlag: (_projectId: string, key: string) => ({
    enabled:
      key === 'chat'
        ? channelsOn
        : key === 'sidebar_rail'
          ? railOn
          : key === 'agent_rail'
            ? agentRailOn
            : otherFlagsOn,
    isLoading: false,
  }),
  useProjectSpaces: () => ({
    data: [
      { space_id: 'S1', kind: 'channel', slug: 'general', name: 'general', is_default: true, archived_at: null },
      { space_id: 'S2', kind: 'channel', slug: 'old', name: 'old', is_default: false, archived_at: '2026-01-01T00:00:00.000Z' },
      { space_id: 'S3', kind: 'dm', slug: null, name: 'kortix', is_default: false, archived_at: null },
    ],
    isError: false,
    refetch: () => undefined,
  }),
  useVisibleAgents: () => [{ name: 'kortix' }, { name: 'meta' }],
  useCreateProjectSpace: () => ({ mutate: () => undefined, isPending: false }),
  useUpdateProjectSpace: () => ({ mutate: () => undefined, isPending: false }),
  // 3 unread, one of them a question (Needs you): the sidebar still shows no Inbox row.
  useNotificationInbox: () => ({
    data: { notifications: [{ id: 'n1', kind: 'question', read: false }], unread_count: 3 },
    unreadCount: 3,
  }),
  // A server with no needs-you list: Review counts the summary and the open asks.
  useNeedsYou: () => ({ data: undefined, isError: true }),
  // Review waits on the viewer: 2 change requests, 1 agent question and 1
  // connector approval (approvals are already in the summary): the count is 3.
  useReviewSummary: () => ({ data: { needs_you_total: 2, needs_you_by_session: {} } }),
  useSessionAsks: () => ({ data: { asks: [{ kind: 'question' }, { kind: 'approval' }] } }),
}));
// The Customize access rule: `review` is the caller's to read and act on unless a test says otherwise.
let reviewAccess: { settled: boolean; tabs: string[] } = { settled: true, tabs: ['review'] };
const realSettingsNav = await import('@kortix/ui/internal/layout/project-settings-nav');
mock.module('@kortix/ui/internal/layout/project-settings-nav', () => ({
  ...realSettingsNav,
  useCapabilityAccess: () => reviewAccess,
}));
mock.module('@kortix/ui/internal/hooks/projects/new-session-guard', () => ({
  useIsCreatingProjectSession: () => false,
}));
mock.module('@kortix/ui/internal/stores/billing-account-context', () => ({
  useBillingAccountId: () => 'synthetic-account',
  useBillingAccountResolved: () => true,
}));
mock.module('@kortix/ui/workspace/sidebar/project-session-list', () => ({
  ProjectSessionList: ({ secondary }: { secondary?: boolean }) =>
    React.createElement('div', { 'data-testid': 'session-list', 'data-secondary': secondary ? 'true' : 'false' }),
}));
mock.module('@/features/workspace/project-sidebar/workspace-switcher', () => ({
  WorkspaceSwitcher: () => React.createElement('div', { 'data-testid': 'switcher' }),
}));
const realComputerConnect = await import('@kortix/ui/internal/tunnel/computer-connect');
mock.module('@kortix/ui/internal/tunnel/computer-connect', () => ({
  ...realComputerConnect,
  ComputerConnectModal: () => null,
  // The sidebar's Apps and extensions window reads it.
  useOwnsPairedComputer: () => ({ isSuccess: true, owns: false, owned: [] }),
}));
mock.module('@kortix/ui/internal/layout/connect-mcp-modal', () => ({
  ConnectMcpModal: () => null,
}));
mock.module('@kortix/ui/workspace/sidebar/footer/project-promo-cards', () => ({
  ProjectPromoCards: () => null,
}));
mock.module('@kortix/ui/workspace/sidebar/footer/workspace-alerts', () => ({
  WorkspaceAlerts: () => null,
}));
mock.module('@kortix/ui/workspace/sidebar/footer/project-balance-warning', () => ({
  SidebarBalanceWarning: () => null,
}));
mock.module('@kortix/ui/workspace/sidebar/footer/project-upgrade-button', () => ({
  SidebarUpgradeButton: () => null,
}));
mock.module('@kortix/ui/workspace/repository-disconnected', () => ({
  ProjectRepositoryDisconnectedAlert: () => null,
}));
// A signed-in viewer: the nav rows render as for a real person.
const realUiProvider = await import('@kortix/ui/providers/ui-provider');
mock.module('@kortix/ui/providers/ui-provider', () => ({
  ...realUiProvider,
  useUiViewerId: () => 'synthetic-viewer',
  useUiHostConfig: () => ({ standaloneGoalsEnabled, accountApiEnabled }),
}));
mock.module('@kortix/ui/internal/layout/open-command-palette', () => ({
  openCommandPalette: () => undefined,
}));

const { SidebarProvider, useSidebar } = await import('@kortix/ui/sidebar');
const { ProjectSidebar } = await import('@kortix/ui/workspace/sidebar/project-sidebar');
const { AgentFacesProvider } = await import('@kortix/ui/workspace');

let root: Root | undefined;
// Cross-realm DOM: happy-dom's HTMLElement tree is structurally narrower
// than lib.dom's, so the container keeps its own minimal shape and the
// createRoot argument casts through unknown.
let container: { innerHTML: string; remove(): void } | undefined;

/** Opens the mobile sheet on mount: its content only exists while open. */
function MobileOpenHarness({ projectId, menu }: { projectId: string; menu?: React.ReactNode }) {
  const { openMobile, setOpenMobile } = useSidebar();
  React.useEffect(() => {
    setOpenMobile(true);
  }, [setOpenMobile]);
  return React.createElement(
    React.Fragment,
    null,
    // Outside the sheet: whether the sheet is open.
    React.createElement('span', { 'data-testid': 'sheet', 'data-open': openMobile ? 'true' : 'false' }),
    React.createElement(ProjectSidebar, { projectId, menu }),
  );
}

async function mountSidebar(
  width: number,
  seed?: (client: QueryClient) => void,
  {
    projectId = 'synthetic-project',
    menu,
    wrap = (sidebar) => sidebar,
  }: { projectId?: string; menu?: React.ReactNode; wrap?: (sidebar: React.ReactElement) => React.ReactElement } = {},
) {
  (win as unknown as { innerWidth: number }).innerWidth = width;
  const raw = win.document.createElement('div');
  container = raw;
  win.document.body.appendChild(raw);
  root = createRoot(raw as unknown as Parameters<typeof createRoot>[0]);
  const mobile = width < 768;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  seed?.(queryClient);
  await act(async () => {
    root!.render(
      // The channels nav's permission probe reads a QueryClient.
      React.createElement(
        QueryClientProvider,
        { client: queryClient },
        React.createElement(
          SidebarProvider,
          null,
          wrap(
            mobile
              ? React.createElement(MobileOpenHarness, { projectId, menu })
              : React.createElement(ProjectSidebar, { projectId, menu }),
          ),
        ),
      ),
    );
  });
}

afterEach(async () => {
  try {
    localStorage.clear();
  } catch {
    // No storage in this environment.
  }
  channelsOn = false;
  railOn = false;
  agentRailOn = false;
  otherFlagsOn = false;
  standaloneGoalsEnabled = false;
  accountApiEnabled = false;
  newSessionCalls = 0;
  reviewAccess = { settled: true, tabs: ['review'] };
  if (root) {
    const r = root;
    root = undefined;
    await act(async () => r.unmount());
  }
  container?.remove();
  container = undefined;
});

test('the desktop rail keeps the Ctrl/Cmd+J shortcut hint on the New-session row', async () => {
  await mountSidebar(1280);
  expect(container!.innerHTML).toContain('newSession');
  expect(container!.innerHTML).toContain('data-slot="kbd-group"');
});

test('the mobile sheet renders no keyboard shortcut hint (KRTX-2005)', async () => {
  await mountSidebar(390);
  // The mobile sheet renders through a portal: its content mounts into document.body,
  // not into the test container the provider renders into.
  expect(document.body.innerHTML).toContain('newSession');
  expect(document.body.innerHTML).not.toContain('data-slot="kbd-group"');
});

test('with chat on, the sidebar is Spaces only (Cmd+J still opens the new-session composer): Review, the personal chat at /chat, the live channels, and the session list waiting in More as the secondary list', async () => {
  // The layout #11783 set (ProjectSpacesNav, SidebarMoreGroup): no New session
  // row and no Direct messages section; a DM is one more space in the list.
  channelsOn = true;
  await mountSidebar(1280);
  // The session list waits in "More" at the bottom, closed by default.
  expect(container!.innerHTML).not.toContain('data-testid="session-list"');
  const more = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'more');
  expect(more).toBeDefined();
  await act(async () => {
    more!.click();
  });
  const html = container!.innerHTML;
  expect(html).not.toContain('newSession');
  expect(html).not.toContain('oneChat');
  expect(html).not.toContain('spaces.directMessages');
  // Review first, then the person's own space (their chat with My Kortix, at /chat), then the channels.
  const review = html.indexOf('href="/workspaces/synthetic-project/review"');
  const personal = html.indexOf('href="/workspaces/synthetic-project/chat"');
  const general = html.indexOf('href="/workspaces/synthetic-project/c/general"');
  expect(review).toBeGreaterThan(-1);
  expect(personal).toBeGreaterThan(review);
  expect(general).toBeGreaterThan(personal);
  // The My Kortix DM is that personal row, never a second row of its own.
  expect(html).not.toContain('href="/workspaces/synthetic-project/dm/kortix"');
  // Live channels only, under the Channels heading and its + (New channel).
  expect(html).not.toContain('/c/old');
  const addChannel = html.indexOf('spaces.addChannel');
  expect(addChannel).toBeGreaterThan(personal);
  expect(addChannel).toBeLessThan(general);
  // The session list is the secondary list, below the spaces.
  expect(html).toContain('data-testid="session-list" data-secondary="true"');
  expect(html.indexOf('data-testid="session-list"')).toBeGreaterThan(general);
  await act(async () => {
    win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'j', metaKey: true }));
  });
  // A regular session starts as with chat off: `newSessionHref`, never the default channel.
  expect(newSessionCalls).toBe(1);
});

test('with chat off, the sidebar keeps New session, the session list and Cmd+J', async () => {
  await mountSidebar(1280);
  const html = container!.innerHTML;
  expect(html).toContain('data-testid="session-list" data-secondary="false"');
  expect(html).toContain('newSession');
  expect(html).not.toContain('spaces.channels');
  expect(html).not.toContain('href="/workspaces/synthetic-project/chat"');
  await act(async () => {
    win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'j', metaKey: true }));
  });
  expect(newSessionCalls).toBe(1);
});

// Inbox (`/inbox`, the person's notifications) is not a sidebar nav row in any
// variant (KRTX-4949): it opens from the workspace menu (`workspace-switcher.tsx`),
// ⌘K and the notification toast. A Needs-you notification waits (the inbox mock
// above), so a row would also carry its count badge.
const INBOX = ['href="/inbox"', 'inbox.title'];

function expectNoInbox(html: string) {
  for (const needle of INBOX) expect(html).not.toContain(needle);
}

test('the desktop sidebar has no Inbox row (KRTX-4949)', async () => {
  await mountSidebar(1280);
  expect(document.body.innerHTML).toContain('newSession');
  expectNoInbox(document.body.innerHTML);
});

test('the mobile sheet has no Inbox row (KRTX-4949)', async () => {
  await mountSidebar(390);
  expect(document.body.innerHTML).toContain('newSession');
  expectNoInbox(document.body.innerHTML);
});

test('with chat on, neither the Spaces list nor the opened More group has an Inbox row (KRTX-4949)', async () => {
  channelsOn = true;
  await mountSidebar(1280);
  expectNoInbox(document.body.innerHTML);
  const more = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'more');
  expect(more).toBeDefined();
  await act(async () => {
    more?.click();
  });
  const html = document.body.innerHTML;
  // The Spaces list still renders (Review is its first row; the test above checks the order).
  expect(html).toContain('href="/workspaces/synthetic-project/review"');
  expectNoInbox(html);
});

// Review (`/workspaces/<id>/review`: change requests, agent questions,
// approvals) is a sidebar row in every variant. With chat off it had no row
// at all after Inbox left the sidebar (KRTX-4949): change requests were
// reachable only through ⌘K or a typed URL, while the mobile drawer lists
// Review as a top row.
const REVIEW_HREF = '/workspaces/synthetic-project/review';
const reviewLinks = () => [...document.querySelectorAll(`a[href="${REVIEW_HREF}"]`)];

test('the desktop sidebar shows Review first under New session, with what waits on the viewer', async () => {
  await mountSidebar(1280);
  // `sidebar_rail` off: no rail, the sidebar as it was.
  expect((container as unknown as HTMLElement).querySelector('nav[aria-label="navigation"]')).toBeNull();
  const links = reviewLinks();
  expect(links).toHaveLength(1);
  // 2 from the review summary + 1 open question; the approval is already in the summary.
  expect(links[0]!.textContent).toBe('spaces.review3');
  const html = container!.innerHTML;
  const review = html.indexOf(`href="${REVIEW_HREF}"`);
  expect(review).toBeGreaterThan(html.indexOf('newSession'));
  expect(review).toBeLessThan(html.indexOf('data-testid="session-list"'));
});

test('sidebar_rail on, desktop: Home and Review, then More; Settings below at the bottom; Review leaves the sessions panel', async () => {
  railOn = true;
  await mountSidebar(1280);
  const rail = (container as unknown as HTMLElement).querySelector('nav[aria-label="navigation"]');
  expect(rail).not.toBeNull();
  const order = [...rail!.querySelectorAll('a[aria-label], button[aria-label]')].map((el) => el.getAttribute('aria-label'));
  // The logo is a mark, not a control. More follows Review; Settings and the panel toggle sit at the bottom.
  expect(order.slice(0, 3)).toEqual(['home', 'review', 'more']);
  expect(order.slice(-2)).toEqual(['settings', 'collapse']);
  // No Search or Spaces button on the rail: ⌘K and the More menu reach them.
  expect(rail!.querySelector('button[aria-label="search"]')).toBeNull();
  // Home: New session and the sessions, no page rows.
  expect(container!.innerHTML).toContain('newSession');
  const links = reviewLinks();
  expect(links).toHaveLength(1);
  expect(rail!.contains(links[0]!)).toBe(true);
});

// The pages this harness serves (Drive needs a platform that stores files). Apps and Artifacts are
// two rows (#14612): Apps shows to a caller who can deploy an App, Artifacts with the `artifacts` flag.
const PAGE_HREFS = ['review', 'settings/general', 'apps', 'artifacts'].map((page) => `/workspaces/synthetic-project/${page}`);
const linkedHrefs = (scope: ParentNode | null) =>
  scope ? [...scope.querySelectorAll('a[href]')].map((a) => a.getAttribute('href') ?? '') : [];

/** Whether the viewer may deploy Apps: the permission probe answer, cached as the API returns it. */
function seedAppDeploy(client: QueryClient, allowed: boolean, projectId = 'synthetic-project') {
  client.setQueryData(qk.project.summary(projectId), { project_id: projectId, account_id: 'synthetic-account' });
  client.setQueryData(
    permissionProbeKey('synthetic-account', 'synthetic-viewer', PROJECT_ACTIONS.PROJECT_APP_DEPLOY, {
      resourceType: 'project',
      resourceId: projectId,
    }),
    { allowed },
  );
}
const seedAppDeployer = (client: QueryClient) => seedAppDeploy(client, true);

// The Apps icon of the v2 bottom bar, beside the workspace switcher (KRTX-6335).
const APPS_LABEL = 'text89dd748442c1';
const switcher = React.createElement('button', { type: 'button', 'data-testid': 'switcher' }, 'Workspace');
const footer = () => document.querySelector('[data-slot="sidebar-footer"]');
const footerApps = () => [...(footer()?.querySelectorAll<HTMLAnchorElement>(`a[aria-label="${APPS_LABEL}"]`) ?? [])];

test('kortix_v2_ux on: one Apps icon in the bottom bar beside the switcher, to the open workspace\'s Apps', async () => {
  otherFlagsOn = true;
  accountApiEnabled = true;
  await mountSidebar(1280, seedAppDeployer, { menu: switcher });
  expect(footer()?.querySelector('[data-testid="switcher"]')).not.toBeNull();
  expect(footerApps().map((a) => a.getAttribute('href'))).toEqual(['/workspaces/synthetic-project/apps']);
  // The icons it joins stay: Review, Artifacts, the gear.
  expect(linkedHrefs(footer())).toEqual(
    ['review', 'apps', 'artifacts', 'settings/general'].map((page) => `/workspaces/synthetic-project/${page}`),
  );
});

test('kortix_v2_ux on: in another workspace the Apps icon opens that workspace\'s Apps', async () => {
  otherFlagsOn = true;
  accountApiEnabled = true;
  await mountSidebar(1280, (client) => seedAppDeploy(client, true, 'second-project'), { projectId: 'second-project', menu: switcher });
  expect(footerApps().map((a) => a.getAttribute('href'))).toEqual(['/workspaces/second-project/apps']);
});

test('kortix_v2_ux on: no Apps icon for a viewer who cannot deploy and has no App to open; one App shows it', async () => {
  otherFlagsOn = true;
  accountApiEnabled = true;
  const seed = (apps: unknown[]) => (client: QueryClient) => {
    seedAppDeploy(client, false);
    client.setQueryData(qk.project.apps('synthetic-project'), apps);
  };
  await mountSidebar(1280, seed([]), { menu: switcher });
  expect(footer()).not.toBeNull();
  expect(footerApps()).toHaveLength(0);
  await act(async () => root?.unmount());
  root = undefined;
  await mountSidebar(1280, seed([{ app_id: 'synthetic-app' }]), { menu: switcher });
  expect(footerApps()).toHaveLength(1);
});

test('kortix_v2_ux off: the bottom bar has no Apps icon', async () => {
  accountApiEnabled = true;
  await mountSidebar(1280, seedAppDeployer, { menu: switcher });
  expect(footer()).not.toBeNull();
  expect(footerApps()).toHaveLength(0);
});

test('kortix_v2_ux on, sidebar_rail off: no rail; every page is a row of the one sidebar', async () => {
  otherFlagsOn = true;
  await mountSidebar(1280, seedAppDeployer);
  expect(document.querySelector('nav[aria-label="navigation"]')).toBeNull();
  // With kortix_v2_ux on, the pages below the agents fold under their More row: open it first.
  const fold = [...document.querySelectorAll<HTMLButtonElement>('[data-slot="sidebar-inner"] button[aria-expanded="false"]')].find((button) =>
    /more/i.test(button.textContent ?? ''),
  );
  if (fold) await act(async () => fold.click());
  const rows = linkedHrefs(document.querySelector('[data-slot="sidebar-inner"]'));
  for (const href of PAGE_HREFS) expect(rows).toContain(href);
});

test('sidebar_rail off: no Customize row; the footer gear opens /settings/general', async () => {
  otherFlagsOn = true;
  await mountSidebar(1280, seedAppDeployer);
  const sidebar = document.querySelector('[data-slot="sidebar-inner"]');
  const hrefs = linkedHrefs(sidebar);
  expect(hrefs).toContain('/workspaces/synthetic-project/settings/general');
  expect(hrefs.some((href) => /\/admin(\/|$)/.test(href))).toBe(false);
  expect(sidebar?.querySelector('a[aria-label="settings"]')).not.toBeNull();
});

test('sidebar_rail on: the rail gear replaces Customize', async () => {
  otherFlagsOn = true;
  railOn = true;
  await mountSidebar(1280, seedAppDeployer);
  const rail = document.querySelector('nav[aria-label="navigation"]');
  expect(linkedHrefs(rail)).toContain('/workspaces/synthetic-project/settings/general');
  expect(linkedHrefs(rail)).not.toContain('/workspaces/synthetic-project/settings');
});

test('sidebar_rail on: every page stays reachable, on the rail or in its More menu', async () => {
  otherFlagsOn = true;
  railOn = true;
  await mountSidebar(1280, seedAppDeployer);
  const rail = document.querySelector('nav[aria-label="navigation"]');
  expect(rail).not.toBeNull();
  // On the rail: Settings, Artifacts and Review (the v2 Agents page too).
  for (const page of ['settings/general', 'artifacts', 'review', 'agent']) expect(linkedHrefs(rail)).toContain(`/workspaces/synthetic-project/${page}`);
  await act(async () => rail?.querySelector<HTMLButtonElement>('button[aria-label="more"]')?.click());
  // The More menu is portaled out of the rail: the rail plus the open menu are the whole navigation.
  for (const href of PAGE_HREFS) expect(linkedHrefs(document)).toContain(href);
  expect(linkedHrefs(document)).not.toContain('/workspaces/synthetic-project/goals');
  // A page on the rail is not repeated in the menu.
  expect(linkedHrefs(document).filter((href) => href === REVIEW_HREF)).toHaveLength(1);
  expect(linkedHrefs(document).filter((href) => href === '/workspaces/synthetic-project/artifacts')).toHaveLength(1);
});

test('sidebar_rail on: the pin on a More row puts that page on the rail before More, and the pin again takes it off', async () => {
  otherFlagsOn = true;
  standaloneGoalsEnabled = true;
  railOn = true;
  await mountSidebar(1280, seedAppDeployer);
  const rail = (container as unknown as HTMLElement).querySelector('nav[aria-label="navigation"]')!;
  const railLinks = () => linkedHrefs(rail).length;
  const before = railLinks();
  await act(async () => (rail.querySelector('button[aria-label="more"]') as HTMLButtonElement).click());
  // The pin on the Goals row.
  const goals = document.querySelector('a[href="/workspaces/synthetic-project/goals"]')!;
  const pin = goals.closest('.group\\/pin')?.querySelector('button[aria-label="pinTab"]') as HTMLButtonElement;
  expect(pin).not.toBeNull();
  await act(async () => pin.click());
  expect(railLinks()).toBe(before + 1);
  expect(linkedHrefs(rail)).toContain('/workspaces/synthetic-project/goals');
  // Right before More: Review, then the pinned icon, then More.
  const more = rail.querySelector('button[aria-label="more"]')!;
  const pinned = rail.querySelector('a[href="/workspaces/synthetic-project/goals"]')!;
  expect(rail.querySelector(`a[href="${REVIEW_HREF}"]`)!.compareDocumentPosition(pinned) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(pinned.compareDocumentPosition(more) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const unpin = document.querySelector('button[aria-label="unpinTab"]') as HTMLButtonElement;
  expect(unpin).not.toBeNull();
  await act(async () => unpin.click());
  expect(railLinks()).toBe(before);
});

test('sidebar_rail on, phone: no rail, the mobile sheet is unchanged', async () => {
  railOn = true;
  await mountSidebar(390);
  expect(document.querySelector('nav[aria-label="navigation"]')).toBeNull();
  expect(reviewLinks()).toHaveLength(1);
});

test('the mobile sheet shows the Review row', async () => {
  await mountSidebar(390);
  expect(reviewLinks()).toHaveLength(1);
});

test('a viewer who may not act on Review gets no Review row, the rule of the mobile drawer', async () => {
  reviewAccess = { settled: true, tabs: [] };
  await mountSidebar(1280);
  expect(container!.innerHTML).toContain('newSession');
  expect(reviewLinks()).toHaveLength(0);
});

test('no Review row before the access probes settle', async () => {
  reviewAccess = { settled: false, tabs: [] };
  await mountSidebar(1280);
  expect(reviewLinks()).toHaveLength(0);
});

test('with chat on, Review is one row: first in the Spaces list, not again in the opened More group', async () => {
  channelsOn = true;
  await mountSidebar(1280);
  const more = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'more');
  expect(more).toBeDefined();
  await act(async () => {
    more!.click();
  });
  expect(container!.innerHTML).toContain('data-testid="session-list" data-secondary="true"');
  const links = reviewLinks();
  expect(links).toHaveLength(1);
  expect(links[0]!.textContent).toBe('spaces.review3');
});

test('agent_rail on, desktop: the rail lists My Kortix, the primary agents and the shared pages; an agent shows its settings under New session', async () => {
  agentRailOn = true;
  const agent = (name: string, extra: Record<string, unknown> = {}) => ({ name, path: `agents/${name}.md`, description: null, mode: null, ...extra });
  await mountSidebar(1280, (client) => {
    client.setQueryData(qk.project.detail('synthetic-project'), {
      config: {
        default_agent: 'mykortix',
        agents: [agent('mykortix', { primary: true, platform: true }), agent('support', { primary: true }), agent('helper', { mode: 'subagent' })],
      },
    });
  });
  const rail = document.querySelector('nav[aria-label="navigation"]');
  const labels = [...(rail?.querySelectorAll('button') ?? [])].map((b) => b.getAttribute('aria-label'));
  // My Kortix, then the primary agents. A non-primary agent is not on the rail.
  expect(labels.slice(0, 2)).toEqual(['My Kortix', 'Support']);
  expect(labels).not.toContain('Helper');
  // The shared pages are rail links of their own, whatever the panel shows.
  expect(linkedHrefs(rail)).toContain('/workspaces/synthetic-project/sessions');
  // My Kortix is the first place: New session and its sessions, no settings (it has no page).
  const panel = () => document.querySelector('[data-slot="sidebar-inner"]');
  expect(linkedHrefs(panel())).toContain('/workspaces/synthetic-project?new=1');
  expect(linkedHrefs(panel())).not.toContain('/workspaces/synthetic-project/settings/agents/support?tab=triggers');
  // Support: four settings rows right under New session; the rest open in the More menu beside the panel.
  await act(async () => rail?.querySelector<HTMLButtonElement>('button[aria-label="Support"]')?.click());
  expect(linkedHrefs(panel())).toContain('/workspaces/synthetic-project/settings/agents/support?tab=triggers');
  expect(linkedHrefs(document.body)).not.toContain('/workspaces/synthetic-project/settings/agents/support?tab=basics');
  const more = [...(panel()?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find((b) => b.textContent?.trim() === 'more');
  expect(more).toBeDefined();
  await act(async () => more?.click());
  expect(linkedHrefs(document.body)).toContain('/workspaces/synthetic-project/settings/agents/support?tab=basics');
});

// A failed Agents list (KRTX-6337): the list's error state mounts the view options, a second reader of
// the same query. That reader fetched again, the list went back to loading and the reader left, without end.
test('kortix_v2_ux on: while the Agents list fails, the open workspace reads it once per poll, and shows it once it answers', async () => {
  otherFlagsOn = true;
  let failing = true;
  let reads = 0;
  const answer = async (url: RequestInfo | URL) => {
    if (!new URL(String(url)).pathname.endsWith('/bots')) return Response.json({ apps: [] });
    reads += 1;
    return failing
      ? Response.json({ error: 'server error' }, { status: 500 })
      : Response.json({ bots: [{ bot_id: 'ops', project_id: 'synthetic-project', name: 'Synthetic Ops', access: {} }] });
  };
  configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'token', fetch: answer });
  // query-core loaded before this file's window: without this it schedules no poll.
  environmentManager.setIsServer(() => false);
  jest.useFakeTimers();
  const shows = (text: string) => container?.innerHTML.includes(text);
  /** `ms` of page time, a tick at a time: every answer lands and renders before the next tick. */
  const pass = async (ms: number) => {
    for (let at = 0; at < ms; at += 250) {
      await act(async () => {
        jest.advanceTimersByTime(250);
        for (let hop = 0; hop < 50; hop++) await Promise.resolve();
      });
    }
  };
  try {
    // The workspace shell: the marks' own reader of the list around the sidebar.
    await mountSidebar(1280, undefined, {
      menu: switcher,
      wrap: (sidebar) => <AgentFacesProvider projectId="synthetic-project">{sidebar}</AgentFacesProvider>,
    });
    await pass(10_000);
    expect(reads).toBe(1);
    expect(shows('sidebar.loadFailed')).toBe(true);
    await pass(50_000);
    // 60 s: the first read, then one per 15 s poll.
    expect(reads).toBeGreaterThanOrEqual(4);
    expect(reads).toBeLessThanOrEqual(5);

    failing = false;
    await pass(16_000);
    expect(shows('Synthetic Ops')).toBe(true);
    expect(shows('sidebar.loadFailed')).toBe(false);
  } finally {
    jest.useRealTimers();
    environmentManager.setIsServer(() => true);
  }
});
