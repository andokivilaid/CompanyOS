// The web pages' own ages follow the reader's language, as the shared
// components' do (`packages/ui/src/workspace/ages-locale.test.tsx`).
import { afterEach, describe, expect, mock, test } from 'bun:test';
import type { App, AppDeployment, AppMachine, Artifact, KortixProject, ProjectSession } from '@kortix/sdk';
import { Window } from 'happy-dom';
import { act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';

import deMessages from '../../translations/de.json';
import enMessages from '../../translations/en.json';

const win = new Window({ url: 'http://localhost/workspaces/p1' });
const globals = globalThis as Record<string, unknown>;
Object.assign(globals, {
  IS_REACT_ACT_ENVIRONMENT: true, window: win, document: win.document, navigator: win.navigator, location: win.location,
  getComputedStyle: win.getComputedStyle.bind(win),
});
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && (!(key in globals) || key.endsWith('Event'))) globals[key] = Reflect.get(win, key);
}

const navigation = await import('next/navigation');
const auth = await import('@/features/providers/auth-provider');
const accounts = await import('@kortix/ui/internal/hooks/account/use-accounts-list');
const accountState = await import('@kortix/ui/internal/billing/use-account-state');
const hubLocation = await import('@kortix/ui/internal/account-hub/account-hub-location');
// A tab's card, open without the one-second hover.
const hoverCard = await import('@kortix/ui/hover-card');
mock.module('@kortix/ui/hover-card', () => ({
  ...hoverCard,
  HoverCardContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
/** The route the palette opens on: a workspace, or none. */
let pathname = '/workspaces/p1';
mock.module('next/navigation', () => ({
  ...navigation,
  usePathname: () => pathname, useParams: () => ({ id: 'p1' }), useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: () => undefined, replace: () => undefined, prefetch: () => undefined }),
}));
mock.module('@kortix/ui/internal/hooks/account/use-accounts-list', () => ({
  ...accounts,
  useAccountsList: () => ({ data: [{ account_id: 'acc', name: 'Acme' }] }),
}));
mock.module('@kortix/ui/internal/billing/use-account-state', () => ({
  ...accountState,
  useAccountState: () => ({ data: { tier: { entitlements: { scim: true } } }, isLoading: false }),
}));
mock.module('@kortix/ui/internal/account-hub/account-hub-location', () => ({
  ...hubLocation,
  useHubSearchParams: () => new URLSearchParams('provider=okta'),
}));
mock.module('@/features/providers/auth-provider', () => ({ ...auth, useAuth: () => ({ user: { id: 'u1' } }) }));
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { qk } = await import('@kortix/sdk/react');
const { TooltipProvider } = await import('@kortix/ui/tooltip');
const { NextIntlClientProvider, useTranslations } = await import('next-intl');
const { createRoot } = await import('react-dom/client');
const { AuditTab } = await import('@/components/iam/audit-tab');
const { AuditWebhooksCard } = await import('@/components/iam/audit-webhooks-card');
const { ScimCard } = await import('@/components/iam/scim-card');
const { AccountHubSheetProvider } = await import('@kortix/ui/internal/account-hub/hub-sheet');
const { OAuthAppsCard } = await import('@/components/iam/oauth-apps-card');
const { default: AdminWorkspacesPage } = await import('@/app/[locale]/admin/workspaces/page');
const { AppMachinesPanel } = await import('./apps/app-fleet');
const { AppReleasesPanel } = await import('./apps/app-releases');
const { ScimSetupWizard } = await import('./sso-setup/setup-wizard');
const { CommandPalette } = await import('./workspace/command-palette');
const { TabLabel } = await import('./desktop-tabs/desktop-tab-label');
const { tabRoute } = await import('./desktop-tabs/tab-route');

/** Half a minute past the hour, so a slow run cannot reach the next unit. */
const HOURS_AGO = (hours: number) => new Date(Date.now() - hours * 3_600_000 - 30_000).toISOString();

const ARTIFACT: Artifact = {
  artifact_id: 'a1', project_id: 'p1', title: 'Plan', description: null, type: 'html', path: '/plan.html', entry: 'plan.html',
  visibility: 'project', shared_with_user_ids: [], pinned: false, created_by: { user_id: 'u1', name: 'Ada', email: null, avatar_url: null },
  created_by_session_id: null, can_manage: false, view_url: '', web_url: '', public_url: null, public_content_url: null,
  created_at: HOURS_AGO(3), updated_at: HOURS_AGO(3),
};

const APP: App = {
  app_id: 'app1', account_id: 'acc', project_id: 'p1', slug: 'seed', name: 'Seed', url: 'https://seed.example.test',
  access_mode: 'project', access_revision: 1, desired_state: 'running', active_deployment_id: 'd5',
  machine: { cpu: 1, memory_gb: 2, disk_gb: 10 }, idle_timeout_seconds: 300, last_request_at: null, viewer_can_access: true,
  created_at: HOURS_AGO(9), updated_at: HOURS_AGO(9),
};
const release = (version: number, hours: number, status: AppDeployment['status'] = 'ready'): AppDeployment => ({
  deployment_id: `d${version}`, app_id: 'app1', artifact_id: null, version, status, source_kind: 'static', hosting_type: 'sandbox',
  hosting_provider: null, runtime_spec: {}, build_spec: {}, error_code: null, error: null, attempt_count: 1, started_at: null,
  ready_at: status === 'ready' ? HOURS_AGO(hours) : null, failed_at: null, created_by: 'u1', source_session_id: null, actor_type: 'human',
  config: null, strategy: null, release_command_status: null, created_at: HOURS_AGO(hours), updated_at: HOURS_AGO(hours),
});
/** Live v5, two failed releases in one run, then the ready v2 and v1. */
const RELEASES = [release(5, 1), release(4, 2, 'failed'), release(3, 3, 'failed'), release(2, 4), release(1, 5)];
const MACHINE: AppMachine = {
  machine_id: 'm1', instance_id: 'i1', process_group: 'app', state: 'stopped', release: { deployment_id: 'd5', version: 5 },
  vm: { cpu: 1, memory_gb: 2, disk_gb: 10 }, volume: null, created_at: HOURS_AGO(9), started_at: null, stopped_at: HOURS_AGO(3),
};
const WORKSPACE: KortixProject = {
  project_id: 'p2', account_id: 'acc', name: 'Acme Ops', repo_url: '', default_branch: 'main', manifest_path: 'kortix.yaml', status: 'active',
  metadata: {}, last_opened_at: HOURS_AGO(3), created_at: HOURS_AGO(9), updated_at: HOURS_AGO(9),
};
const SESSION: ProjectSession = {
  session_id: 's1', project_id: 'p1', account_id: 'acc', branch_name: 's1', base_ref: 'dev', sandbox_provider: null, sandbox_id: null,
  sandbox_url: null, name: 'Weekly report', custom_name: null, agent_name: null, status: 'stopped', error: null, metadata: {},
  runtime_sessions: [], created_at: HOURS_AGO(5), updated_at: HOURS_AGO(5),
};

const releases = (openId: string | null) => (
  <AppReleasesPanel projectId="p1" app={APP} deployments={RELEASES} serving canRollback={false} rollbackPending={false}
    onRollback={() => undefined} initialExpandedId={openId} />
);

function ArtifactTab() {
  const t = useTranslations('desktopTabs');
  return <TabLabel route={tabRoute('/workspaces/p1/artifacts/a1', 'p1')} projectId="p1" pinned={false} preview={false} t={t} />;
}

let root: Root | undefined;
afterEach(async () => {
  pathname = '/workspaces/p1';
  await act(async () => root?.unmount());
  document.body.replaceChildren();
});

async function textOf(node: ReactNode, locale: 'en' | 'de') {
  const client = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } });
  client.setQueryData(qk.project.artifact('p1', 'a1', 'current'), ARTIFACT);
  client.setQueryData(['scim-tokens', 'acc'], [{
    token_id: 't1', name: 'Okta', public_prefix: 'scim_x', status: 'active', created_at: HOURS_AGO(5),
    last_used_at: HOURS_AGO(3), expires_at: null, revoked_at: null,
  }]);
  client.setQueryData(['audit-webhooks', 'acc'], [{
    webhook_id: 'w1', name: 'SIEM', url: 'https://siem.example.test', enabled: true, action_prefix: null,
    last_delivered_at: HOURS_AGO(3), last_error_at: HOURS_AGO(5), last_error: 'timeout', created_at: HOURS_AGO(9), updated_at: HOURS_AGO(9),
  }]);
  client.setQueryData(['oauth-clients', 'acc'], { scopes_supported: [], oauth_clients: [{
    client_id: 'c1', name: 'Portal', description: null, client_type: 'public', redirect_uris: ['https://portal.example.test/cb'],
    scopes: [], active: true, created_at: HOURS_AGO(3), updated_at: HOURS_AGO(3),
  }] });
  client.setQueryDefaults(['admin', 'projects'], { initialData: { total: 1, page: 1, limit: 50, projects: [{
    projectId: 'p1', name: 'Acme', status: 'active', accountId: 'acc', accountName: 'Acme', ownerEmail: null, createdAt: null,
    sessionCount: 1, activeSessionCount: 0, lastSessionAt: HOURS_AGO(3),
  }] } });
  client.setQueryData(qk.project.appMachines('p1', 'app1'), [MACHINE]);
  client.setQueryData(qk.project.appDeployment('p1', 'app1', 'd2'), {
    deployment: RELEASES[3], events: [{ event_id: 'e1', type: 'ready', level: 'info', message: 'Ready', created_at: HOURS_AGO(4) }],
  });
  client.setQueryData(qk.projects.list('acc'), [WORKSPACE]);
  client.setQueryData(qk.project.sessions('p1'), [SESSION]);
  // The audit key ends in the whole filter: a default reaches it by prefix.
  client.setQueryDefaults(['audit', 'acc'], { initialData: {
    pages: [{ events: [{ event_id: 'e1', action: 'project.created', occurred_at: HOURS_AGO(3) }], next_cursor: null }],
    pageParams: [undefined],
  } });
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root?.render(
    <NextIntlClientProvider locale={locale} timeZone="UTC" messages={locale === 'de' ? deMessages : enMessages}>
      <QueryClientProvider client={client}><TooltipProvider>{node}</TooltipProvider></QueryClientProvider>
    </NextIntlClientProvider>,
  ));
  const tokens = [...document.querySelectorAll<HTMLElement>('[aria-expanded="false"]')].find((el) => el.textContent?.startsWith('Bearer'));
  await act(async () => tokens?.click());
  // The SCIM guide's last step shows the live sync.
  const steps = document.querySelectorAll<HTMLElement>('nav button');
  await act(async () => steps[steps.length - 1]?.click());
  return document.body.textContent;
}

