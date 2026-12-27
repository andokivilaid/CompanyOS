'use client';

import { ConnectIcon } from '../../icons/connect';
import { getProject } from '@kortix/sdk';
import { contract, qk, useCaptureWorkspace, useFeatureFlag } from '@kortix/sdk/react';
import {
  AppWindowIcon,
  CodeIcon,
  CoinsIcon,
  CpuIcon,
  CreditCardIcon,
  CubeIcon,
  FingerprintIcon,
  FoldersIcon,
  GearSixIcon,
  GitBranchIcon,
  KeyIcon,
  LockKeyIcon,
  MonitorPlayIcon,
  NetworkIcon,
  PaintBrushIcon,
  QuestionIcon,
  ScrollIcon,
  ShieldCheckIcon,
  ShieldIcon,
  SquaresFourIcon,
  UserIcon,
  TerminalWindowIcon,
  UsersIcon,
  UsersThreeIcon,
  type Icon,
} from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { memo, useEffect, useMemo } from 'react';

import {
  ACCOUNT_TAB_FOR_SECTION,
  isProjectAdminResource,
  isWorkspaceAccountSection,
  PROJECT_ADMIN_RESOURCES,
  sectionLabelKey,
  WORKSPACE_SETTINGS_GROUPS,
  type ProjectAdminSectionKey,
  type ProjectAdminSettingsKey,
  type WorkspaceAccountSectionKey,
  type WorkspaceSettingsGroupId,
} from '../../customize/project-settings/project-admin-sections';
import { projectSettingsSections } from '../../customize/project-settings/project-settings-sections';
import { railGroups } from '../../customize/settings/rail';
import type { SettingsTab } from '../../customize/settings/settings-tabs';
import { useTranslations as useI18nTranslations } from '../../i18n';
import type { AccountSection } from '../../internal/account-hub/sections';
import { useAccountHubAccess } from '../../internal/account-hub/use-account-hub-access';
import { captureHref } from '../../internal/capture/use-capture-area';
import { useChromeOffered } from '../../internal/chrome/use-chrome-offered';
import { useAccountsList } from '../../internal/hooks/account/use-accounts-list';
import { adminResourceRowOpen, capabilityAccess } from '../../internal/layout/project-settings-nav';
import { CUSTOMIZE_SECTION_GATE_ACTIONS, isCustomizeSectionVisible, PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCans, useProjectPageCans, type CanResult } from '../../internal/lib/use-project-can';
import { useWorkspaceSettingsRailStore, type WorkspaceSettingsRail } from '../../internal/stores/workspace-settings-rail-store';
import { useUiPathname } from '../../providers/ui-provider';
import {
  isWorkspaceSettingsPath,
  GIT_LOCAL_SECTION,
  GIT_PEOPLE_SECTION,
  OAUTH_SECTION,
  PERSONAL_SECTION_TAB,
  PERSONAL_SETTINGS_SECTIONS,
  SETTINGS_PAGES,
  settingsPageHref,
  settingsSectionHref,
  SIGN_IN_SECTION,
  type SettingsPageGroup,
  type SettingsPageKey,
  type SettingsSectionKey,
  WORKSPACES_SECTION,
} from './simple-settings';
import { foldV2AgentsGroup, isV2HiddenAdminSection, V2_HIDDEN_ADMIN_SECTIONS } from './v2-admin-sections';

// The host's admin layout reads these through this module's export.
export {
  isV2HiddenAdminSection,
  V2_HIDDEN_ADMIN_SECTIONS,
  v2AdminRedirectHref,
  v2AgentIsBot,
  v2AgentPageMoves,
} from './v2-admin-sections';

/**
 * The Workspace settings rail (which sections the caller may open, in their
 * groups), computed once for the settings page (`ProjectAdminDashboard`) and
 * for the project sidebar (`WorkspaceSettingsRailPublisher`). One rule set,
 * so the sidebar's Customize list and the page never disagree.
 */

