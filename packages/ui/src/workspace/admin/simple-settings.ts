/**
 * Settings: one page per workspace at
 * `/workspaces/<id>/settings/<page>[?tab=<section>]`. Its rail (the Drill
 * Rail) lists a few pages in two groups, Personal and Workspace; each page
 * hosts the person's own settings (the Preferences overlay's panes) or the
 * Workspace settings sections it merges as tabs (`SETTINGS_PAGES`). The pages below a section (an agent, a connector,
 * an eval job) are `/settings/<section>/<page>`. Pure: no React, no store.
 *
 * A section slug is its Workspace settings key (`general`, `api-keys`,
 * `models`, ...) or a Personal slug. A page key wins over both:
 * `/settings/security` and `/admin/security` open the Security page (its
 * Rules tab); the person's two-factor and devices are Account's Security tab.
 */

import { workspaceSettingsAnchor } from '@kortix/shared/workspace-settings';

import {
  parseProjectAdminSection,
  RETIRED_SECTIONS,
  type ProjectAdminSectionKey,
} from '../../customize/project-settings/project-admin-sections';
import type { SettingsTab } from '../../customize/settings/settings-tabs';
import { isProjectAdminPath } from '../../internal/layout/project-capability-nav';
import { isV2HiddenAdminSection } from './v2-admin-sections';

/** The Personal rows, in the overlay's rail order. */
export const PERSONAL_SETTINGS_SECTIONS = [
  'profile',
  'security',
  'appearance',
  'notifications',
  'language',
  'chrome',
  'personal-keys',
  'mcp',
  'computer',
] as const;

export type PersonalSettingsSection = (typeof PERSONAL_SETTINGS_SECTIONS)[number];

/**
 * General's sign-in rules, key rules and compliance as their own section: the
 * Rules tab of the Security page. Under `/admin` they stay
 * a part of General (`#general-sign-in`).
 */
export const SIGN_IN_SECTION = 'sign-in' as const;

/**
 * API keys' OAuth apps as their own section: the OAuth apps tab of API keys.
 * Under `/admin` they stay a part of API keys.
 */
export const OAUTH_SECTION = 'oauth' as const;

/**
 * Members' workspace picker (a legacy account that holds several workspaces)
 * as its own section: the Workspaces page. Under `/admin`
 * it stays below the Members table.
 */
export const WORKSPACES_SECTION = 'workspaces' as const;

/**
 * Git's two other jobs, each a tab of the Git page: inviting people to the
 * repository, and working on it from a laptop. Under `/admin` they are parts
 * of Git.
 */
export const GIT_PEOPLE_SECTION = 'git-people' as const;
export const GIT_LOCAL_SECTION = 'git-local' as const;

/** The sections only the settings page has: parts of a Workspace settings section, on a page of their own. */
export type SimpleOnlySection =
  | typeof SIGN_IN_SECTION
  | typeof OAUTH_SECTION
  | typeof WORKSPACES_SECTION
  | typeof GIT_PEOPLE_SECTION
  | typeof GIT_LOCAL_SECTION;

const SIMPLE_ONLY_SECTIONS: ReadonlySet<string> = new Set<SimpleOnlySection>([
  SIGN_IN_SECTION,
  OAUTH_SECTION,
  WORKSPACES_SECTION,
  GIT_PEOPLE_SECTION,
  GIT_LOCAL_SECTION,
]);

export function isSimpleOnlySection(key: string | null | undefined): key is SimpleOnlySection {
  return !!key && SIMPLE_ONLY_SECTIONS.has(key);
}

/** A section of the settings page: a Workspace settings section, a Personal one, or a settings-page-only one. */
export type SettingsSectionKey = ProjectAdminSectionKey | PersonalSettingsSection | SimpleOnlySection;

/** The overlay tab each Personal slug renders. Two slugs read better than their tab ids. */
export const PERSONAL_SECTION_TAB: Readonly<Record<PersonalSettingsSection, SettingsTab>> = {
  profile: 'profile',
  security: 'security',
  appearance: 'appearance',
  notifications: 'sessions',
  language: 'preferences',
  chrome: 'chrome',
  'personal-keys': 'personal-keys',
  mcp: 'mcp',
  computer: 'computer',
};

