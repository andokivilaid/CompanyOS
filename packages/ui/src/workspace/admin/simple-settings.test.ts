import { describe, expect, test } from 'bun:test';

import {
  foldedSectionAnchor,
  isSettingsPageKey,
  isSimpleOnlySection,
  isWideSettingsPage,
  isWorkspaceSettingsPath,
  resolveSettingsTarget,
  SETTINGS_PAGES,
  settingsPageHref,
  settingsHrefForAdminPath,
  settingsPageHrefForHubHref,
  settingsPageOf,
  settingsPageTabs,
  parseSettingsSection,
  PERSONAL_SECTION_TAB,
  PERSONAL_SETTINGS_SECTIONS,
  settingsSectionForOverlayTab,
  settingsSectionHref,
  settingsSegmentOf,
  simpleSettingsHrefForAdminHref,
  simpleSettingsHrefForAdminSection,
} from './simple-settings';
import { WORKSPACE_SETTINGS_SECTIONS, workspaceSettingsPath } from '@kortix/shared/workspace-settings';
import { SETTINGS_PAGE_OF_SECTION } from '../../lib/routes';

const PID = 'project-test-1';

describe('parseSettingsSection', () => {
  test('a Personal slug wins over a Workspace settings alias', () => {
    // `security` is an old id of General in Workspace settings; on /settings it is the person's Security.
    expect(parseSettingsSection('security')).toBe('security');
    for (const slug of PERSONAL_SETTINGS_SECTIONS) expect(parseSettingsSection(slug)).toBe(slug);
  });

  test('old overlay tab ids land on their slug', () => {
    expect(parseSettingsSection('sessions')).toBe('notifications');
    expect(parseSettingsSection('preferences')).toBe('language');
    expect(parseSettingsSection('workspace')).toBe('general');
  });

  test('Workspace settings keys and their old ids resolve as in /admin', () => {
    expect(parseSettingsSection('general')).toBe('general');
    expect(parseSettingsSection('api-keys')).toBe('api-keys');
    expect(parseSettingsSection('models')).toBe('models');
    expect(parseSettingsSection('repository')).toBe('repo');
    expect(parseSettingsSection('billing')).toBe('plan');
    expect(parseSettingsSection('experimental')).toBe('feature-flags');
  });

  test('empty and unknown segments name nothing', () => {
    expect(parseSettingsSection(undefined)).toBeNull();
    expect(parseSettingsSection('')).toBeNull();
    expect(parseSettingsSection('computers')).toBeNull();
    expect(parseSettingsSection('no-such-section')).toBeNull();
  });

  test('every Personal slug renders an overlay tab', () => {
    expect(PERSONAL_SECTION_TAB.notifications).toBe('sessions');
    expect(PERSONAL_SECTION_TAB.language).toBe('preferences');
    expect(Object.keys(PERSONAL_SECTION_TAB).sort()).toEqual([...PERSONAL_SETTINGS_SECTIONS].sort());
  });
});

describe('settingsSectionForOverlayTab', () => {
  test('a Preferences entry point opens its Personal section', () => {
    expect(settingsSectionForOverlayTab('appearance')).toBe('appearance');
    expect(settingsSectionForOverlayTab('sessions')).toBe('notifications');
    expect(settingsSectionForOverlayTab('preferences')).toBe('language');
    expect(settingsSectionForOverlayTab('chrome')).toBe('chrome');
  });

  test('an old project tab opens its workspace section; anything else opens Profile', () => {
    expect(settingsSectionForOverlayTab('feature-flags')).toBe('feature-flags');
    expect(settingsSectionForOverlayTab('sandbox')).toBe('sandbox');
    expect(settingsSectionForOverlayTab(undefined)).toBe('profile');
  });
});