/** Which host pages exist (`apps/web` provides both): a row for a missing page is not listed. */
export interface WorkspaceSettingsRailHost {
  /** The account hub's panes. */
  account: boolean;
  /** The Apps page. */
  apps: boolean;
  /**
   * When the host provides Preferences panes, the rail
   * leads with a Personal group that opens them on the settings page.
   */
  personal?: boolean;
  /**
   * General's sign-in half as its own pane: the Rules
   * tab of the Security page. Without it, the sign-in rules stay in General.
   */
  signIn?: boolean;
}

/** Rail glyphs for the account rows, the account hub's own (`sections.ts`). */
const ACCOUNT_SECTION_ICONS: Record<WorkspaceAccountSectionKey, Icon> = {
  branding: PaintBrushIcon,
  'api-keys': KeyIcon,
  members: UsersIcon,
  groups: NetworkIcon,
  roles: ShieldIcon,
  identity: FingerprintIcon,
  audit: ScrollIcon,
  help: QuestionIcon,
  plan: CreditCardIcon,
  usage: CoinsIcon,
};

/** The rail group drawn in the rail's footer instead of the scrolling list. */
export const RAIL_FOOTER_GROUP: WorkspaceSettingsGroupId = 'support';

export interface RailRow {
  key: SettingsSectionKey;
  /** Where the row goes when it is not a section of this page. */
  href?: string;
  label: string;
  icon: Icon;
  /** The project pane of this section is open to the caller. */
  project: boolean;
  /** The account pane of this section is open to the caller. */
  account: boolean;
  /** A Personal row: the Preferences tab its pane renders. */
  personalTab?: SettingsTab;
  /** The section's own name, for the rail search, when the tab shows another word (Drives → Folders). */
  searchLabel?: string;
}

/**
 * One row of the settings page's rail (the Drill
 * Rail): a page that hosts the sections it merges as tabs
 * (`SETTINGS_PAGES`). Only the tabs the caller may open are listed; a page
 * with none is not.
 */
export interface RailPage {
  key: SettingsPageKey;
  label: string;
  icon: Icon;
  /** A link out (Capture): the page is its only tab's link. */
  href?: string;
  tabs: RailRow[];
}

export interface RailPageGroup {
  id: SettingsPageGroup;
  pages: RailPage[];
}

/** The rail's groups: Workspace settings' own, and Personal. */
export type RailGroupId = WorkspaceSettingsGroupId | 'personal';

export interface RailGroupRows {
  id: RailGroupId;
  rows: RailRow[];
}

function answered(caps: Record<string, CanResult>, actions: readonly string[]): boolean {
  return actions.every((action) => caps[action] && !caps[action].isLoading);
}

/**
 * The rail's groups and rows for the caller, and whether every answer they
 * depend on is in (`settled`). Reads only queries the sidebar and the page
 * already share, so a second caller costs no request.
 */