const PERSONAL_SET: ReadonlySet<string> = new Set(PERSONAL_SETTINGS_SECTIONS);

/** Overlay tab ids that are not their own slug: old `/settings/<tab>` links keep working. */
const PERSONAL_ALIASES: Readonly<Record<string, PersonalSettingsSection>> = {
  sessions: 'notifications',
  preferences: 'language',
};

/** Overlay tab ids that name a workspace section (the overlay's old project tabs). */
const OVERLAY_WORKSPACE_TABS: Readonly<Record<string, ProjectAdminSectionKey>> = {
  workspace: 'general',
};

/** Names of the settings-page-only sections, and their other spellings. */
const SIMPLE_ONLY_ALIASES: Readonly<Record<string, SimpleOnlySection>> = {
  [SIGN_IN_SECTION]: SIGN_IN_SECTION,
  [OAUTH_SECTION]: OAUTH_SECTION,
  'oauth-apps': OAUTH_SECTION,
  [WORKSPACES_SECTION]: WORKSPACES_SECTION,
  [GIT_PEOPLE_SECTION]: GIT_PEOPLE_SECTION,
  [GIT_LOCAL_SECTION]: GIT_LOCAL_SECTION,
};

/** `/workspaces/<id>/settings` opens General (else the first row the caller may open). */
export const DEFAULT_SETTINGS_SECTION: ProjectAdminSectionKey = 'general';

/** The Personal section the default Preferences entry opens. */
export const DEFAULT_PERSONAL_SECTION: PersonalSettingsSection = 'profile';

export function isPersonalSettingsSection(key: string | null | undefined): key is PersonalSettingsSection {
  return !!key && PERSONAL_SET.has(key);
}

/**
 * The section a `/settings/<segment>` names: a Personal slug (or an old
 * overlay tab id) first, then a Workspace settings key or one of its old ids.
 * Null for an empty or unknown segment.
 */
export function parseSettingsSection(raw: string | null | undefined): SettingsSectionKey | null {
  const value = raw?.trim().toLowerCase();
  if (!value) return null;
  if (isPersonalSettingsSection(value)) return value;
  if (Object.prototype.hasOwnProperty.call(PERSONAL_ALIASES, value)) return PERSONAL_ALIASES[value]!;
  if (Object.prototype.hasOwnProperty.call(OVERLAY_WORKSPACE_TABS, value)) return OVERLAY_WORKSPACE_TABS[value]!;
  if (Object.prototype.hasOwnProperty.call(SIMPLE_ONLY_ALIASES, value)) return SIMPLE_ONLY_ALIASES[value]!;
  return parseProjectAdminSection(value);
}

/** The section an overlay tab opens on the settings page (`openSettings(tab)`). */
export function settingsSectionForOverlayTab(tab: string | null | undefined): SettingsSectionKey {
  return parseSettingsSection(tab) ?? DEFAULT_PERSONAL_SECTION;
}

/**
 * The settings page's rail (the Drill Rail): a few pages
 * in groups. Each page hosts the sections it merges as tabs, in this
 * order; the first is the default and is left out of the URL. A tab is a
 * section key, so every old `/settings/<section>` and `/admin/<section>`
 * address keeps a home: `/settings/<page>?tab=<section>`.
 *
 * With `kortix_v2_ux` off, the Agents group lists the workspace tools.
 * With it on, the agent pages own these tools and the empty group disappears.
 * `evals` lists only with the `evals` flag.
 * `capture` is a link out, `help` the rail's footer. Danger zone and Language
 * are no page's tab: they are parts of General and Appearance
 * (`FOLDED_SECTIONS`). `wide`: a page that is a wide table (Workspaces, People,
 * Audit log, Billing) uses the wide column (`SETTINGS_PAGE_WIDE_COLUMN`), every
 * other page the form column. Models is a list of rows like General, API keys,
 * Secrets and Sandbox, so it shares their column: switching between them never
 * moves the content.
 */
