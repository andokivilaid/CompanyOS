'use client';

/**
 * /workspaces/[id]/settings/<section> — Workspace settings, the one settings
 * surface per workspace (Workspaces ux.md section 4).
 *
 * One page, one rail in four groups (`WORKSPACE_SETTINGS_GROUPS`):
 *
 *  - **Workspace**: General, Branding, API keys, Capture. General is a
 *    project pane that also carries the account's sign-in rules, key rules,
 *    compliance and legal documents (Security folded into it on 2026-12-04).
 *  - **Library**: the GLOBAL variant of every library page (Connectors,
 *    Secrets, Skills, Drives, Apps, Triggers, Models, Repo). A page below a
 *    section (a connector, `/admin/connectors/<app>`) renders in that
 *    section's pane through `content`.
 *  - **People** and **Billing**: the account hub's panes, which the host
 *    passes as `hostSections.account` (they live in `apps/web`). A workspace
 *    is one account and its project, so these are the workspace's people and
 *    billing.
 *
 * Who sees what does not change. A project row follows the rule its own
 * surface applied: the page gate `project.settings.write`, then
 * `capabilityAccess` (a library) or `isCustomizeSectionVisible` (a setting).
 * An account row follows the account hub's rule (`useAccountHubAccess`), for
 * a caller who is a member of the workspace's account. Nothing renders until
 * those probes, the `drives` flag and the project row answer, so a row never
 * appears and then leaves. A caller with no row at all sees "no access".
 *
 * The section is the path segment (`projectAdminHref`); `/admin` alone opens
 * General, else the first row the caller may open. Only the active section
 * mounts, each a lazy chunk. A section this caller cannot open, or a legacy
 * `?section=`, is rewritten to the section that opened.
 */

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, type ComponentType, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import type { AccountSection } from '../../internal/account-hub/sections';
import { invalidatePermissionProbes, qk } from '@kortix/sdk/react';