export function useWorkspaceSettingsRailGroups(projectId: string, host: WorkspaceSettingsRailHost) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  const tSettings = useI18nTranslations('workspaces.settings');
  // The project row (`GET /projects/:id`, one database read) for the account
  // id. Not the detail: it reads the repository, and every Customize tab
  // waited on it for this one field (2026-11-04).
  const project = useQuery({
    queryKey: qk.project.summary(projectId),
    queryFn: () => getProject(projectId),
    enabled: !!projectId,
    ...contract('config'),
  });
  const accountId = project.data?.account_id;

  // One batch for the page gate, the resource rows and Members: the same
  // `PROJECT_PAGE_ACTIONS` batch the sidebar has usually cached already.
  const pageCans = useProjectPageCans(projectId);
  const settingsCans = useProjectCans(projectId, CUSTOMIZE_SECTION_GATE_ACTIONS, { accountId });
  const canAdmin = pageCans[PROJECT_ACTIONS.PROJECT_SETTINGS_WRITE];
  const projectRowsOpen = canAdmin?.allowed === true;
  const drives = useFeatureFlag(projectId, 'drives');
  const evals = useFeatureFlag(projectId, 'evals');
  // Versions lists the config volume's versions: no row while the workspace keeps its config in git.
  const configVolume = useFeatureFlag(projectId, 'config_volume');
  // Agent-centric (`kortix_v2_ux`): Agents, Skills, Triggers, Events and
  // Connectors live on each Agent's pages, not here.
  const v2 = useFeatureFlag(projectId, 'kortix_v2_ux');
  // One settings page: the Preferences panes join the
  // rail as a Personal group, first, so a person's own settings sit above
  // the workspace's.
  const personalOn = !!host.personal;
  // Kortix in Chrome exists only where the API serves it, as in the overlay.
  // Asked only on a settings page: the rail publisher runs on every project
  // page, and the Chrome row matters only where the rail is drawn.
  const onSettingsPath = isWorkspaceSettingsPath(useUiPathname());
  const chromeAsked = personalOn && onSettingsPath;
  const chromeOffered = useChromeOffered(chromeAsked);
  const tSettingsRail = useI18nTranslations('settings.rail');

  // The account rows: the account hub's own rule, for a member of the
  // workspace's account. A project shared into an account the caller does not
  // belong to has no account panes for them.
  const accountsQuery = useAccountsList();
  const memberAccount = accountId ? (accountsQuery.data ?? []).find((account) => account.account_id === accountId) : undefined;
  const isAccountMember = !!memberAccount;
  // A legacy account that still holds several workspaces names none
  // (`workspace_id: null`): Members' workspace picker is its own page then.
  const severalWorkspaces = memberAccount?.workspace_id === null;
  const hub = useAccountHubAccess(isAccountMember ? accountId : undefined);
  const accountPane = host.account;
  // Kortix Capture is per workspace (its tenant is the account). The row
  // follows the rule the switcher's Capture link follows: Capture is on for
  // this workspace, for a member of its account.
  const capture = useCaptureWorkspace(isAccountMember ? (accountId ?? null) : null);
  const captureOn = isAccountMember && capture.data?.enabled === true;

  // The Customize rule for each library, without its flag clauses: a flag-off
  // Loops page explains its own gate (`FeatureGateScreen`) instead of
  // disappearing from the rail. Repo applies `drives` itself, below.
  // With `path_access` on, a share of an agent's file opens Agents (A7.2, `AGENTS_TAB_BY_FILE_LEVEL`).
  const pathAccess = useFeatureFlag(projectId, 'path_access');
  const resources = capabilityAccess(pageCans, { drives: true, reminders: true, pathAccess: pathAccess.enabled });
  const settingsAnswered = answered(settingsCans, CUSTOMIZE_SECTION_GATE_ACTIONS);
  const settingsProbeFailed = CUSTOMIZE_SECTION_GATE_ACTIONS.some((action) => settingsCans[action]?.isError);
  const settled =
    !!canAdmin &&
    !canAdmin.isLoading &&
    resources.settled &&
    settingsAnswered &&
    !drives.isLoading &&
    !evals.isLoading &&
    !configVolume.isLoading &&
    !pathAccess.isLoading &&
    !v2.isLoading &&
    (!chromeAsked || chromeOffered !== undefined) &&
    // Members needs the account id: wait for the project so it never pops in.
    project.isFetched &&
    accountsQuery.isFetched &&
    (!isAccountMember || !accountPane || hub.settled);

  // `resources.tabs` is a fresh array each render; its contents are the key.
  const allowedTabs = resources.tabs.join(',');
  const drivesOn = drives.enabled;
  const evalsOn = evals.enabled;
  const configVolumeOn = configVolume.enabled;
  const v2On = v2.enabled;
  const visibleSections = hub.sectionVisible;
  const { groups, unlistedRows, pages } = useMemo<{
    groups: RailGroupRows[];
    unlistedRows: RailRow[];
    pages: RailPageGroup[] | null;
  }>(() => {
    const allowed = new Set(allowedTabs.split(','));
    const hubOpen = (tab: AccountSection) => !!accountPane && isAccountMember && visibleSections[tab] === true;
    const settingsByKey = new Map(
      projectSettingsSections(tI18nComplete)
        .filter((s): s is typeof s & { key: ProjectAdminSettingsKey } => s.key !== 'review')
        .map((s) => [s.key, s] as const),
    );
    const label = (key: ProjectAdminSectionKey) => tSettings(`sections.${sectionLabelKey(key)}`);
    const rowFor = (key: ProjectAdminSectionKey): RailRow | null => {
      // Capture is a link out to the workspace's Kortix Capture area.
      if (key === 'capture') {
        if (!captureOn || !accountId) return null;
        return {
          key,
          href: captureHref(accountId, 'devices'),
          label: label(key),
          icon: MonitorPlayIcon,
          project: false,
          account: false,
        };
      }
      if (isProjectAdminResource(key)) {
        const resource = PROJECT_ADMIN_RESOURCES.find((r) => r.key === key);
        if (!resource || !adminResourceRowOpen(resource, projectRowsOpen, allowed)) return null;
        if (resource.host && !host.apps) return null;
        if (resource.flag === 'drives' && !drivesOn) return null;
        if (resource.flag === 'evals' && !evalsOn) return null;
        return {
          key,
          label: label(key),
          icon: resource.icon,
          project: true,
          account: false,
        };
      }
      if (isWorkspaceAccountSection(key)) {
        const tab = ACCOUNT_TAB_FOR_SECTION[key];
        if (!tab || !hubOpen(tab)) return null;
        return {
          key,
          label: label(key),
          icon: ACCOUNT_SECTION_ICONS[key],
          project: false,
          account: true,
        };
      }
      const setting = settingsByKey.get(key as ProjectAdminSettingsKey);
      if (!setting) return null;
      if (key === 'versions' && !configVolumeOn) return null;
      // The Settings page's rule: a failed probe hides nothing. The pane
      // itself reports a 403 if the server refuses it.
      const projectOpen =
        projectRowsOpen &&
        (settingsProbeFailed ||
          isCustomizeSectionVisible(setting.gate, (action) => settingsCans[action]?.allowed === true));
      const tab = ACCOUNT_TAB_FOR_SECTION[key];
      const account = !!tab && hubOpen(tab);
      if (!projectOpen && !account) return null;
      return { key, label: label(key), icon: setting.icon, project: projectOpen, account };
    };
    const sectionGroups: RailGroupRows[] = WORKSPACE_SETTINGS_GROUPS.map((group) => ({
      id: group.id,
      rows: group.sections
        // The Agents are the sidebar's own list, and the agent-level rows live on each Agent.
        .filter((key) => !(v2On && isV2HiddenAdminSection(key)))
        .map(rowFor)
        .filter((row): row is RailRow => row !== null),
    }));
    const workspaceGroups = v2On ? foldV2AgentsGroup(sectionGroups) : sectionGroups;
    const personal: RailGroupRows | null = personalOn
      ? {
          id: 'personal',
          rows: PERSONAL_SETTINGS_SECTIONS.filter((key) => key !== 'chrome' || chromeOffered === true).map((key) => {
            const tab = PERSONAL_SECTION_TAB[key];
            return {
              key,
              label: tSettingsRail(`items.${tab}.label` as never),
              icon: PERSONAL_ICONS.get(tab) ?? QuestionIcon,
              project: false,
              account: false,
              personalTab: tab,
            };
          }),
        }
      : null;
    // Security › Rules: General's sign-in half, for an
    // account admin (`account.write`, the rule General applies to it).
    const signIn: RailRow | null =
      personalOn && host.signIn && hubOpen('settings')
        ? {
            key: SIGN_IN_SECTION,
            label: tSettings('tabs.rules'),
            icon: ShieldCheckIcon,
            project: false,
            account: true,
          }
        : null;
    // API keys › OAuth apps: API keys' "Sign in
    // with Kortix" clients as their own tab, for a caller who may manage them
    // (`token.create`, the rule API keys applies to them).
    const oauth: RailRow | null =
      personalOn && hubOpen('tokens') && hub.canCreateToken === true
        ? {
            key: OAUTH_SECTION,
            label: tI18nComplete.raw('textafff11a43d8f'),
            icon: AppWindowIcon,
            project: false,
            account: true,
          }
        : null;
    // Workspaces: Members' workspace picker as its own
    // page, for a legacy account that holds several workspaces.
    const workspaces: RailRow | null =
      personalOn && hubOpen('members') && severalWorkspaces
        ? {
            key: WORKSPACES_SECTION,
            label: tI18nComplete.raw('text04e2a9728af7'),
            icon: SquaresFourIcon,
            project: false,
            account: true,
          }
        : null;
    // Git › Invite people and Git › Work locally: for a caller who may open Git.
    const git = personalOn ? rowFor('git') : null;
    const gitParts: RailRow[] = git?.project
      ? [
          {
            key: GIT_PEOPLE_SECTION,
            label: tSettings('tabs.gitPeople'),
            icon: UsersIcon,
            project: true,
            account: false,
          },
          {
            key: GIT_LOCAL_SECTION,
            label: tSettings('tabs.gitLocal'),
            icon: TerminalWindowIcon,
            project: true,
            account: false,
          },
        ]
      : [];
    // `kortix_v2_ux` lists no agent-level row, but a page below one (a
    // subagent's editor, `/admin/agents/<name>`) still opens in its pane: the
    // row, by the same permission rule, without a place in the rail.
    const unlisted = v2On
      ? V2_HIDDEN_ADMIN_SECTIONS.map(rowFor).filter((row): row is RailRow => row !== null)
      : [];
    const listedGroups = (personal ? [personal, ...workspaceGroups] : workspaceGroups).filter(
      (group) => group.rows.length > 0,
    );
    const pageLabel = (key: SettingsPageKey): string => {
      switch (key) {
        case 'account':
        case 'connect':
        case 'security':
          return tSettings(`pages.${key}`);
        case 'keys':
          return label('api-keys');
        case 'folders':
          return tSettings('tabs.folders');
        case 'people':
        case 'billing':
        case 'evals':
          return tSettings(`groups.${key}`);
        case 'code':
          return label('repo');
        // A page of one Personal row is named like the row (Appearance, Notifications).
        case 'appearance':
          return tSettingsRail('items.appearance.label' as never);
        case 'notifications':
          return tSettingsRail('items.sessions.label' as never);
        case 'workspaces':
          return tI18nComplete.raw('text04e2a9728af7');
        default:
          return label(key);
      }
    };
    // A tab whose section name repeats its page's (General › General) or
    // reads as jargon takes a plainer word; the search still finds the old one.
    const TAB_WORDS: Partial<Record<SettingsSectionKey, string>> = {
      general: 'tabs.workspace',
      'api-keys': 'tabs.keys',
      drives: 'tabs.folders',
      'personal-keys': 'tabs.keys',
      git: 'tabs.repository',
    };
    const tabLabel = (row: RailRow): RailRow => {
      const word = TAB_WORDS[row.key];
      return word ? { ...row, label: tSettings(word as never), searchLabel: row.label } : row;
    };
    return {
      groups: listedGroups,
      unlistedRows: unlisted,
      pages: personalOn
        ? buildRailPages(
            [
              ...listedGroups.flatMap((group) => group.rows),
              ...gitParts,
              ...[signIn, oauth, workspaces].filter((row): row is RailRow => row !== null),
            ],
            pageLabel,
            tabLabel,
          )
        : null,
    };
  }, [
    personalOn,
    chromeOffered,
    tSettingsRail,
    allowedTabs,
    accountPane,
    isAccountMember,
    visibleSections,
    projectRowsOpen,
    host.apps,
    drivesOn,
    evalsOn,
    configVolumeOn,
    v2On,
    settingsCans,
    settingsProbeFailed,
    tI18nComplete,
    tSettings,
    captureOn,
    accountId,
    host.signIn,
    hub.canCreateToken,
    severalWorkspaces,
  ]);

  return {
    groups,
    /**
     * The Drill Rail (with the host's Personal panes): the
     * pages and their tabs. Null without Personal panes: the rail lists `groups`.
     */
    pages,
    /** Rows `kortix_v2_ux` keeps out of the rail; a page below one still opens in its pane. */
    unlistedRows,
    settled,
    accessCheckFailed: canAdmin?.isError === true,
    accountId,
    isAccountMember,
  };
}