export const SETTINGS_PAGES = [
  { key: 'account', group: 'personal', tabs: ['profile', 'security'] },
  { key: 'appearance', group: 'personal', tabs: ['appearance'] },
  { key: 'notifications', group: 'personal', tabs: ['notifications'] },
  { key: 'connect', group: 'personal', tabs: ['chrome', 'computer', 'mcp', 'personal-keys'] },
  // How people and programs reach the workspace from outside: API keys and OAuth apps.
  { key: 'keys', group: 'personal', tabs: ['api-keys', OAUTH_SECTION] },
  { key: 'agents', group: 'agents', tabs: ['agents'] },
  // What the agents can use: a page of its own, never a tab of Agents.
  { key: 'skills', group: 'agents', tabs: ['skills'] },
  { key: 'connectors', group: 'agents', tabs: ['connectors'] },
  { key: 'triggers', group: 'agents', tabs: ['triggers'] },
  { key: 'events', group: 'agents', tabs: ['events'] },
  { key: 'general', group: 'workspace', tabs: ['general', 'branding'] },
  { key: 'models', group: 'workspace', tabs: ['models', 'apps'] },
  // What the agents use inside the workspace: secrets, the folders they mount, the machine they run on.
  { key: 'secrets', group: 'workspace', tabs: ['secrets'] },
  { key: 'folders', group: 'workspace', tabs: ['drives'] },
  { key: 'sandbox', group: 'workspace', tabs: ['sandbox'] },
  // The files behind the workspace, and the Git connection that hosts them: a page each.
  { key: 'code', group: 'workspace', tabs: ['repo'] },
  { key: 'git', group: 'workspace', tabs: ['git', GIT_PEOPLE_SECTION, GIT_LOCAL_SECTION, 'versions'] },
  { key: 'people', group: 'workspace', tabs: ['members', 'groups', 'roles'], wide: true },
  { key: 'workspaces', group: 'workspace', tabs: [WORKSPACES_SECTION], wide: true },
  { key: 'security', group: 'workspace', tabs: [SIGN_IN_SECTION, 'identity'] },
  { key: 'audit', group: 'workspace', tabs: ['audit'], wide: true },
  { key: 'billing', group: 'workspace', tabs: ['plan', 'usage'], wide: true },
  { key: 'feature-flags', group: 'workspace', tabs: ['feature-flags'] },
  { key: 'evals', group: 'workspace', tabs: ['evals', 'eval-datasets', 'eval-tasks', 'eval-jobs'] },
  { key: 'capture', group: 'workspace', tabs: ['capture'] },
  { key: 'help', group: 'support', tabs: ['help'] },
] as const satisfies readonly {
  key: string;
  group: string;
  tabs: readonly SettingsSectionKey[];
  wide?: true;
}[];

export type SettingsPageKey = (typeof SETTINGS_PAGES)[number]['key'];
export type SettingsPageGroup = (typeof SETTINGS_PAGES)[number]['group'];

const PAGE_BY_KEY: ReadonlyMap<string, (typeof SETTINGS_PAGES)[number]> = new Map(
  SETTINGS_PAGES.map((page) => [page.key, page]),
);
const PAGE_OF_SECTION: ReadonlyMap<string, SettingsPageKey> = new Map(
  SETTINGS_PAGES.flatMap((page) => page.tabs.map((tab) => [tab, page.key] as const)),
);

/** The anchors of General's sign-in half: they live on Security › Rules. */
const SIGN_IN_ANCHORS: ReadonlySet<string> = new Set([
  'general-sign-in',
  'general-sessions',
  'general-key-rules',
  'general-compliance',
]);

/**
 * Sections that are a part of another page, not a tab of their own: the
 * page, its tab, and the anchor (a DOM id in the pane) an old address
 * scrolls to. Danger zone closes General › Workspace; Language leads the
 * rows under Appearance.
 */
export const FOLDED_SECTIONS: Readonly<
  Partial<Record<SettingsSectionKey, { page: SettingsPageKey; tab: SettingsSectionKey; anchor: string }>>