describe('hrefs', () => {
  test('settingsSectionHref opens the page that hosts the section, on its tab', () => {
    expect(settingsSectionHref(PID)).toBe(`/workspaces/${PID}/settings`);
    expect(settingsSectionHref(PID, 'models')).toBe(`/workspaces/${PID}/settings/models`);
    expect(settingsSectionHref(PID, 'profile', { a: '1' })).toBe(`/workspaces/${PID}/settings/account?a=1`);
    expect(settingsSectionHref(PID, 'groups')).toBe(`/workspaces/${PID}/settings/people?tab=groups`);
    // Picking a workspace on the Workspaces page keeps `?project=` on that page, and Back drops it there.
    expect(settingsSectionHref(PID, 'workspaces', { accountProject: 'p1' })).toBe(`/workspaces/${PID}/settings/workspaces?accountProject=p1`);
    expect(settingsSectionHref(PID, 'workspaces')).toBe(`/workspaces/${PID}/settings/workspaces`);
    expect(resolveSettingsTarget('workspaces')?.page).toBe('workspaces');
    // The person's two-factor and devices: Account › Security, not the Security page.
    expect(settingsSectionHref(PID, 'security')).toBe(`/workspaces/${PID}/settings/account?tab=security`);
  });

  test('an /admin section moves to /settings with its query', () => {
    expect(simpleSettingsHrefForAdminSection(PID, undefined)).toBe(`/workspaces/${PID}/settings`);
    expect(simpleSettingsHrefForAdminSection(PID, 'models')).toBe(`/workspaces/${PID}/settings/models`);
    expect(simpleSettingsHrefForAdminSection(PID, 'models', '?tab=providers')).toBe(
      `/workspaces/${PID}/settings/models?tab=providers`,
    );
    expect(simpleSettingsHrefForAdminSection(PID, 'members', 'request=r1', '#x')).toBe(
      `/workspaces/${PID}/settings/people?request=r1#x`,
    );
    expect(simpleSettingsHrefForAdminSection(PID, 'groups')).toBe(`/workspaces/${PID}/settings/people?tab=groups`);
    expect(simpleSettingsHrefForAdminSection(PID, 'drives')).toBe(`/workspaces/${PID}/settings/folders`);
  });

  test('an old /admin id keeps its anchor and never becomes a Personal section', () => {
    // General's sign-in half is Security › Rules, the Security page's first tab.
    expect(simpleSettingsHrefForAdminSection(PID, 'security')).toBe(`/workspaces/${PID}/settings/security#general-sign-in`);
    expect(simpleSettingsHrefForAdminSection(PID, 'legal')).toBe(`/workspaces/${PID}/settings/security#general-compliance`);
    expect(simpleSettingsHrefForAdminSection(PID, 'repository')).toBe(`/workspaces/${PID}/settings/code`);
  });

  test('an unknown /admin section opens the default; a retired one stays', () => {
    expect(simpleSettingsHrefForAdminSection(PID, 'nope')).toBe(`/workspaces/${PID}/settings`);
    expect(simpleSettingsHrefForAdminSection(PID, 'tools')).toBeNull();
    // A legacy `?section=` is read in Workspace settings vocabulary.
    expect(simpleSettingsHrefForAdminSection(PID, undefined, '?section=security')).toBe(
      `/workspaces/${PID}/settings/security#general-sign-in`,
    );
    expect(simpleSettingsHrefForAdminSection(PID, undefined, 'section=models&tab=providers')).toBe(
      `/workspaces/${PID}/settings/models?tab=providers`,
    );
    expect(simpleSettingsHrefForAdminSection(PID, undefined, 'section=tools')).toBeNull();
    // The path wins over the query.
    expect(simpleSettingsHrefForAdminSection(PID, 'members', 'section=security')).toBe(
      `/workspaces/${PID}/settings/people?section=security`,
    );
  });

  test('simpleSettingsHrefForAdminHref rewrites section roots only', () => {
    expect(simpleSettingsHrefForAdminHref(`/workspaces/${PID}/admin`)).toBe(`/workspaces/${PID}/settings`);
    expect(simpleSettingsHrefForAdminHref(`/workspaces/${PID}/admin/general`)).toBe(`/workspaces/${PID}/settings/general`);
    expect(simpleSettingsHrefForAdminHref(`/workspaces/${PID}/admin/models?tab=providers&provider=openai`)).toBe(
      `/workspaces/${PID}/settings/models?tab=providers&provider=openai`,
    );
    expect(simpleSettingsHrefForAdminHref(`/workspaces/${PID}/admin/agents/helper`)).toBeNull();
    expect(simpleSettingsHrefForAdminHref(`/workspaces/${PID}/files`)).toBeNull();
    expect(simpleSettingsHrefForAdminHref(`/accounts/a1?tab=billing`)).toBeNull();
  });
});