/** The Drill Rail's glyphs. A page not named here takes its first tab's glyph. */
const PAGE_ICONS: Partial<Record<SettingsPageKey, Icon>> = {
  account: UserIcon,
  connect: ConnectIcon,
  general: GearSixIcon,
  models: CpuIcon,
  keys: KeyIcon,
  secrets: LockKeyIcon,
  sandbox: CubeIcon,
  folders: FoldersIcon,
  code: CodeIcon,
  git: GitBranchIcon,
  people: UsersThreeIcon,
  security: ShieldCheckIcon,
  billing: CreditCardIcon,
};

/**
 * The Drill Rail from the rows the caller may open: each page of
 * `SETTINGS_PAGES` with the tabs it has rows for, in the page's tab order.
 * A page with no row is left out, and so is a group with no page. Pure.
 */
export function buildRailPages(
  rows: readonly RailRow[],
  pageLabel: (key: SettingsPageKey) => string,
  tabLabel: (row: RailRow) => RailRow = (row) => row,
): RailPageGroup[] {
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const groups: RailPageGroup[] = [];
  // Skills alone is no Agents group: it joins Workspace.
  const onlySkills = !SETTINGS_PAGES.some((page) => page.group === 'agents' && page.key !== 'skills' && page.tabs.some((key) => byKey.has(key)));
  for (const page of SETTINGS_PAGES) {
    const tabs = (page.tabs as readonly SettingsSectionKey[])
      .map((key) => byKey.get(key))
      .filter((row): row is RailRow => !!row)
      .map(tabLabel);
    if (tabs.length === 0) continue;
    const link = tabs.length === 1 ? tabs[0]!.href : undefined;
    const entry: RailPage = {
      key: page.key,
      label: link || page.key === 'help' ? tabs[0]!.label : pageLabel(page.key),
      icon: PAGE_ICONS[page.key] ?? tabs[0]!.icon,
      ...(link ? { href: link } : {}),
      tabs,
    };
    const groupId = onlySkills && page.group === 'agents' ? 'workspace' : page.group;
    const group = groups.find((g) => g.id === groupId);
    if (group) group.pages.push(entry);
    else groups.push({ id: groupId, pages: [entry] });
  }
  return groups;
}