> = {
  'danger-zone': { page: 'general', tab: 'general', anchor: 'general-danger-zone' },
  language: { page: 'appearance', tab: 'appearance', anchor: 'preferences-language' },
};

/**
 * Old `?tab=` values of a page that no longer hosts that tab
 * (`/settings/security?tab=audit`): the tab moved to a page of its own.
 */
const MOVED_TABS: Readonly<Record<string, readonly SettingsSectionKey[]>> = {
  general: ['feature-flags', 'danger-zone'],
  agents: ['skills', 'connectors', 'triggers', 'events'],
  security: ['audit'],
  people: [WORKSPACES_SECTION],
  keys: ['secrets'],
  sandbox: ['drives'],
  // One page with Files and Git tabs until 2026-12-22; `repository` itself opens Code.
  repository: ['git', 'versions'],
};

/** The anchor an old address of a folded section scrolls to (`danger-zone` → `general-danger-zone`). */
export function foldedSectionAnchor(raw: string | null | undefined): string | null {
  const section = parseSettingsSection(raw);
  return (section && FOLDED_SECTIONS[section]?.anchor) || null;
}

export function isSettingsPageKey(key: string | null | undefined): key is SettingsPageKey {
  return !!key && PAGE_BY_KEY.has(key);
}

/** True for a data-heavy page (Models, Workspaces, People, Audit log, Billing): it uses the wide column. */
export function isWideSettingsPage(page: string | null | undefined): boolean {
  const entry = page ? PAGE_BY_KEY.get(page) : undefined;
  return !!entry && 'wide' in entry && entry.wide === true;
}

/** The tabs of a page, in order. */
export function settingsPageTabs(page: SettingsPageKey): readonly SettingsSectionKey[] {
  return PAGE_BY_KEY.get(page)?.tabs ?? [];
}

/** The page that hosts a section as one of its tabs. */
export function settingsPageOf(section: SettingsSectionKey): SettingsPageKey {
  return PAGE_OF_SECTION.get(section) ?? FOLDED_SECTIONS[section]?.page ?? 'general';
}

/**
 * Where a settings address lands: a page, the tab the address named (none:
 * the page's first), and for a folded section the part of the pane it names.
 */
export interface SettingsTarget {
  page: SettingsPageKey;
  tab?: SettingsSectionKey;
  anchor?: string;
}

/**
 * Where `/settings/<segment>[?tab=<tab>][#<hash>]` lands. A page key names
 * the page, and its `?tab=` one of the page's tabs (a section key or an old
 * id of one); any other `?tab=` belongs to the pane (Models' `?tab=providers`)
 * and opens the first tab. Any other segment is read as a section
 * (`parseSettingsSection`) and lands on the page that hosts it, on its tab.
 * General's sign-in anchors land on Security › Rules. Null: no section.
 */