import { useTranslations as useI18nTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { EmptyState } from '../../primitives/empty-state';
import { ErrorState } from '../../primitives/error-state';
import { FadedScrollArea } from '../../primitives/faded-scroll-area';
import {
  SETTINGS_PAGE_COLUMN_CLASS,
  SETTINGS_PAGE_ONE_COLUMN,
  SETTINGS_PAGE_WIDE_COLUMN,
  SettingsPageColumnProvider,
  SettingsPageHeader,
  SettingsPageTabsProvider,
  SettingsPageTitleProvider,
  useSettingsPageTabsValue,
} from '../../primitives/settings-section-header';
import { Skeleton } from '../../primitives/skeleton';
import { Tabs, TabsList, TabsTrigger } from '../../primitives/tabs';
import { UiLink as Link, useUiRouter, useUiSearchParams } from '../../providers/ui-provider';
import { useGitSectionDescription } from '../../customize/sections/view/git-section-copy';
import { CapabilitiesSkeleton, SettingsRowsSkeleton } from '../../customize/shared/capability-skeleton';
import { ProjectFilesSkeleton } from '../layout/project-files-skeleton';

import { EmbeddedAccountHubProvider } from '../../internal/account-hub/account-hub-location';
import { AccountHubSheetProvider } from '../../internal/account-hub/hub-sheet';

import { useIsMobile } from '../../internal/hooks';
import { RAIL_HORIZONTAL_ROW_CLASS } from '../../internal/components/nav-rail';
import { SettingsNavProvider } from '../../internal/layout/settings-nav-context';
import { withStaleChunkRecovery } from '../../internal/lib/chunk-reload';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { capabilityTabHref } from '../../internal/lib/capability-tab-routes';
import { cn } from '../../internal/lib/utils';
import { useSettingsPanelStore } from '../../internal/stores/settings-panel-store';
import { useWorkspaceSettingsRailStore } from '../../internal/stores/workspace-settings-rail-store';
import { workspaceSettingsAnchor } from '@kortix/shared/workspace-settings';

import { useSettingsAnchorLanding, useSettingsSearchLanding } from './settings-search-landing';
import {
  railFromGroups,
  railFromPages,
  useWorkspaceSettingsRailGroups,
  type RailGroupId,
  type RailPage,
  type RailRow,
} from './workspace-settings-rail';
import {
  isPersonalSettingsSection,
  isSettingsPageKey,
  isSimpleOnlySection,
  isWideSettingsPage,
  GIT_LOCAL_SECTION,
  GIT_PEOPLE_SECTION,
  OAUTH_SECTION,
  parseSettingsSection,
  resolveSettingsTarget,
  settingsPageHref,
  settingsSectionHref,
  SIGN_IN_SECTION,
  WORKSPACES_SECTION,
  type SettingsSectionKey,
} from './simple-settings';
import type { GitViewPart } from '../../customize/sections/view/git-view';
import type { SettingsTab } from '../../customize/settings/settings-tabs';

import { buildProjectAdminNav } from './project-admin-nav';
import {
  ADMIN_RESOURCE_LOADERS,
  ADMIN_SETTINGS_LOADERS,
  prefetchAdminSection,
} from './admin-section-preload';
import {
  ACCOUNT_TAB_FOR_SECTION,
  DEFAULT_PROJECT_ADMIN_SECTION,
  isProjectAdminResource,
  isWorkspaceAccountSection,
  parseProjectAdminSection,
  RETIRED_SECTIONS,
  WORKSPACE_SETTINGS_GROUPS,
  type ProjectAdminResourceKey,
  type ProjectAdminSectionKey,
  type ProjectAdminSettingsKey,
} from '../../customize/project-settings/project-admin-sections';

export { buildProjectAdminNav } from './project-admin-nav';
export {
  DEFAULT_PROJECT_ADMIN_SECTION,
  parseProjectAdminSection,
  projectAdminHref,
  type ProjectAdminSectionKey,
} from '../../customize/project-settings/project-admin-sections';

/** `slot`: General renders it after the name and icon, before its Danger zone. */
type SectionPage = ComponentType<{ projectId: string; slot?: ReactNode; gitPart?: GitViewPart }>;

/**
 * An account pane of the host (`apps/web` renders the account hub's panes).
 * `companion`: drawn under a project pane in the same section (General, Git
 * repo), so it carries no title of its own. `title`: the section label, for a
 * pane that stands alone in a section a project pane would lead.
 */
export type WorkspaceAccountPane = ComponentType<{
  projectId: string;
  accountId: string;
  tab: AccountSection;
  companion: boolean;
  title?: string;
  /**
   * One part of the tab, on a settings page of its own:
   * API keys' OAuth apps, Members' workspace picker.
   */
  part?: AccountPanePart;
  /** The settings page: the tab leaves out the parts that have a page of their own. */
  split?: boolean;
}>;

/** The parts of an account pane that are a settings page of their own. */
export type AccountPanePart = 'oauth' | 'workspaces';

/** The settings-page-only sections an account pane draws: its tab, and the part. */
const ACCOUNT_PART_SECTIONS: Readonly<Record<string, { tab: AccountSection; part: AccountPanePart }>> = {
  [OAUTH_SECTION]: { tab: 'tokens', part: 'oauth' },
  [WORKSPACES_SECTION]: { tab: 'members', part: 'workspaces' },
};

/** The parts of Git that are a tab of their own on the settings page. */
const GIT_PART: Readonly<Record<string, GitViewPart>> = {
  git: 'repository',
  [GIT_PEOPLE_SECTION]: 'people',
  [GIT_LOCAL_SECTION]: 'local',
};

/** A Workspace settings section, not a Personal or a settings-page-only one. */
function isAdminSection(key: SettingsSectionKey | undefined): key is ProjectAdminSectionKey {
  return !!key && !isSimpleOnlySection(key) && !isPersonalSettingsSection(key);
}

/**
 * A Preferences pane of the host (`apps/web` renders the overlay's panes),
 * for the Personal rows of the settings page.
 */
export type WorkspacePersonalPane = ComponentType<{
  projectId: string;
  accountId: string | undefined;
  tab: SettingsTab;
}>;

/** Pages that live in the host app (`apps/web`), passed in by its route. */
export type ProjectAdminHostSections = Partial<Record<'apps', SectionPage>> & {
  /** The account hub's panes. Without it, no account row is listed. */
  account?: WorkspaceAccountPane;
  /** The Preferences panes. Without it, the settings page lists no Personal row. */
  personal?: WorkspacePersonalPane;
  /**
   * Drawn in General after the name and icon, before the Danger zone (Pause
   * all triggers). `signIn` false: the sign-in rules are drawn by `signIn`
   * on Security instead.
   */
  generalExtras?: ComponentType<{ projectId: string; accountId: string; signIn?: boolean }>;
  /** General's sign-in half as its own pane: Security › Rules. */
  signIn?: ComponentType<{ projectId: string; accountId: string }>;
};

function lazyPage<M>(load: () => Promise<M>, pick: (mod: M) => SectionPage) {
  return lazy(withStaleChunkRecovery(() => load().then((mod) => ({ default: pick(mod) }))));
}

/* The package's own pages, one lazy chunk each, mounted exactly as their
   Customize routes mount them. */
const RESOURCE_PAGES: Partial<Record<ProjectAdminResourceKey, SectionPage>> = {
  agents: lazyPage(ADMIN_RESOURCE_LOADERS.agents, (m) => m.AgentsPage),
  connectors: lazyPage(ADMIN_RESOURCE_LOADERS.connectors, (m) => m.ConnectorsPage),
  skills: lazyPage(ADMIN_RESOURCE_LOADERS.skills, (m) => m.SkillsPage),
  drives: lazyPage(ADMIN_RESOURCE_LOADERS.drives, (m) => m.AgentDrivesSection),
  triggers: lazyPage(ADMIN_RESOURCE_LOADERS.triggers, (m) => m.TriggersPage),
  events: lazyPage(ADMIN_RESOURCE_LOADERS.events, (m) => m.EventsPage),
  evals: lazyPage(ADMIN_RESOURCE_LOADERS.evals, (m) => m.EvalsPage),
  'eval-datasets': lazyPage(ADMIN_RESOURCE_LOADERS['eval-datasets'], (m) => m.EvalDatasetsPage),
  'eval-tasks': lazyPage(ADMIN_RESOURCE_LOADERS['eval-tasks'], (m) => m.EvalTasksPage),
  'eval-jobs': lazyPage(ADMIN_RESOURCE_LOADERS['eval-jobs'], (m) => m.EvalJobsPage),
  models: lazyPage(ADMIN_RESOURCE_LOADERS.models, (m) => m.ModelsPage),
  secrets: lazyPage(ADMIN_RESOURCE_LOADERS.secrets, (m) => m.SecretsPage),
  repo: lazyPage(ADMIN_RESOURCE_LOADERS.repo, (m) => m.ProjectFilesView),
};

/* A host page owns a full-viewport root (`AppsView` is `h-svh`). Inside this
   pane that box would overflow by the header's height and clip its last row,
   so the pane bounds its direct child to the pane's own height. */
const HOST_PANE_CLASS = '*:h-full';

/* The Settings page's panes, mounted with the same props and in the same
   order `ProjectSettingsSectionPane` mounts them. */
const SETTINGS_PAGES: Record<ProjectAdminSettingsKey, SectionPage> = {
  general: lazyPage(ADMIN_SETTINGS_LOADERS.general, (m) => {
    const { GeneralTab } = m;
    return function GeneralSection(props) {
      return <GeneralTab {...props} part="settings" />;
    };
  }),

  'danger-zone': lazyPage(ADMIN_SETTINGS_LOADERS['danger-zone'], (m) => {
    const { GeneralTab } = m;
    return function DangerZoneSection({ projectId }) {
      return <GeneralTab projectId={projectId} part="danger" />;
    };
  }),
  git: lazyPage(ADMIN_SETTINGS_LOADERS.git, (m) => {
    const { GitView } = m;
    return function GitSection({ projectId, gitPart }) {
      const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
      const description = useGitSectionDescription(projectId);
      return (
        <div className="mx-auto w-full max-w-2xl space-y-8">
          <SettingsPageHeader
            title={tI18nComplete.raw('text95ddc9c4dfd3')}
            description={gitPart ? undefined : description}
          />
          <GitView projectId={projectId} part={gitPart} />
        </div>
      );
    };
  }),
  sandbox: lazyPage(
    ADMIN_SETTINGS_LOADERS.sandbox,
    ([sandbox, snapshots]) => {
      const { SandboxTab } = sandbox;
      const { SnapshotsTab } = snapshots;
      return function SandboxSection({ projectId }) {
        return (
          <div className="space-y-8">
            <SandboxTab projectId={projectId} />
            <SnapshotsTab projectId={projectId} />
          </div>
        );
      };
    },
  ),
  'feature-flags': lazyPage(
    ADMIN_SETTINGS_LOADERS['feature-flags'],
    (m) => m.ExperimentalTab,
  ),
  versions: lazyPage(ADMIN_SETTINGS_LOADERS.versions, (m) => {
    const { ConfigVersionsView } = m;
    return function VersionsSection({ projectId }) {
      const t = useI18nTranslations('configVersions');
      return (
        <div className="mx-auto w-full max-w-2xl space-y-8">
          <SettingsPageHeader title={t('title')} description={t('description')} />
          <ConfigVersionsView projectId={projectId} />
        </div>
      );
    };
  }),
};

/** General › Workspace on the settings page: its Danger zone closes the pane. */
const GENERAL_WITH_DANGER: SectionPage = lazyPage(ADMIN_SETTINGS_LOADERS.general, (m) => {
  const { GeneralTab } = m;
  return function GeneralWithDangerSection(props) {
    return <GeneralTab {...props} part="all" />;
  };
});

const NO_HOST_SECTIONS: ProjectAdminHostSections = {};

export function ProjectAdminDashboard({
  projectId,
  section,
  content,
  hostSections = NO_HOST_SECTIONS,
  simple = false,
}: {
  projectId: string;
  /** The `/admin/<section>` segment. Absent: General, else the first section the caller may open. */
  section?: string;
  /**
   * The page is `/workspaces/<id>/settings/<section>`:
   * the segment may name a Personal section, and every link it writes goes
   * to `/settings`.
   */
  simple?: boolean;
  /** A page below the section (`/admin/connectors/<app>`), shown in its pane. */
  content?: ReactNode;
  hostSections?: ProjectAdminHostSections;
}) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  const tSettings = useI18nTranslations('workspaces.settings');
  const isMobile = useIsMobile();
  const searchParams = useUiSearchParams();
  const router = useUiRouter();
  const queryClient = useQueryClient();

  // The rail's rows, by the rule the sidebar's Customize list shares (`workspace-settings-rail.tsx`).
  const {
    groups,
    pages,
    unlistedRows,
    settled,
    accessCheckFailed,
    accountId,
    isAccountMember,
  } = useWorkspaceSettingsRailGroups(projectId, {
    account: !!hostSections.account,
    apps: !!hostSections.apps,
    personal: !!hostSections.personal,
    signIn: !!hostSections.signIn,
  });
  const accountPane = hostSections.account;
  // Personal settings stay available if the workspace access check fails.
  const shownGroups = useMemo(
    () => (accessCheckFailed ? groups.filter((group) => group.id === 'personal') : groups),
    [accessCheckFailed, groups],
  );
  // The Drill Rail: pages that host sections as tabs.
  // After a failed probe only the Personal pages remain.
  const pageGroups = useMemo(
    () => (pages ? (accessCheckFailed ? pages.filter((group) => group.id === 'personal') : pages) : null),
    [pages, accessCheckFailed],
  );
  const pageMode = simple && !!pageGroups;
  const pageList = useMemo(() => pageGroups?.flatMap((group) => group.pages) ?? [], [pageGroups]);
  const openPages = pageList.filter((page) => !page.href);

  // The rows are final: `settled`, or the probe failed and only Personal rows remain.
  const ready = settled || (accessCheckFailed && shownGroups.length > 0);

  // The sections of this page; a link-out row (Capture) is never active.
  // Under the Drill Rail they are the pages' tabs.
  const rows = pageMode
    ? openPages.flatMap((page) => page.tabs)
    : shownGroups.flatMap((group) => group.rows).filter((row) => !row.href);

  // A section named in the URL but not listed for this caller falls back to
  // General, else the first listed row, so a stale link lands on a real pane.
  // A legacy `?section=` still names one.
  const named = section ?? searchParams.get('section');
  // Under the Drill Rail the segment names a page (`people`) or an old
  // section (`groups`), and `?tab=` one of the page's tabs.
  const target = pageMode ? resolveSettingsTarget(named, searchParams.get('tab')) : null;
  const targetPage = target ? openPages.find((page) => page.key === target.page) : undefined;
  const pageTab = targetPage ? (targetPage.tabs.find((tab) => tab.key === target?.tab) ?? targetPage.tabs[0]) : undefined;
  const linkOut = pageMode
    ? pageList.find((page) => page.href && page.key === target?.page)
    : shownGroups.flatMap((group) => group.rows).find((row) => row.href && row.key === section);
  const requested = pageMode
    ? (pageTab?.key ?? target?.tab ?? null)
    : simple
      ? parseSettingsSection(named)
      : parseProjectAdminSection(named);
  // After a failed probe a workspace section has no fallback: its pane reports the failure.
  // A section `kortix_v2_ux` keeps out of the rail opens in its pane,
  // unlisted, whenever its address did not move to the Agent pages
  // (`v2AdminRedirectHref`): a page below it, a query, a legacy `?section=`.
  // A standalone page has no explicit tab. Keep its permitted pane for V2
  // callback URLs such as /settings/connectors?c=... even without a rail row.
  const unlistedKey = requested ?? target?.page;
  const unlistedRow = unlistedKey && !accessCheckFailed ? unlistedRows.find((r) => r.key === unlistedKey) : undefined;
  const active: SettingsSectionKey | undefined =
    (requested && rows.some((r) => r.key === requested) ? requested : undefined) ??
    unlistedRow?.key ??
    (accessCheckFailed
      ? undefined
      : rows.some((r) => r.key === DEFAULT_PROJECT_ADMIN_SECTION)
        ? DEFAULT_PROJECT_ADMIN_SECTION
        : rows[0]?.key);
  const activeRow = rows.find((row) => row.key === active) ?? unlistedRow;
  // The page that hosts the open section (the Drill Rail's active row).
  const activePage: RailPage | undefined = active
    ? pageList.find((page) => !page.href && page.tabs.some((tab) => tab.key === active))
    : undefined;

  // The rail is final once `settled`: move a legacy `?section=` or a fallen-
  // back segment onto `/admin/<section>`, so a copied link names the pane on
  // screen. A page below a section (`content`) keeps its own URL. The query
  // (a drill-down such as `?accountMember=`) survives the move.
  const legacyQuery = searchParams.get('section') !== null;
  const retired = named !== null && named !== undefined && RETIRED_SECTIONS.includes(named);
  useEffect(() => {
    // A retired section (Tools, Extensions) is switched per agent: open the Agents list.
    if (retired) {
      router.replace(capabilityTabHref(projectId, 'agent'));
      return;
    }
    // `/admin/capture` opens the Capture area the row links to.
    if (linkOut?.href) {
      router.replace(linkOut.href);
      return;
    }
    // An unlisted section keeps its address: its bare root would move to the Agent pages.
    if (!settled || !active || content || unlistedRow) return;
    if (pageMode && activePage) {
      // The Drill Rail: an old section's address moves to its page and tab
      // (`/settings/groups` → `/settings/people?tab=groups`). A page's own
      // address stays as typed: its `?tab=` may be the pane's (Models' `?tab=providers`).
      const query = new URLSearchParams(searchParams.toString());
      query.delete('section');
      const hash = window.location.hash;
      // An old id that names a part of General (`legal` → its Compliance) keeps it as the anchor;
      // General's sign-in half lives on Security › Rules.
      // A folded section (Danger zone, Language) is a part of its page: its anchor names that part.
      const anchor = target?.anchor ?? (named && !isSettingsPageKey(named) ? workspaceSettingsAnchor(named) : null);
      const landing = resolveSettingsTarget(activePage.key, active, anchor ? `#${anchor}` : hash);
      // Only an address on another page moves there: Security › Rules itself stays as typed.
      const signIn =
        activePage.key !== 'security' &&
        landing?.tab === SIGN_IN_SECTION &&
        openPages.some((page) => page.tabs.some((tab) => tab.key === SIGN_IN_SECTION));
      if (!legacyQuery && named === activePage.key && !signIn) return;
      if (named !== activePage.key || signIn) query.delete('tab');
      const href = signIn
        ? settingsPageHref(projectId, 'security', SIGN_IN_SECTION, Object.fromEntries(query.entries()))
        : settingsPageHref(projectId, activePage.key, active, Object.fromEntries(query.entries()));
      router.replace(`${href}${anchor ? `#${anchor}` : hash}`);
      return;
    }
    if (!legacyQuery && named === active) return;
    const query = new URLSearchParams(searchParams.toString());
    query.delete('section');
    // An old id that names a part of the section it lands on (`security` →
    // General's Sign-in) keeps that part as the link's anchor.
    const anchor = named === active || isPersonalSettingsSection(active) ? null : workspaceSettingsAnchor(named);
    const extra = Object.fromEntries(query.entries());
    const href = settingsSectionHref(projectId, active, extra);
    router.replace(`${href}${anchor ? `#${anchor}` : ''}`);
  }, [
    retired,
    linkOut,
    settled,
    active,
    named,
    legacyQuery,
    content,
    unlistedRow,
    projectId,
    router,
    searchParams,
    pageMode,
    activePage,
    openPages,
    target?.anchor,
  ]);

  // A narrow window shows the rail as one horizontal strip. Scroll the
  // selected row into it, so a section opened from a link, the palette or a
  // click on a partly hidden row is visible. Only the strip scrolls, never the page.
  const stripRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const strip = stripRef.current;
    if (!isMobile || !ready || !strip) return;
    const tab = strip.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    if (!tab) return;
    const stripBox = strip.getBoundingClientRect();
    const tabBox = tab.getBoundingClientRect();
    if (tabBox.left >= stripBox.left && tabBox.right <= stripBox.right) return;
    strip.scrollLeft += tabBox.left - stripBox.left - (stripBox.width - tabBox.width) / 2;
  }, [isMobile, ready, active]);

  // Publish the rail: the project sidebar drills into it (Back, then these
  // groups). On the desktop the rail lives only there, open or closed with
  // the sidebar: the page never draws a second one.
  const setRail = useWorkspaceSettingsRailStore((s) => s.setRail);
  useEffect(() => {
    // The gate probe failed: publish only the Personal rows
    // or none, so the sidebar shows Back beside the error instead of a
    // skeleton that never ends.
    if (accessCheckFailed && shownGroups.length === 0) {
      setRail({ projectId, groups: [], footer: null, active: undefined });
      return;
    }
    if (!ready) return;
    const groupLabel = (id: RailGroupId) => tSettings(`groups.${id}`);
    setRail(
      pageGroups
        ? railFromPages(projectId, pageGroups, groupLabel, activePage?.key)
        : railFromGroups(projectId, shownGroups, groupLabel, active),
    );
  }, [accessCheckFailed, ready, shownGroups, pageGroups, activePage, active, projectId, setRail, tSettings]);

  // A settings search result scrolls to the card it names once its pane renders.
  const mainRef = useRef<HTMLElement>(null);
  // The Drill Rail's search opens a page: its result names the page.
  useSettingsSearchLanding(projectId, ready ? (pageMode ? activePage?.key : active) : undefined, mainRef);
  // A `#<id>` link (an old Security link included) scrolls to that part of the pane.
  // A folded section's old address (`/settings/danger-zone`) names its part before the URL carries the anchor.
  useSettingsAnchorLanding(ready ? active : undefined, mainRef, target?.anchor ?? null);

  // The open page's tabs: its pane's page header draws
  // them under the title (`SettingsPageTabsProvider`). One tab draws none.
  const tabsNode = useMemo(
    () =>
      pageMode && !content && activePage && active && activePage.tabs.length > 1 ? (
        <SettingsPageTabStrip
          projectId={projectId}
          page={activePage}
          active={active}
          onWarm={(key) => prefetchAdminSection(queryClient, projectId, key)}
        />
      ) : null,
    [pageMode, content, activePage, active, projectId, queryClient],
  );
  const pageTabs = useSettingsPageTabsValue(tabsNode);

  const membersTab = useSettingsPanelStore((s) => s.membersTab);
  const navigateTo = useCallback((href: string) => router.push(href), [router]);
  const settingsNav = useMemo(
    () =>
      buildProjectAdminNav({
        projectId,
        section: isAdminSection(active) ? active : DEFAULT_PROJECT_ADMIN_SECTION,
        membersTab,
        accountId,
        navigateTo,
        simple: true,
      }),
    [projectId, active, membersTab, accountId, navigateTo],
  );

  const retryAccessCheck = () => {
    void invalidatePermissionProbes(queryClient, { accountId });
    void queryClient.invalidateQueries({ queryKey: qk.project.summary(projectId) });
  };
  // The gate probe failed: say so once, instead of guessing either way.
  if (accessCheckFailed && shownGroups.length === 0) {
    return <AdminAccessCheckFailed onRetry={retryAccessCheck} />;
  }

  // A page below a hidden section (an unlisted row) is still a permitted pane.
  if (settled && rows.length === 0 && !unlistedRow) {
    return <AdminAccessDenied projectId={projectId} />;
  }

  const personalTab = activeRow?.personalTab;
  const PersonalPage = personalTab ? hostSections.personal : undefined;
  const gitPart = pageMode && active ? GIT_PART[active] : undefined;
  // One component for the three Git tabs, so a tab change keeps the page mounted.
  const ProjectPage = gitPart
    ? SETTINGS_PAGES.git
    : !isAdminSection(active) || isWorkspaceAccountSection(active)
      ? null
      : isProjectAdminResource(active)
        ? (RESOURCE_PAGES[active] ?? hostSections[active as 'apps'] ?? null)
        : active === 'capture'
          ? null
          : active === 'general' && pageMode
            ? GENERAL_WITH_DANGER
            : SETTINGS_PAGES[active];
  // A settings-page-only part of an account pane (OAuth apps, Workspaces): its tab, and the part.
  const accountPart = active ? ACCOUNT_PART_SECTIONS[active] : undefined;
  const accountTab = isAdminSection(active) ? ACCOUNT_TAB_FOR_SECTION[active] : accountPart?.tab;
  // Security › Rules: General's sign-in half, drawn by the host.
  const SignInPage = active === SIGN_IN_SECTION && accountId ? hostSections.signIn : undefined;
  const AccountPage = activeRow?.account && accountTab && accountId ? accountPane : undefined;
  const title = tSettings('title');
  // The settings page's one column: wide on a data-heavy page, else the form width.
  const pageColumn =
    pageMode && !content
      ? activePage && isWideSettingsPage(activePage.key)
        ? SETTINGS_PAGE_WIDE_COLUMN
        : SETTINGS_PAGE_ONE_COLUMN
      : null;
  const columnClass = pageColumn ?? 'max-w-2xl';
  // The account half of a project section (General, Git repo).
  const GeneralExtras = hostSections.generalExtras;
  const companionPane =
    active === 'general' && GeneralExtras && accountId && isAccountMember ? (
      <GeneralExtras projectId={projectId} accountId={accountId} signIn={!(pageMode && hostSections.signIn)} />
    ) : AccountPage && accountTab && accountId ? (
      <EmbeddedAccountHubProvider value={{ accountId, tab: accountTab }}>
        <AccountPage projectId={projectId} accountId={accountId} tab={accountTab} companion split={pageMode} />
      </EmbeddedAccountHubProvider>
    ) : null;

  return (
    <SettingsNavProvider value={settingsNav}>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {isMobile ? (
          // The frame's title bar names the panel; this row is the rail only.
          <nav aria-label={title} className="border-border bg-background flex shrink-0 flex-col border-b">
            <FadedScrollArea ref={stripRef} orientation="horizontal" fadeColor="from-background" className="min-w-0 flex-1 py-2">
              {ready ? (
                <div className="flex w-fit items-center gap-2">
                  <Tabs value={pageMode ? activePage?.key : active} className="w-fit">
                    <TabsList orientation="horizontal" className="w-fit">
                      {pageMode
                        ? pageList.map((page) => (
                            <RailTrigger
                              key={page.key}
                              projectId={projectId}
                              row={{
                                key: page.tabs[0]!.key,
                                value: page.key,
                                href: page.href ?? settingsPageHref(projectId, page.key),
                                label: page.label,
                                icon: page.icon,
                                project: false,
                                account: false,
                              }}
                            />
                          ))
                        : shownGroups.flatMap((group) => group.rows).map((row) => (
                            <RailTrigger key={row.key} projectId={projectId} row={row} />
                          ))}
                    </TabsList>
                  </Tabs>
                </div>
              ) : (
                <Skeleton className="mx-3 h-7 w-64 rounded-lg" />
              )}
            </FadedScrollArea>
          </nav>
        ) : null}

        <main ref={mainRef} className="bg-background flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {ready && active && activeRow && (ProjectPage || AccountPage || PersonalPage || SignInPage) ? (
            // Every page header in the pane reads its title from the rail row,
            // so the page is named exactly like the row that opened it. A page
            // below a section (a connector) names itself. Under the Drill Rail
            // the row is the page (People), and its header draws the tabs.
            <SettingsPageTitleProvider value={content ? null : pageMode && activePage ? activePage.label : activeRow.label}>
              {/* The settings page: every pane in one column, the
                  title, its tabs and the content on one left edge at one width. */}
              <SettingsPageColumnProvider value={pageColumn}>
              {/* `data-settings-one-column`: cards, tables and fields start on the title's
                  edge (components.css turns the cards' keyline hang off in it). */}
              <div className="contents" data-settings-one-column={pageColumn ? '' : undefined}>
              <SettingsPageTabsProvider value={pageTabs}>
              {/* No page header claimed the tabs (the pane is loading, or shows an
                  error without one): draw them here, so the page's other tabs stay reachable. */}
              {pageTabs.owner === null && tabsNode ? (
                <div className={cn(SETTINGS_PAGE_COLUMN_CLASS, 'shrink-0 pb-0')}>
                  <div className={cn('w-full', columnClass)}>{tabsNode}</div>
                </div>
              ) : null}
              <Suspense
                key={active}
                fallback={
                  active === 'repo' ? (
                    <ProjectFilesSkeleton settings />
                  ) : pageMode && activePage ? (
                    <SettingsPageLoading title={activePage.label} columnClass={columnClass} />
                  ) : (
                    <CapabilitiesSkeleton />
                  )
                }
              >
                {SignInPage && accountId ? (
                  <div className="min-h-0 flex-1 overflow-y-auto">
                    <div className={SETTINGS_PAGE_COLUMN_CLASS}>
                      <div className={cn('flex w-full flex-col space-y-6', columnClass)}>
                        <SettingsPageHeader title={activeRow.label} />
                        <SignInPage projectId={projectId} accountId={accountId} />
                      </div>
                    </div>
                  </div>
                ) : PersonalPage && personalTab ? (
                  // A Preferences pane, in the column every settings form uses.
                  <div className="min-h-0 flex-1 overflow-y-auto">
                    <div className={SETTINGS_PAGE_COLUMN_CLASS}>
                      <div className={cn('flex w-full flex-col', columnClass)}>
                        <PersonalPage projectId={projectId} accountId={accountId} tab={personalTab} />
                      </div>
                    </div>
                  </div>
                ) : isAdminSection(active) && isProjectAdminResource(active) && ProjectPage ? (
                  <div
                    className={cn(
                      'flex min-h-0 flex-1 flex-col overflow-hidden',
                      active === 'apps' && HOST_PANE_CLASS,
                    )}
                  >
                    {content ?? <ProjectPage projectId={projectId} />}
                  </div>
                ) : (
                  // Bounded, not scrolling: the account panes' split sheet
                  // (Invite, New key) splits this column, and the page and the
                  // sheet each scroll inside their own half.
                  <div className="min-h-0 flex-1">
                    <AccountHubSheetProvider>
                      {activeRow.project && ProjectPage ? (
                        <div className={SETTINGS_PAGE_COLUMN_CLASS}>
                          <div className={cn('flex w-full flex-col space-y-6', columnClass)}>
                            {/* General places the account half before its
                                Danger zone; every other section appends it. */}
                            {active === 'general' ? (
                              <ProjectPage projectId={projectId} slot={companionPane} />
                            ) : (
                              <>
                                <ProjectPage projectId={projectId} gitPart={gitPart} />
                                {companionPane}
                              </>
                            )}
                          </div>
                        </div>
                      ) : AccountPage && accountTab && accountId ? (
                        <EmbeddedAccountHubProvider value={{ accountId, tab: accountTab }}>
                          <AccountPage
                            projectId={projectId}
                            accountId={accountId}
                            tab={accountTab}
                            companion={false}
                            part={accountPart?.part}
                            split={pageMode}
                            title={
                              accountPart || (isAdminSection(active) && isWorkspaceAccountSection(active))
                                ? undefined
                                : activeRow.label
                            }
                          />
                        </EmbeddedAccountHubProvider>
                      ) : null}
                    </AccountHubSheetProvider>
                  </div>
                )}
              </Suspense>
              </SettingsPageTabsProvider>
              </div>
              </SettingsPageColumnProvider>
            </SettingsPageTitleProvider>
          ) : accessCheckFailed ? (
            // A workspace section after a failed probe; the Personal rows still open.
            <AdminAccessCheckFailed onRetry={retryAccessCheck} />
          ) : (
            <CapabilitiesSkeleton />
          )}
        </main>
      </div>
    </SettingsNavProvider>
  );
}

