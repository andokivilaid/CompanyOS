/**
 * The one Settings panel of a workspace (design.md §3.2 C7).
 *
 * The registry every surface reads: the web panel and its rail, the CLI and
 * the API when they print a settings link, the emails, and the My Kortix
 * prompt's "where to click" table. A section is renamed or moved here once,
 * and every printed link follows.
 *
 * The panel lives at `/workspaces/<id>/settings/<page>`. A page hosts one or
 * more sections as tabs: `workspaceSettingsPath` maps a section to its page.
 * `/workspaces/<id>/admin/<section>`, the address until 2026-12-24, redirects.
 * The person's own settings share the panel and are not in this registry.
 */

export const WORKSPACE_SETTINGS_GROUPS = [
  // General holds the workspace's sign-in rules, key rules and compliance
  // since 2026-12-04: Security folded into it (Marko: "all what we have
  // there into 1"). `security` is an alias that lands on General's Sign-in.
  { id: 'workspace', sections: ['general', 'branding', 'api-keys', 'capture'] },
  // What used to be one "Library" group (12 rows), split by what each page is
  // for, 2026-12-04. Agents: who works and what they work with. Automation:
  // what starts work (Triggers) and the log of what happened and what reacted
  // (Events). Data & access: the outside tools, credentials and files agents
  // reach. Infrastructure: where agents run and the repository behind it.
  { id: 'agents', sections: ['agents', 'models', 'skills', 'apps'] },
  { id: 'automation', sections: ['triggers', 'events'] },
  { id: 'data', sections: ['connectors', 'secrets', 'drives'] },
  // Versions: every change to a config served from its config volume
  // (Config Volume Plan P5.1); the rail shows it only with `config_volume` on.
  { id: 'infrastructure', sections: ['sandbox', 'git', 'versions', 'repo'] },
  // Evals (flag `evals`): its own group since 2026-11-13, the Harbor Hub's
  // shape: datasets hold tasks, a job runs an agent on a dataset's tasks.
  { id: 'evals', sections: ['evals', 'eval-datasets', 'eval-tasks', 'eval-jobs'] },
  { id: 'people', sections: ['members', 'groups', 'roles', 'identity', 'audit'] },
  { id: 'billing', sections: ['plan', 'usage'] },
  { id: 'advanced', sections: ['feature-flags'] },
  { id: 'danger', sections: ['danger-zone'] },
  // The rail draws Help in its footer, under the groups.
  { id: 'support', sections: ['help'] },
] as const;

export type WorkspaceSettingsGroup = (typeof WORKSPACE_SETTINGS_GROUPS)[number]['id'];
export type WorkspaceSettingsSection = (typeof WORKSPACE_SETTINGS_GROUPS)[number]['sections'][number];

/** Every section, top to bottom, in panel order. */
export const WORKSPACE_SETTINGS_SECTIONS: readonly WorkspaceSettingsSection[] = WORKSPACE_SETTINGS_GROUPS.flatMap(
  (group) => group.sections as readonly WorkspaceSettingsSection[],
);

/** The section `/workspaces/<id>/settings` opens. */
export const WORKSPACE_SETTINGS_DEFAULT_SECTION: WorkspaceSettingsSection = 'general';

/** Old ids and old account-hub tabs → the section that owns them now. */
export const WORKSPACE_SETTINGS_SECTION_ALIASES: Readonly<Record<string, WorkspaceSettingsSection>> = {
  'audit-log': 'audit',
  access: 'members',
  'access-projects': 'members',
  settings: 'general',
  security: 'general',
  tokens: 'api-keys',
  billing: 'plan',
  credits: 'plan',
  transactions: 'usage',
  connected: 'git',
  loops: 'triggers',
  flags: 'feature-flags',
  experimental: 'feature-flags',
  snapshots: 'sandbox',
  repository: 'repo',
  agent: 'agents',
  danger: 'danger-zone',
  // The DPA row moved into Security on 2026-12-03, and Security into General on 2026-12-04.
  legal: 'general',
};

/**
 * Old ids that name a part of the section they now land on: the anchor (a DOM
 * id inside the section's pane) the panel scrolls to. `security` opened the
 * page whose first part is now General's Sign-in.
 */
export const WORKSPACE_SETTINGS_SECTION_ANCHORS: Readonly<Record<string, string>> = {
  settings: 'general-sign-in',
  security: 'general-sign-in',
  legal: 'general-compliance',
};

/** The anchor an old id names in its new section ({@link WORKSPACE_SETTINGS_SECTION_ANCHORS}), or null. */
export function workspaceSettingsAnchor(raw: string | null | undefined): string | null {
  const value = raw?.trim().toLowerCase();
  if (!value) return null;
  return Object.prototype.hasOwnProperty.call(WORKSPACE_SETTINGS_SECTION_ANCHORS, value)
    ? WORKSPACE_SETTINGS_SECTION_ANCHORS[value]!
    : null;
}