describe('settingsHrefForAdminPath: an old /admin address', () => {
  test('a section opens its settings page, a page below it keeps its path, query and anchor', () => {
    expect(settingsHrefForAdminPath(PID, ['members'], '?invite=1')).toBe(`/workspaces/${PID}/settings/people?invite=1`);
    expect(settingsHrefForAdminPath(PID, ['agents', 'inbox triage'], '?tab=triggers', '#x')).toBe(`/workspaces/${PID}/settings/agents/inbox%20triage?tab=triggers#x`);
    expect(settingsHrefForAdminPath(PID, ['eval-datasets', 'suite', 'smoke'])).toBe(`/workspaces/${PID}/settings/eval-datasets/suite/smoke`);
    expect(settingsHrefForAdminPath(PID, [])).toBe(`/workspaces/${PID}/settings`);
    expect(settingsHrefForAdminPath(PID, ['tools'])).toBe(`/workspaces/${PID}/settings/agents`);
  });

  test('the page names in lib/routes are the pages that open on those sections', () => {
    const renamed = SETTINGS_PAGES.filter((page) => page.group === 'workspace' || page.key === 'keys')
      .filter((page) => page.key !== page.tabs[0] && !isSimpleOnlySection(page.tabs[0]))
      .map((page) => [page.tabs[0], page.key]);
    expect(Object.fromEntries(renamed)).toEqual({ ...SETTINGS_PAGE_OF_SECTION });
  });
});

describe('the links the API, the CLI and the apps print (workspaceSettingsPath)', () => {
  test('every section opens the page this panel shows it on, without a second move', () => {
    expect(workspaceSettingsPath(PID)).toBe(settingsSectionHref(PID));
    for (const section of WORKSPACE_SETTINGS_SECTIONS) {
      expect(workspaceSettingsPath(PID, section)).toBe(settingsSectionHref(PID, section));
      expect(workspaceSettingsPath(PID, section, { q: '1' })).toBe(settingsSectionHref(PID, section, { q: '1' }));
    }
  });
});

describe('settingsPageHrefForHubHref', () => {
  const onPage = `/workspaces/${PID}/settings/security`;

  test('on the settings page, a hub move lands on the page that hosts the section, with its query', () => {
    expect(settingsPageHrefForHubHref(onPage, PID, `/workspaces/${PID}/admin/identity?provider=entra`)).toBe(
      `/workspaces/${PID}/settings/security?provider=entra&tab=identity`,
    );
  });

  test('off the settings page, for a folded section, or for another href, the href stays', () => {
    const admin = `/workspaces/${PID}/admin/identity?provider=entra`;
    expect(settingsPageHrefForHubHref(`/workspaces/${PID}/admin/identity`, PID, admin)).toBe(admin);
    expect(settingsPageHrefForHubHref(null, PID, admin)).toBe(admin);
    const folded = `/workspaces/${PID}/admin/danger-zone`;
    expect(settingsPageHrefForHubHref(onPage, PID, folded)).toBe(folded);
    const files = `/workspaces/${PID}/files`;
    expect(settingsPageHrefForHubHref(onPage, PID, files)).toBe(files);
  });
});

describe('paths', () => {
  test('Apps and extensions opens Connect in the current workspace without a tab override', () => {
    for (const id of ['studio', 'research']) {
      expect(settingsPageHref(id, 'connect')).toBe(`/workspaces/${id}/settings/connect`);
    }
    expect(resolveSettingsTarget('connect')).toEqual({ page: 'connect' });
  });

  test('/settings always opens the settings rail', () => {
    expect(isWorkspaceSettingsPath(`/workspaces/${PID}/settings/general`)).toBe(true);
    expect(isWorkspaceSettingsPath(`/workspaces/${PID}/settings`)).toBe(true);
    expect(isWorkspaceSettingsPath(`/workspaces/${PID}/admin/general`)).toBe(true);
    expect(isWorkspaceSettingsPath(`/workspaces/${PID}/sessions`)).toBe(false);
  });

  test('workspace tools have direct links and keep old Agents bookmarks', () => {
    const rows = SETTINGS_PAGES.filter((page) => page.group === 'agents').map((page) => page.key);
    expect(rows).toEqual(['agents', 'skills', 'connectors', 'triggers', 'events']);
    for (const key of ['skills', 'connectors', 'triggers', 'events'] as const) {
      expect(settingsSectionHref(PID, key)).toBe(`/workspaces/${PID}/settings/${key}`);
      expect(resolveSettingsTarget('agents', key)).toEqual({ page: key });
    }
  });

  test('settingsSegmentOf reads either base', () => {
    expect(settingsSegmentOf(`/workspaces/${PID}/settings/profile`)).toBe('profile');
    expect(settingsSegmentOf(`/workspaces/${PID}/admin/models?x=1`)).toBe('models');
    expect(settingsSegmentOf(`/workspaces/${PID}/settings`)).toBeUndefined();
  });
});