/** The published Drill Rail: one row per page, its tabs for the rail search, Help as the footer. */
export function railFromPages(
  projectId: string,
  groups: readonly RailPageGroup[],
  groupLabel: (id: RailGroupId) => string,
  active: SettingsPageKey | undefined,
): WorkspaceSettingsRail {
  const toRail = (group: RailPageGroup, label?: string) => ({
    id: group.id,
    label,
    rows: group.pages.map((page) => ({
      key: page.key,
      href: page.href ?? settingsPageHref(projectId, page.key),
      label: page.label,
      icon: page.icon,
      linkOut: !!page.href,
      ...(page.href
        ? {}
        : {
            tabs: page.tabs.map((tab) => ({
              key: tab.key,
              label: tab.label,
              ...(tab.searchLabel ? { searchLabel: tab.searchLabel } : {}),
              href: settingsPageHref(projectId, page.key, tab.key),
            })),
          }),
    })),
  });
  const footer = groups.find((group) => group.id === RAIL_FOOTER_GROUP);
  return {
    projectId,
    groups: groups.filter((group) => group.id !== RAIL_FOOTER_GROUP).map((group) => toRail(group, groupLabel(group.id))),
    footer: footer ? toRail(footer) : null,
    active,
  };
}

/** The Personal rows' glyphs: the Preferences overlay's own (`rail.ts`). */
const PERSONAL_ICONS: ReadonlyMap<SettingsTab, Icon> = new Map(
  railGroups().flatMap((group) => group.items.flatMap((item) => (item.icon ? [[item.tab, item.icon as Icon] as const] : []))),
);