/* ------------------------------------------------------------------ rail */

/** One row: a real link inside the trigger, since the section is URL state. */
function RailTrigger({
  projectId,
  row,
}: {
  projectId: string;
  /** `value`: the strip's value for this row when it is not its key (a Drill Rail page). */
  row: RailRow & { value?: string };
}) {
  const Glyph = row.icon;
  const queryClient = useQueryClient();
  const warm = () => prefetchAdminSection(queryClient, projectId, row.key);
  return (
    <TabsTrigger value={row.value ?? row.key} asChild className={RAIL_HORIZONTAL_ROW_CLASS}>
      <Link
        href={row.href ?? settingsSectionHref(projectId, row.key)}
        prefetch
        onPointerEnter={warm}
        onPointerDown={warm}
        onFocus={warm}
      >
        <Glyph className="size-4 shrink-0" />
        <span>{row.label}</span>
      </Link>
    </TabsTrigger>
  );
}

/**
 * The tabs of a Drill Rail page: one per section the
 * page hosts, each a link (`?tab=<section>`, the first left out). The style
 * of every settings page's tabs (Models): secondary, small.
 */
function SettingsPageTabStrip({
  projectId,
  page,
  active,
  onWarm,
}: {
  projectId: string;
  page: RailPage;
  active: SettingsSectionKey;
  onWarm: (key: SettingsSectionKey) => void;
}) {
  return (
    <Tabs value={active}>
      <TabsList type="secondary" size="sm" className="justify-start">
        {page.tabs.map((tab) => (
          <TabsTrigger key={tab.key} value={tab.key} asChild>
            <Link
              href={settingsPageHref(projectId, page.key, tab.key)}
              prefetch
              onPointerEnter={() => onWarm(tab.key)}
              onFocus={() => onWarm(tab.key)}
            >
              {tab.label}
            </Link>
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}

/* ----------------------------------------------------------------- states */

function AdminAccessDenied({ projectId }: { projectId: string }) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  // The voice rule for a refused action (voice-and-tone.md section 4): name
  // the grant in mono once, then say who can grant it.
  const [beforeGrant, afterGrant] = tI18nComplete.raw('textb24d48611918').split('{grant}');
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center px-4 py-8">
      <EmptyState
        size="sm"
        title={tI18nComplete.raw('text078931e34187')}
        description={
          <>
            {beforeGrant}
            <code className="font-mono">{PROJECT_ACTIONS.PROJECT_SETTINGS_WRITE}</code>
            {afterGrant}
          </>
        }
        action={
          <Button asChild variant="outline">
            <Link href={`/workspaces/${projectId}`}>{tI18nComplete.raw('text37737d817d12')}</Link>
          </Button>
        }
      />
    </div>
  );
}

function AdminAccessCheckFailed({ onRetry }: { onRetry: () => void }) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center px-4 py-8">
      <ErrorState
        size="sm"
        title={tI18nComplete.raw('text9eebeabf6094')}
        description={tI18nComplete.raw('texta0c2cc1374d9')}
        action={
          <Button variant="outline" onClick={onRetry}>
            {tI18nComplete.raw('textd8b8392e2c54')}
          </Button>
        }
      />
    </div>
  );
}

/**
 * The settings page while a tab's code loads: the page's
 * own title, its tab strip (the header claims it), a subtitle bar and one
 * keyline card of rows, on the page's column — the frame the tab will draw.
 */
function SettingsPageLoading({ title, columnClass }: { title: string; columnClass: string }) {
  return (
    <div className="min-h-0 flex-1 overflow-y-auto" aria-busy data-slot="settings-page-loading">
      <div className={SETTINGS_PAGE_COLUMN_CLASS}>
        <div className={cn('flex w-full flex-col space-y-6', columnClass)}>
          <SettingsPageHeader
            title={title}
            description={
              <span
                aria-hidden
                className="bg-primary/10 inline-block h-3.5 w-72 max-w-full animate-pulse rounded-md align-middle motion-reduce:animate-none"
              />
            }
          />
          <SettingsRowsSkeleton rows={3} />
        </div>
      </div>
    </div>
  );
}