describe('legacy ?section= for a section kortix_v2_ux moves', () => {
  test('keeps its query so the page stays', () => {
    expect(simpleSettingsHrefForAdminSection('p', undefined, 'section=connectors')).toBe('/workspaces/p/settings/connectors?section=connectors');
  });
});

describe('the Drill Rail: pages and their tabs', () => {
  // Every old section slug, and the page and tab it lands on.
  const MAPPING: Record<string, [string, string]> = {
    profile: ['account', 'profile'],
    security: ['account', 'security'],
    appearance: ['appearance', 'appearance'],
    notifications: ['notifications', 'notifications'],
    chrome: ['connect', 'chrome'],
    computer: ['connect', 'computer'],
    mcp: ['connect', 'mcp'],
    'personal-keys': ['connect', 'personal-keys'],
    general: ['general', 'general'],
    branding: ['general', 'branding'],
    'feature-flags': ['feature-flags', 'feature-flags'],
    agents: ['agents', 'agents'],
    connectors: ['connectors', 'connectors'],
    skills: ['skills', 'skills'],
    triggers: ['triggers', 'triggers'],
    events: ['events', 'events'],
    models: ['models', 'models'],
    apps: ['models', 'apps'],
    'api-keys': ['keys', 'api-keys'],
    secrets: ['secrets', 'secrets'],
    oauth: ['keys', 'oauth'],
    sandbox: ['sandbox', 'sandbox'],
    drives: ['folders', 'drives'],
    repo: ['code', 'repo'],
    git: ['git', 'git'],
    'git-people': ['git', 'git-people'],
    'git-local': ['git', 'git-local'],
    versions: ['git', 'versions'],
    members: ['people', 'members'],
    groups: ['people', 'groups'],
    roles: ['people', 'roles'],
    workspaces: ['workspaces', 'workspaces'],
    'sign-in': ['security', 'sign-in'],
    identity: ['security', 'identity'],
    audit: ['audit', 'audit'],
    plan: ['billing', 'plan'],
    usage: ['billing', 'usage'],
    evals: ['evals', 'evals'],
    'eval-datasets': ['evals', 'eval-datasets'],
    'eval-tasks': ['evals', 'eval-tasks'],
    'eval-jobs': ['evals', 'eval-jobs'],
    capture: ['capture', 'capture'],
    help: ['help', 'help'],
  };

  test('every section has exactly one page, and the table covers them all', () => {
    const all: string[] = SETTINGS_PAGES.flatMap((page) => [...page.tabs]);
    expect(new Set(all).size).toBe(all.length);
    expect(all.sort()).toEqual(Object.keys(MAPPING).sort());
  });

  test('old section -> page and tab', () => {
    for (const [section, [page, tab]] of Object.entries(MAPPING)) {
      expect(settingsPageOf(section as never)).toBe(page as never);
      // A section slug that is not itself a page lands on its page, on its tab.
      if (!isSettingsPageKey(section)) expect(resolveSettingsTarget(section)).toEqual({ page, tab } as never);
    }
  });

  test('page and tab -> the address, and back', () => {
    for (const [section, [page, tab]] of Object.entries(MAPPING)) {
      const href = settingsPageHref(PID, page as never, tab as never);
      const url = new URL(href, 'https://x.test');
      const segment = url.pathname.split('/').pop();
      expect(segment).toBe(page);
      const first = settingsPageTabs(page as never)[0];
      expect(url.searchParams.get('tab')).toBe(tab === first ? null : tab);
      expect(resolveSettingsTarget(segment, url.searchParams.get('tab'))).toEqual(
        (tab === first ? { page } : { page, tab }) as never,
      );
      expect(section).toBe(tab);
    }
  });

  test('a page key wins over the old id it shadows', () => {
    // `/settings/security` is the Security page; the person's Security is Account › Security.
    expect(resolveSettingsTarget('security')).toEqual({ page: 'security' });
    expect(resolveSettingsTarget('audit')).toEqual({ page: 'audit' });
    expect(resolveSettingsTarget('feature-flags')).toEqual({ page: 'feature-flags' });
    expect(resolveSettingsTarget('billing')).toEqual({ page: 'billing' });
  });

  test('old Repository links open Code, and its Git and Versions tabs open Git', () => {
    expect(resolveSettingsTarget('repository')).toEqual({ page: 'code', tab: 'repo' });
    expect(resolveSettingsTarget('repository', 'repo')).toEqual({ page: 'code', tab: 'repo' });
    expect(resolveSettingsTarget('repository', 'git')).toEqual({ page: 'git' });
    expect(resolveSettingsTarget('repository', 'versions')).toEqual({ page: 'git', tab: 'versions' });
  });

  test('old ids of a section still land, by tab too', () => {
    expect(resolveSettingsTarget('sessions')).toEqual({ page: 'notifications', tab: 'notifications' });
    expect(resolveSettingsTarget('audit-log')).toEqual({ page: 'audit', tab: 'audit' });
    expect(resolveSettingsTarget('experimental')).toEqual({ page: 'feature-flags', tab: 'feature-flags' });
    expect(resolveSettingsTarget('oauth-apps')).toEqual({ page: 'keys', tab: 'oauth' });
    expect(resolveSettingsTarget('oauth')).toEqual({ page: 'keys', tab: 'oauth' });
    expect(resolveSettingsTarget('transactions')).toEqual({ page: 'billing', tab: 'usage' });
    expect(resolveSettingsTarget('people', 'groups')).toEqual({ page: 'people', tab: 'groups' });
    expect(resolveSettingsTarget('billing', 'transactions')).toEqual({ page: 'billing', tab: 'usage' });
  });

  test('OAuth apps are a tab of API keys; old addresses land on it', () => {
    expect(settingsPageTabs('keys')).toEqual(['api-keys', 'oauth']);
    expect(isSettingsPageKey('oauth')).toBe(false);
    expect(settingsSectionHref(PID, 'oauth')).toBe(`/workspaces/${PID}/settings/keys?tab=oauth`);
    expect(resolveSettingsTarget('keys', 'oauth')).toEqual({ page: 'keys', tab: 'oauth' });
    expect(simpleSettingsHrefForAdminSection(PID, 'oauth-apps')).toBe(`/workspaces/${PID}/settings/keys?tab=oauth`);
    expect(simpleSettingsHrefForAdminSection(PID, 'oauth')).toBe(`/workspaces/${PID}/settings/keys?tab=oauth`);
  });

  test('Secrets and Folders are pages of their own; old tab addresses land on them', () => {
    expect(settingsPageTabs('secrets')).toEqual(['secrets']);
    expect(settingsPageTabs('folders')).toEqual(['drives']);
    expect(settingsPageTabs('sandbox')).toEqual(['sandbox']);
    expect(resolveSettingsTarget('keys', 'secrets')).toEqual({ page: 'secrets' });
    expect(resolveSettingsTarget('sandbox', 'drives')).toEqual({ page: 'folders', tab: 'drives' });
    expect(resolveSettingsTarget('drives')).toEqual({ page: 'folders', tab: 'drives' });
    expect(settingsSectionHref(PID, 'secrets')).toBe(`/workspaces/${PID}/settings/secrets`);
    expect(settingsSectionHref(PID, 'drives')).toBe(`/workspaces/${PID}/settings/folders`);
    expect(simpleSettingsHrefForAdminSection(PID, 'secrets')).toBe(`/workspaces/${PID}/settings/secrets`);
    expect(simpleSettingsHrefForAdminSection(PID, 'drives')).toBe(`/workspaces/${PID}/settings/folders`);
  });

  test('Workspaces, People, Audit log and Billing use the wide column; every other page the form column', () => {
    const wide = SETTINGS_PAGES.map((page) => page.key).filter((key) => isWideSettingsPage(key));
    expect(wide.sort()).toEqual(['audit', 'billing', 'people', 'workspaces']);
    expect(isWideSettingsPage(undefined)).toBe(false);
  });

  test('General, Models, API keys, Secrets and Sandbox share one column: switching between them never moves the content', () => {
    for (const page of ['general', 'models', 'keys', 'secrets', 'sandbox']) {
      expect({ page, wide: isWideSettingsPage(page) }).toEqual({ page, wide: false });
    }
  });

  test("a ?tab= that is not the page's belongs to the pane and opens the first tab", () => {
    expect(resolveSettingsTarget('models', 'providers')).toEqual({ page: 'models' });
    expect(resolveSettingsTarget('people', 'secrets')).toEqual({ page: 'people' });
  });

  test("General's sign-in anchors land on Security › Rules", () => {
    expect(resolveSettingsTarget('general', null, '#general-sign-in')).toEqual({ page: 'security', tab: 'sign-in' });
    expect(resolveSettingsTarget('general', null, '#general-key-rules')).toEqual({ page: 'security', tab: 'sign-in' });
    expect(resolveSettingsTarget('general', null, '#general-triggers')).toEqual({ page: 'general' });
    expect(resolveSettingsTarget('branding', null, '#general-sign-in')).toEqual({ page: 'general', tab: 'branding' });
  });

  test('a tab that left its page opens the page it moved to', () => {
    expect(resolveSettingsTarget('security', 'audit')).toEqual({ page: 'audit' });
    expect(resolveSettingsTarget('general', 'feature-flags')).toEqual({ page: 'feature-flags' });
    expect(resolveSettingsTarget('general', 'danger-zone')).toEqual({
      page: 'general',
      tab: 'general',
      anchor: 'general-danger-zone',
    });
    expect(resolveSettingsTarget('preferences', 'notifications')).toEqual({ page: 'notifications' });
    expect(resolveSettingsTarget('preferences', 'appearance')).toEqual({ page: 'appearance' });
    // The tabs that stayed still open on their page.
    expect(resolveSettingsTarget('general', 'branding')).toEqual({ page: 'general', tab: 'branding' });
    expect(resolveSettingsTarget('security', 'identity')).toEqual({ page: 'security', tab: 'identity' });
  });

  test('Danger zone and Language are parts of General and Appearance, with an anchor', () => {
    const danger = { page: 'general', tab: 'general', anchor: 'general-danger-zone' };
    const language = { page: 'appearance', tab: 'appearance', anchor: 'preferences-language' };
    expect(resolveSettingsTarget('danger-zone')).toEqual(danger as never);
    expect(resolveSettingsTarget('danger')).toEqual(danger as never);
    expect(resolveSettingsTarget('language')).toEqual(language as never);
    // The old Preferences page and overlay tab open its Language rows.
    expect(resolveSettingsTarget('preferences')).toEqual(language as never);
    expect(settingsPageOf('danger-zone')).toBe('general');
    expect(settingsPageOf('language')).toBe('appearance');
    expect(foldedSectionAnchor('danger-zone')).toBe('general-danger-zone');
    expect(foldedSectionAnchor('general')).toBeNull();
    expect(settingsSectionHref(PID, 'danger-zone')).toBe(`/workspaces/${PID}/settings/general#general-danger-zone`);
    expect(settingsSectionHref(PID, 'language')).toBe(`/workspaces/${PID}/settings/appearance#preferences-language`);
  });

  test('old /admin addresses land on the new pages', () => {
    expect(simpleSettingsHrefForAdminSection(PID, 'audit')).toBe(`/workspaces/${PID}/settings/audit`);
    expect(simpleSettingsHrefForAdminSection(PID, 'audit-log')).toBe(`/workspaces/${PID}/settings/audit`);
    expect(simpleSettingsHrefForAdminSection(PID, 'feature-flags')).toBe(`/workspaces/${PID}/settings/feature-flags`);
    expect(simpleSettingsHrefForAdminSection(PID, 'danger-zone')).toBe(
      `/workspaces/${PID}/settings/general#general-danger-zone`,
    );
    expect(simpleSettingsHrefForAdminSection(PID, 'identity')).toBe(`/workspaces/${PID}/settings/security?tab=identity`);
    expect(simpleSettingsHrefForAdminHref(`/workspaces/${PID}/admin/audit`)).toBe(`/workspaces/${PID}/settings/audit`);
  });

  test('unknown segments name nothing', () => {
    expect(resolveSettingsTarget(undefined)).toBeNull();
    expect(resolveSettingsTarget('nope')).toBeNull();
  });
});