/** The published form of the rail: hrefs filled in, the Support group as the footer. */
export function railFromGroups(
  projectId: string,
  groups: readonly RailGroupRows[],
  groupLabel: (id: RailGroupId) => string,
  active: SettingsSectionKey | undefined,
): WorkspaceSettingsRail {
  const toRail = (group: RailGroupRows, label?: string) => ({
    id: group.id,
    label,
    rows: group.rows.map((row) => ({
      key: row.key,
      href: row.href ?? settingsSectionHref(projectId, row.key),
      label: row.label,
      icon: row.icon,
      linkOut: !!row.href,
    })),
  });
  const footer = groups.find((group) => group.id === RAIL_FOOTER_GROUP);
  return {
    projectId,
    groups: groups.filter((group) => group.id !== RAIL_FOOTER_GROUP).map((group) => toRail(group, groupLabel(group.id))),
    footer: footer ? toRail(footer) : null,
    active,
  };
}

/**
 * Publishes the rail from outside the settings page, so the sidebar's
 * Customize list (the icon rail's hover, its drill) draws real rows on every
 * page, not a skeleton that only the settings page could end. It publishes
 * again whenever an answer changes (a retried probe, a late Capture row). On
 * Workspace settings it stands aside: the page publishes the same rows and
 * also knows the active section. Renders nothing.
 */