describe('ages follow the reader language', () => {
  const surfaces: Array<[name: string, node: () => ReactNode, english: string, german: string]> = [
    ['artifact tab card', () => <ArtifactTab />, 'Updated 3 hours ago', 'Aktualisiert vor 3 Stunden'],
    ['audit log', () => <AuditTab accountId="acc" title="Audit" />, '3h ago', 'vor 3 Std.'],
    ['audit webhook delivery', () => <AuditWebhooksCard accountId="acc" canManage />, 'Last delivered 3h ago', 'Zuletzt ausgeliefert vor 3 Std.'],
    ['audit webhook error', () => <AuditWebhooksCard accountId="acc" canManage />, '5h ago: timeout', 'vor 5 Std.: timeout'],
    ['SCIM last sync', () => <ScimCard accountId="acc" canManage />, 'Last sync activity3h ago', 'Letzte Synchronisierungsaktivitätvor 3 Std.'],
    ['SCIM token use', () => <ScimCard accountId="acc" canManage />, 'Last used 3h ago', 'Zuletzt verwendet vor 3 Std.'],
    ['SCIM token creation', () => <ScimCard accountId="acc" canManage />, 'Created 5h ago', 'Erstellt vor 5 Std.'],
    ['OAuth app', () => <AccountHubSheetProvider><OAuthAppsCard accountId="acc" canManage /></AccountHubSheetProvider>, '3h ago', 'vor 3 Std.'],
    ['SCIM setup sync', () => <ScimSetupWizard accountId="acc" />, '3h ago', 'vor 3 Std.'],
    ['admin workspace', () => <AdminWorkspacesPage />, '3h ago', 'vor 3 Std.'],
    ['stopped App machine', () => <AppMachinesPanel projectId="p1" app={APP} canDeploy={false} />, '3h ago', 'vor 3 Std.'],
    ['live App release', () => releases(null), 'Deployed 1h ago', 'Bereitgestellt vor 1 Std.'],
    ['failed App releases', () => releases(null), '2h ago', 'vor 2 Std.'],
    ['past App release', () => releases(null), '4h ago', 'vor 4 Std.'],
    ['open App release', () => releases('d2'), '4h ago', 'vor 4 Std.'],
    ['replaced App release', () => releases('d2'), 'Replaced by v5 · 1h ago', 'Ersetzt durch v5 · vor 1 Std.'],
    ['palette: recent workspace', () => { pathname = '/'; return <CommandPalette initialOpen />; }, '3h ago', 'vor 3 Std.'],
    ['palette: found workspace', () => <CommandPalette initialOpen initialQuery="acme" />, '3h ago', 'vor 3 Std.'],
    ['palette: found session', () => <CommandPalette initialOpen initialQuery="weekly" />, '5h ago', 'vor 5 Std.'],
  ];
  test.each(surfaces)('German: %s', async (_name, node, _english, german) => {
    expect(await textOf(node(), 'de')).toContain(german);
  });
  test.each(surfaces)('English: %s', async (_name, node, english) => {
    expect(await textOf(node(), 'en')).toContain(english);
  });
  test.each([['de', 'Sitzung öffnen', 'vor 5 Std.'], ['en', 'Open Session', '5h ago']] as const)('%s: palette sessions page', async (locale, row, age) => {
    await textOf(<CommandPalette initialOpen initialQuery={row} />, locale);
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent === row);
    await act(async () => option?.click());
    expect(document.body.textContent).toContain(age);
  });
});