/** English labels (the en catalog uses the same words; a web test holds them equal). */
export const WORKSPACE_SETTINGS_LABELS: Readonly<Record<WorkspaceSettingsSection, string>> = {
  general: 'General',
  branding: 'Branding',
  git: 'Git',
  sandbox: 'Sandbox',
  'feature-flags': 'Feature flags',
  'api-keys': 'API keys',
  capture: 'Capture',
  'danger-zone': 'Danger zone',
  agents: 'Agents',
  connectors: 'Connectors',
  secrets: 'Secrets',
  skills: 'Skills',
  drives: 'Drives',
  apps: 'Apps',
  triggers: 'Triggers',
  events: 'Events',
  evals: 'Overview',
  'eval-datasets': 'Datasets',
  'eval-tasks': 'Tasks',
  'eval-jobs': 'Jobs',
  models: 'Models',
  versions: 'Versions',
  repo: 'Code',
  members: 'Members',
  groups: 'Groups',
  roles: 'Roles',
  identity: 'Identity',
  audit: 'Audit log',
  plan: 'Plan',
  usage: 'Usage',
  help: 'Help',
};

/** English group labels, in panel order. */
export const WORKSPACE_SETTINGS_GROUP_LABELS: Readonly<Record<WorkspaceSettingsGroup, string>> = {
  workspace: 'Workspace',
  agents: 'Agents',
  automation: 'Automation',
  data: 'Data & access',
  infrastructure: 'Infrastructure',
  evals: 'Evals',
  people: 'People',
  billing: 'Billing',
  advanced: 'Advanced',
  danger: 'Danger zone',
  support: 'Support',
};

const SECTION_SET: ReadonlySet<string> = new Set(WORKSPACE_SETTINGS_SECTIONS);

/** True when `value` is a current section id (aliases are not). */
export function isWorkspaceSettingsSection(value: unknown): value is WorkspaceSettingsSection {
  return typeof value === 'string' && SECTION_SET.has(value);
}

/**
 * A section id from a URL segment, a query value or a CLI flag. Resolves the
 * old ids through {@link WORKSPACE_SETTINGS_SECTION_ALIASES}. `null` for an
 * empty or unknown value.
 */
export function parseWorkspaceSettingsSection(raw: string | null | undefined): WorkspaceSettingsSection | null {
  const value = raw?.trim().toLowerCase();
  if (!value) return null;
  if (isWorkspaceSettingsSection(value)) return value;
  return Object.prototype.hasOwnProperty.call(WORKSPACE_SETTINGS_SECTION_ALIASES, value)
    ? WORKSPACE_SETTINGS_SECTION_ALIASES[value]!
    : null;
}

/** The group a section belongs to. */
export function workspaceSettingsGroupOf(section: WorkspaceSettingsSection): WorkspaceSettingsGroup {
  const group = WORKSPACE_SETTINGS_GROUPS.find((g) => (g.sections as readonly string[]).includes(section));
  // Every section is in exactly one group (the type guarantees it).
  return group!.id;
}

/**
 * The page that hosts a section, when the page has another name, with the
 * section's tab or its part of the page. The panel's own table is
 * `SETTINGS_PAGES` (`packages/ui/src/workspace/admin/simple-settings.ts`);
 * `simple-settings.test.ts` there holds the two equal.
 */
const SECTION_PAGE: Readonly<Partial<Record<WorkspaceSettingsSection, { page: string; tab?: string; anchor?: string }>>> = {
  branding: { page: 'general', tab: 'branding' },
  'danger-zone': { page: 'general', anchor: 'general-danger-zone' },
  'api-keys': { page: 'keys' },
  apps: { page: 'models', tab: 'apps' },
  drives: { page: 'folders' },
  repo: { page: 'code' },
  versions: { page: 'git', tab: 'versions' },
  members: { page: 'people' },
  groups: { page: 'people', tab: 'groups' },
  roles: { page: 'people', tab: 'roles' },
  identity: { page: 'security', tab: 'identity' },
  plan: { page: 'billing' },
  usage: { page: 'billing', tab: 'usage' },
  'eval-datasets': { page: 'evals', tab: 'eval-datasets' },
  'eval-tasks': { page: 'evals', tab: 'eval-tasks' },
  'eval-jobs': { page: 'evals', tab: 'eval-jobs' },
};

/**
 * The app path of a section of a workspace's Settings panel:
 * `/workspaces/<id>/settings/<page>`, with `query` and, for a section that is
 * a tab or a part of its page, `?tab=` or `#`. Without a section,
 * `/workspaces/<id>/settings` (opens `general`). Prefix the app origin for an
 * absolute link.
 */
export function workspaceSettingsPath(
  workspaceId: string,
  section?: WorkspaceSettingsSection,
  query?: Record<string, string> | URLSearchParams,
): string {
  const { page, tab, anchor }: { page?: string; tab?: string; anchor?: string } =
    (section && SECTION_PAGE[section]) || { page: section };
  const params = new URLSearchParams(query);
  if (tab) params.set('tab', tab);
  const search = params.toString();
  return `/workspaces/${encodeURIComponent(workspaceId)}/settings${page ? `/${page}` : ''}${search ? `?${search}` : ''}${anchor ? `#${anchor}` : ''}`;
}