const WorkspaceSettingsRailPublisherInner = memo(function WorkspaceSettingsRailPublisherInner({
  projectId,
  host,
  onSettingsPage,
}: {
  projectId: string;
  host: WorkspaceSettingsRailHost;
  onSettingsPage: boolean;
}) {
  const tSettings = useI18nTranslations('workspaces.settings');
  const { groups, pages, settled, accessCheckFailed } = useWorkspaceSettingsRailGroups(projectId, host);
  const setRail = useWorkspaceSettingsRailStore((s) => s.setRail);
  useEffect(() => {
    if (onSettingsPage) return;
    if (accessCheckFailed) {
      setRail({ projectId, groups: [], footer: null, active: undefined });
      return;
    }
    if (!settled) return;
    const groupLabel = (id: RailGroupId) => tSettings(`groups.${id}`);
    setRail(
      pages
        ? railFromPages(projectId, pages, groupLabel, undefined)
        : railFromGroups(projectId, groups, groupLabel, undefined),
    );
  }, [onSettingsPage, accessCheckFailed, settled, groups, pages, projectId, setRail, tSettings]);
  return null;
});

export const WorkspaceSettingsRailPublisher = memo(function WorkspaceSettingsRailPublisher({
  projectId,
  host,
}: {
  projectId: string;
  host: WorkspaceSettingsRailHost;
}) {
  const onSettingsPage = isWorkspaceSettingsPath(useUiPathname());
  return (
    <WorkspaceSettingsRailPublisherInner
      projectId={projectId}
      host={host}
      onSettingsPage={onSettingsPage}
    />
  );
});