export function resolveSettingsTarget(
  segment: string | null | undefined,
  tab?: string | null,
  hash?: string | null,
): SettingsTarget | null {
  const value = segment?.trim().toLowerCase();
  if (!value) return null;
  const anchor = hash?.replace(/^#/, '') ?? '';
  let target: SettingsTarget | null = null;
  const raw = tab?.trim().toLowerCase();
  const named = raw ? parseSettingsSection(raw) : null;
  // A tab that left this page (`/settings/security?tab=audit`) opens the page it moved to.
  if (named && (MOVED_TABS[value]?.includes(named) || (value === 'preferences' && isPersonalSettingsSection(named)))) {
    return resolveSettingsTarget(named, null, hash);
  }
  if (isSettingsPageKey(value)) {
    const tabs = settingsPageTabs(value);
    const own = raw && tabs.includes(raw as SettingsSectionKey) ? (raw as SettingsSectionKey) : named;
    target = { page: value, ...(own && tabs.includes(own) ? { tab: own } : {}) };
  } else {
    const section = parseSettingsSection(value);
    if (!section) return null;
    const folded = FOLDED_SECTIONS[section];
    target = folded ? { ...folded } : { page: settingsPageOf(section), tab: section };
  }
  if (target.page === 'general' && (target.tab ?? 'general') === 'general' && SIGN_IN_ANCHORS.has(anchor)) {
    return { page: 'security', tab: SIGN_IN_SECTION };
  }
  return target;
}

/**
 * `/workspaces/<id>/settings/<page>[?tab=<tab>]`, with `extra` as the rest
 * of the query. The page's first tab is left out of the URL.
 */
export function settingsPageHref(
  projectId: string,
  page: SettingsPageKey,
  tab?: SettingsSectionKey,
  extra?: Record<string, string>,
): string {
  const params = new URLSearchParams(extra);
  const first = settingsPageTabs(page)[0];
  if (tab && tab !== first) params.set('tab', tab);
  const query = params.toString();
  return `/workspaces/${projectId}/settings/${page}${query ? `?${query}` : ''}`;
}

/**
 * `/workspaces/<id>/settings[/<page>?tab=<section>]`, with `extra` as the
 * query: the page that hosts `section`, on its tab. A folded section is its
 * page with the part's anchor (`/settings/general#general-danger-zone`).
 */
export function settingsSectionHref(
  projectId: string,
  section?: SettingsSectionKey,
  extra?: Record<string, string>,
): string {
  // A folded section (Danger zone, Language) is a part of its page: the anchor names it.
  const folded = section ? FOLDED_SECTIONS[section] : undefined;
  if (folded) return `${settingsPageHref(projectId, folded.page, folded.tab, extra)}#${folded.anchor}`;
  if (section) return settingsPageHref(projectId, settingsPageOf(section), section, extra);
  const query = new URLSearchParams(extra).toString();
  return `/workspaces/${projectId}/settings${query ? `?${query}` : ''}`;
}

/**
 * The URL the account hub pushes for `href` (a Project admin URL,
 * `/workspaces/<id>/admin/<section>`) while viewing Settings.
 * Open the page that hosts the section on its tab. Pushing
 * the section URL first rendered it, then redirected, and the page frame
 * blanked between the two (a move inside the Identity wizard flashed an empty
 * pane). Off the settings page, for a folded section, or for any other href:
 * `href` unchanged.
 */
export function settingsPageHrefForHubHref(pathname: string | null, projectId: string, href: string): string {
  if (!isSimpleSettingsPath(pathname)) return href;
  const url = new URL(href, 'http://hub.invalid');
  const section = url.pathname.match(new RegExp(`^/workspaces/${projectId}/(?:admin|settings)/([^/]+)$`))?.[1];
  if (!section) return href;
  const target = resolveSettingsTarget(section, url.searchParams.get('tab'));
  if (!target || target.anchor) return href;
  const extra = Object.fromEntries([...url.searchParams.entries()].filter(([key]) => key !== 'tab'));
  return settingsPageHref(projectId, target.page, target.tab, extra);
}

/** True for a `/workspaces/<id>/settings` page. The locale prefix the host may not strip is tolerated. */
export function isSimpleSettingsPath(pathname: string | null | undefined): boolean {
  return !!pathname && /\/(?:workspaces|projects)\/[^/]+\/settings(?:[/?#]|$)/.test(pathname);
}

/** Both settings and nested admin pages keep the settings rail open. */
export function isWorkspaceSettingsPath(pathname: string | null | undefined): boolean {
  return isProjectAdminPath(pathname) || isSimpleSettingsPath(pathname);
}

/** The raw section segment of an `/admin/<x>` or `/settings/<x>` path. */
export function settingsSegmentOf(pathname: string | null | undefined): string | undefined {
  return pathname?.match(/\/(?:admin|settings)\/([^/?#]+)/)?.[1];
}

/**
 * Where an `/admin[/<section>]` address goes. The
 * section is read in Workspace settings vocabulary, so an old id keeps its
 * anchor; General's sign-in anchors land on Security › Rules
 * (`/admin/security` → `/settings/security#general-sign-in`). An
 * unknown section opens the default one, as `/admin/<unknown>` did. Null when
 * the address stays: a retired section (the dashboard sends it to Agents).
 * A legacy `?section=` names the section when the path does not.
 */
export function simpleSettingsHrefForAdminSection(
  projectId: string,
  section: string | undefined,
  search = '',
  hash = '',
): string | null {
  let query = search.replace(/^\?/, '');
  // A legacy `/admin?section=<x>` names the section in the query, in
  // Workspace settings vocabulary: read it here, before `/settings` reads it
  // as a Personal slug (`?section=security` is General's Sign-in, not 2FA).
  if (!section) {
    const params = new URLSearchParams(query);
    const legacy = params.get('section');
    if (legacy) {
      section = legacy;
      // A section `kortix_v2_ux` moves keeps its query, so `/settings/<x>?section=<x>`
      // stays on the page the old link named instead of moving like a bare root.
      const legacyKey = parseProjectAdminSection(legacy);
      if (!legacyKey || !isV2HiddenAdminSection(legacyKey)) params.delete('section');
      query = params.toString();
    }
  }
  if (section && RETIRED_SECTIONS.includes(section)) return null;
  // A settings-page-only section (`/admin/oauth-apps`): the page that hosts it, on its tab.
  const simpleOnly = section ? parseSettingsSection(section) : null;
  if (isSimpleOnlySection(simpleOnly)) {
    const extra = Object.fromEntries(new URLSearchParams(query).entries());
    const tail = hash && hash !== '#' ? (hash.startsWith('#') ? hash : `#${hash}`) : '';
    return `${settingsSectionHref(projectId, simpleOnly, extra)}${tail}`;
  }
  const key = section ? parseProjectAdminSection(section) : null;
  const anchor = key && section !== key ? workspaceSettingsAnchor(section) : null;
  const tail = anchor ? `#${anchor}` : hash && hash !== '#' ? (hash.startsWith('#') ? hash : `#${hash}`) : '';
  if (!key) return `/workspaces/${projectId}/settings${query ? `?${query}` : ''}${tail}`;
  // The page that hosts the section, on its tab; General's sign-in anchors land on Security › Rules.
  const target = resolveSettingsTarget(key, null, tail) ?? { page: settingsPageOf(key), tab: key };
  // A folded section (Danger zone) is a part of its page: the anchor names it.
  const landing = target.anchor ? `#${target.anchor}` : tail;
  // A section `kortix_v2_ux` moves keeps its old segment: its query keeps it on the page the link named.
  if (isV2HiddenAdminSection(key) && new URLSearchParams(query).has('section')) {
    return `/workspaces/${projectId}/settings/${key}${query ? `?${query}` : ''}${tail}`;
  }
  const extra = Object.fromEntries(new URLSearchParams(query).entries());
  return `${settingsPageHref(projectId, target.page, target.tab ?? key, extra)}${landing}`;
}

/**
 * Where an old `/workspaces/<id>/admin/**` address lives now: a section by
 * `simpleSettingsHrefForAdminSection`, a page below one at the same path under
 * `/settings`, a retired section at the Agents list. Never null.
 */
export function settingsHrefForAdminPath(projectId: string, segments: readonly string[], search = '', hash = ''): string {
  if (segments.length > 1) return `/workspaces/${projectId}/settings/${segments.map(encodeURIComponent).join('/')}${search}${hash}`;
  return simpleSettingsHrefForAdminSection(projectId, segments[0], search, hash) ?? `/workspaces/${projectId}/settings/agents`;
}

/**
 * The settings-page link for an app href that names a Workspace settings
 * section (`/workspaces/<id>/admin[/<section>][?query][#hash]`). Null for any
 * other href, a deep page below a section (`/admin/agents/<name>`) included.
 */
export function simpleSettingsHrefForAdminHref(href: string): string | null {
  const match = href.match(/^\/workspaces\/([^/?#]+)\/admin(?:\/([^/?#]+))?\/?(\?[^#]*)?(#.*)?$/);
  if (!match) return null;
  const [, projectId, section, search = '', hash = ''] = match;
  let decoded: string | undefined = section;
  try {
    decoded = section ? decodeURIComponent(section) : undefined;
  } catch {
    // A malformed escape names no section: it opens the default one.
  }
  return simpleSettingsHrefForAdminSection(projectId!, decoded, search, hash);
}
