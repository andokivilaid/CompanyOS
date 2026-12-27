/**
 * Project resource registry + per-resource list filtering.
 *
 * Agents and skills are declared in kortix.yaml (`agents:`, `skills:` → a
 * folder holding SKILL.md), so their stable identity is:
 *   - agent  → its `name` (also what service_accounts.agent_name keys on);
 *   - skill  → its directory `slug` (derived from the SKILL.md path), which is
 *     stable even when the display name changes.
 *
 * `iam_resource_grants.resource_id` keys on exactly these ids. This module is the
 * one place that maps a ProjectConfigSummary → those ids, so the grant-validation
 * routes, the picker the UI renders, and the list-filter all agree on the key.
 */
import type { ProjectConfigSummary } from '../git/types';
import { filterAccessibleObjects, objectRuleFor, type ObjectRule } from '../../iam';
import type { Actor } from '../../iam/actor';
import {
  agentOfTree,
  CONFIG_TREE,
  type ConfigAccessFacts,
  configPrincipalKind,
  fileReadRefusal,
  generalAccessOf,
  generalAccessOn,
  generalReadsEveryTop,
  grantLevel,
  levelTreeOf,
  levelTreePath,
  loadConfigPrincipal,
  NO_CONFIG_WRITES,
  pathAccessSeedOf,
  pathAccessStartedClosed,
  pathLevel,
  pathLevelAtLeast,
  type PathFacts,
  type PathLevel,
  roleRuleReadsEveryTop,
  skillIdsOfTree,
  skillsFolderOf,
  treePath,
} from '../../iam/path-access';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { agentFilePath } from '../agent-files';
import { levelReadRules, servedConfigVolumeHead } from './config-volume-head';
import { loadProjectConfig } from '../git';
import { kortixSkillsBesides } from '../git/config';
import { type ManifestHealth, manifestHealthOf, manifestHealthWithout, withoutListedNames } from './manifest-health';
import { configReaderAt } from '../config-source';
import { isContentPath, levelOpensPath, type ConfigPathRules } from '../config-source/config-paths';
import type { ProjectFileEntry } from '../git/types';
import { canonicalTreePath, refreshMirror } from '../git/mirror';
import { withProjectGitAuth } from './git';
import { loadProjectRow } from './project-access';
import { declaredResourcesAt, headDeclaredResources, scopeDeclarations, type DeclaredResources } from './resource-config-at';
import { savedProjectConfig } from '../config-summary/service';
import { mapWithConcurrency } from '../../shared/map-with-concurrency';
import { ttlMemo } from '../../shared/ttl-memo';
import { errorMessage } from '../../shared/error-message';
import { logger } from '../../lib/logger';
import { isMyKortixAgentName } from '@kortix/shared';
import { AGENT_FILES_DIR, hasManifestImports, legacyAgentPromptFiles, MANIFEST_FILENAME, MANIFEST_IMPORTS_KEY, manifestCandidatePaths, validateManifest } from '@kortix/manifest-schema';

/**
 * Load a project's config WITH its repo file list: a registered skill's
 * description is read only when its SKILL.md is in that list. Every resource
 * path (the grant picker, the visibility denier) must go through this. A
 * workspace served from its config volume reads the volume head
 * (`configReaderAt`), and no git.
 */
export async function loadConfigWithFiles(
  row: Parameters<typeof withProjectGitAuth>[0] & { defaultBranch: string },
  opts: { forceRefresh?: boolean } = {},
): Promise<ProjectConfigSummary> {
  return (await loadHeadConfig(row, opts)).config;
}

/**
 * {@link loadConfigWithFiles}, with the version the config was read at: the
 * saved config summary's commit (or config volume version), or null for a
 * live read of the branch, whose commit the read does not name.
 */
async function loadHeadConfig(
  row: Parameters<typeof withProjectGitAuth>[0] & { defaultBranch: string },
  opts: { forceRefresh?: boolean },
): Promise<{ config: ProjectConfigSummary; at: string | null }> {
  // The saved config summary first: no credential, no git. It is served only
  // at the proven tip, so a forced refresh skips it and reads the branch.
  if (!opts.forceRefresh) {
    const saved = await savedProjectConfig(row);
    if (saved) return { config: saved.config, at: saved.sourceCommit };
  }
  // One store decision for every read below. Git resolves its credential
  // first, as before: a disconnected repository still throws here.
  const reader = await configReaderAt(row, row.defaultBranch, { gitAuth: 'eager' });
  // The mirror refreshes on a timer, so a resource committed seconds ago can
  // be missing from it. A caller about to answer "not found" asks for a fresh
  // read first (see the learnings entry "An action endpoint must refresh a
  // replicated mirror before returning 404"). The volume head is never stale.
  // The refresh takes the reader's credential: one resolve, as before P3.7.
  if (reader.gitProject && opts.forceRefresh) await refreshMirror(await reader.gitProject(), true);
  let files: ProjectFileEntry[] = [];
  try {
    files = await reader.listFiles();
  } catch {
    // Repo momentarily unreachable — fall back to manifest-only discovery.
  }
  return { config: await loadProjectConfig(row, files, row.defaultBranch, reader), at: null };
}

/**
 * How long a project's config (agents/skills) is reused by
 * {@link loadConfigWithFilesCached}.
 *
 * A commit's content is immutable, but this reads at the DEFAULT BRANCH, which
 * moves — so unlike `config-releases/agent-roster.ts` (memoized per commit),
 * this needs an actual TTL for freshness, not just a memory bound. 20s is short
 * enough that a just-pushed agent/skill shows up on the admin's next click, but
 * long enough to collapse the burst of near-simultaneous reads a many-project
 * enumeration (the IAM agent-identity picker) fires against the same handful of
 * frequently-open projects.
 */
export const CONFIG_WITH_FILES_TTL_MS = 20_000;

const configWithFilesMemo = ttlMemo({
  ttlMs: CONFIG_WITH_FILES_TTL_MS,
  keyFn: (row: Parameters<typeof withProjectGitAuth>[0] & { defaultBranch: string }) => row.projectId,
  loader: (row: Parameters<typeof withProjectGitAuth>[0] & { defaultBranch: string }) => loadConfigWithFiles(row),
  maxEntries: 5_000,
});

/**
 * Cached read path for {@link loadConfigWithFiles} — never forces a mirror
 * refresh (forceRefresh is a `loadConfigWithFiles` opt-in this wrapper doesn't
 * expose) and answers repeat callers within the TTL window without re-cloning
 * or re-listing the repo. Use this for a read that enumerates MANY projects per
 * request and can tolerate a config up to {@link CONFIG_WITH_FILES_TTL_MS} old
 * (e.g. the IAM agent-identity picker across an account's whole project list).
 * A caller that must see a just-pushed commit (a 404 the file might just have
 * fixed) keeps calling `loadConfigWithFiles` directly.
 */
export function loadConfigWithFilesCached(
  row: Parameters<typeof withProjectGitAuth>[0] & { defaultBranch: string },
): Promise<ProjectConfigSummary> {
  return configWithFilesMemo(row);
}

export interface ProjectResourceItem {
  /** Stable grant key — agent name / skill slug. */
  id: string;
  /** Display name (may differ from the slug for skills). */
  name: string;
  description: string | null;
}

export interface ProjectResources {
  agents: ProjectResourceItem[];
  skills: ProjectResourceItem[];
}

// `skills/<slug>/SKILL.md`, anywhere in the repository.
const SKILL_SLUG_RE = /(?:^|\/)skills\/(.+?)\/SKILL\.md$/;

/** Stable slug for a skill from its SKILL.md path; falls back to null. */
export function skillSlugFromPath(path: string): string | null {
  const m = SKILL_SLUG_RE.exec(path);
  return m ? m[1] : null;
}

/** Map a loaded project config → the grantable agent/skill resource ids. */
export function projectResourcesFromConfig(config: ProjectConfigSummary): ProjectResources {
  return {
    agents: (config.agents ?? []).map((a) => ({ id: a.name, name: a.name, description: a.description })),
    skills: (config.skills ?? []).map((s) => ({
      id: skillSlugFromPath(s.path) ?? s.name,
      name: s.name,
      description: s.description,
    })),
  };
}

/** Validate a (resourceType, resourceId) against what the project actually has. */
export function projectHasResource(
  config: ProjectConfigSummary,
  resourceType: 'agent' | 'skill',
  resourceId: string,
): boolean {
  const res = projectResourcesFromConfig(config);
  const set = resourceType === 'agent' ? res.agents : res.skills;
  return set.some((r) => r.id === resourceId);
}

/**
 * The request context every resource-access read carries: the request's own
 * actor (`loadProjectForUser`'s `actor`, from `actorOf`), the project, and
 * the project row the request loaded. The actor keeps how the request
 * authenticated: a service account bearer is a service account, not a
 * person. The row's flags decide whether the scope asks the Drive-style
 * level ({@link readAccessOf}), with no query when `path_access` is off.
 * `need: 'write'`: the scope gates a write (a file save, a merge, a write
 * by agent or skill name), and a config grant opens a path IAM closes only
 * at write or above; a read grant opens reads only. Without it, a read.
 * `access`: the caller's config facts, when the caller loaded them itself
 * (the Files tree, {@link configTreeLevels}): the scope asks no other.
 * `fileRead: false`: the route's read gate opened by the caller's level, not
 * by `project.file.read` (projects/lib/http-project-access.ts
 * `assertConfigRead`, Drive-style Access Plan A2.11). With `path_access` on,
 * the scope then applies whatever IAM lets the caller use, and a path is
 * hidden where the level is none: `/Config/skills` and `/Config` read only through
 * a config grant, and only a path a level opens (`levelOpensPath`: never a
 * file that is no config path, workspace content included).
 * `opens`: with `access.fileRead: false`, the rules of `levelOpensPath` when
 * the caller loaded them itself (the Files tree): the scope reads no other.
 */
export interface ResourceAccessContext {
  actor: Actor;
  projectId: string;
  row: Parameters<typeof withProjectGitAuth>[0] & { defaultBranch: string };
  need?: ScopeNeed;
  access?: ConfigAccessFacts;
  fileRead?: boolean;
  opens?: ConfigPathRules;
}

/** What a scope gates: a read (the default) or a write. */
type ScopeNeed = 'read' | 'write';

/** An agent's grant id is its name; a skill's is its directory slug, as the grant store keys them. */
export const skillId = (skill: { name: string; path: string }) => skillSlugFromPath(skill.path) ?? skill.name;

/**
 * Return a copy of the config with `agents`/`skills` narrowed to the ones the
 * user may access (per-resource scoping). Owner/admins/SAs see the full lists.
 * One memoized grant load per type — no N×authorize round-trips.
 */
export async function filterConfigResourcesForUser(
  config: ProjectConfigSummary,
  ctx: ResourceAccessContext,
): Promise<ProjectConfigSummary> {
  // `path_access` on: the by-name scope, where a config grant opens a name IAM closes (Drive-style Access Plan A4.1).
  if (resolveFeatureFlag(ctx.row.metadata, 'path_access')) {
    const hidden = await hiddenResourcesForRequest(ctx);
    if (!hidden) return config;
    const root = ctx.row.manifestPath ?? MANIFEST_FILENAME;
    const usableKortix = new Set(await filterAccessibleObjects(ctx.actor, ctx.projectId, 'skill', unregisteredKortixSkills(config)));
    const rootClosed = hidden.file(root);
    // Every key by name, no spread: a key added to the summary does not compile until it has its rule here.
    const seen: { [K in keyof Required<ProjectConfigSummary>]: ProjectConfigSummary[K] } = {
      is_kortix_repo: config.is_kortix_repo,
      signals: config.signals,
      agent_discovery: config.agent_discovery,
      builtin_agents: config.builtin_agents,
      // Server-side only: `GET detail` leaves it out.
      legacy_opencode_dir: config.legacy_opencode_dir,
      agents: (config.agents ?? []).filter((a) => !hidden.agent(a.name)).map((a) => (hidden.agentConfig(a.name) ? runnableOnly(a) : a)),
      skills: (config.skills ?? []).filter((s) => usableKortix.has(s.name) || !hidden.skill(skillId(s), s.path)),
      commands: (config.commands ?? []).filter((command) => !commandFiles(config, command, root).some(hidden.entry)),
      default_agent: defaultAgentSeen(config.default_agent, hidden),
      // The merged document holds every imported file's text: none of it goes to a caller some file is closed to.
      manifest: {},
      // The root manifest is a config file like any other. Only it declares `env` and `spaces`.
      manifest_raw: rootClosed ? null : config.manifest_raw,
      env: rootClosed ? { required: [], optional: [] } : config.env,
      spaces: rootClosed ? config.spaces?.map(spaceNameOnly) : config.spaces,
      manifest_health: rootClosed ? manifestHealthWithout('restricted') : healthSeen(config, root, hidden),
    };
    return seen;
  }
  const [agents, skills] = await Promise.all([
    filterAccessibleObjects(ctx.actor, ctx.projectId, 'agent', (config.agents ?? []).map((a) => a.name)),
    filterAccessibleObjects(ctx.actor, ctx.projectId, 'skill', (config.skills ?? []).map(skillId)),
  ]);
  const okAgents = new Set(agents);
  const okSkills = new Set(skills);
  return {
    ...config,
    agents: (config.agents ?? []).filter((a) => okAgents.has(a.name)),
    skills: (config.skills ?? []).filter((s) => okSkills.has(skillId(s))),
  };
}

/** The Kortix skills the workspace does not register: no file of it, so no level hides one. */
export function unregisteredKortixSkills(config: ProjectConfigSummary): string[] {
  const registered = Object.keys((config.manifest?.skills as Record<string, unknown> | undefined) ?? {});
  return kortixSkillsBesides(registered.map((name) => ({ name }))).map((s) => s.name);
}

/**
 * An agent the caller may run and whose file they do not read: what the
 * composer and a list need to start it. Never its grants, its program, or
 * where its prompt is.
 */
function runnableOnly(agent: ProjectConfigSummary['agents'][number]): ProjectConfigSummary['agents'][number] {
  const { scope: _scope, run: _run, ...rest } = agent;
  return { ...rest, path: '' };
}

/**
 * A space for a caller who does not read `kortix.yaml`: what the sidebar and
 * the space's page need to name it. Never its tabs (paths, links, text) or
 * its header: the page shows the default ones.
 */
function spaceNameOnly({ name, label, description, order }: NonNullable<ProjectConfigSummary['spaces']>[number]): NonNullable<ProjectConfigSummary['spaces']>[number] {
  return { name, label, description, order };
}

/** The workspace's default agent, or null when its name is hidden from the caller (`ReadScope.agent`). */
export function defaultAgentSeen(name: string | null, hidden: Pick<HiddenResources, 'agent'> | null): string | null {
  return name && hidden?.agent(name) ? null : name;
}

/** What is left of an import error for a caller some file is closed to: its text names files and quotes them. */
const IMPORT_ERROR_WITHHELD = 'An import of the manifest does not resolve. A workspace admin sees which file and why.';

/**
 * The manifest's health as far as the caller reads its files. The validator
 * reads the merged document, so an issue can quote any imported file. Kept: an
 * issue of a file they read, of an agent whose configuration they read (less
 * the names its text lists from other files), and
 * one that the root manifest's own text gives (they read the root). The counts
 * are those of the kept issues.
 */
function healthSeen(config: ProjectConfigSummary, root: string, hidden: ReadScope): ManifestHealth {
  const health = config.manifest_health;
  if (!health.path || health.issues.length === 0) return health;
  const closedFile = closedConfigFile(root, hidden);
  const own = validateManifest(config.manifest_raw ?? '').issues;
  const kept = health.issues.flatMap((issue) => {
    if (issue.file) return closedFile(issue.file) ? [] : [issue];
    const [section, name] = issue.path.split('.');
    if (section === 'agents' && name && !hidden.agentConfig(name)) return [{ ...issue, message: withoutListedNames(issue.message) }];
    // A syntax error's message ends with what the workspace runs until it is fixed.
    if (own.some(({ path, message }) => path === issue.path && issue.message.startsWith(message.trimEnd()))) return [issue];
    return issue.path === MANIFEST_IMPORTS_KEY ? [{ ...issue, message: IMPORT_ERROR_WITHHELD }] : [];
  });
  return manifestHealthOf(health.path, kept);
}

/** Whether `hidden` closes config file `path` to the caller: an agent's file by its agent, any other by its level. */
function closedConfigFile(root: string, hidden: Pick<ReadScope, 'agentConfig' | 'file'>): (path: string) => boolean {
  const closedAgent = closedAgentFile(root, hidden.agentConfig);
  return (path) => closedAgent(path) || hidden.file(path);
}

/**
 * A config file whose path is not known: it takes the level of `/Config`
 * itself, the lowest a file in it can have (a grant only adds access).
 */
const UNNAMED_CONFIG_FILE = '<unnamed>';

/**
 * The files a command's name, description and prompt are in: the one that
 * declares it (the root manifest `root`, or the imported file), and its
 * prompt file (`<declaring file>#commands.<name>` when it has none,
 * git/config.ts). A summary saved before it held the declaring file does not
 * say which file of a manifest with `imports:` that is.
 */
function commandFiles(config: ProjectConfigSummary, command: ProjectConfigSummary['commands'][number], root: string): string[] {
  const declaredIn = command.declared_in ?? (hasManifestImports(config.manifest) ? UNNAMED_CONFIG_FILE : root);
  return [declaredIn, command.path.replace(/#commands\..*$/, '')];
}

// ─── Visibility isolation: deny reading the FILES of scoped-out resources ────
// The list-filter above hides ungranted agents/skills from the config, but a
// member could still read the raw markdown via the file routes. This denier
// centralizes "which repo paths is this member scoped out of" so every read
// surface (file content/list/search + the Slack picker) filters consistently —
// the red-team's root-cause fix for route-by-route forgetting.

// The same canonical form the git reads use, so `.//x`, `x/` and `a//x` match `x`.
const trimPath = canonicalTreePath;

/**
 * Agent `name`'s own file, whatever its extension, or null for none. The
 * config summary names an agent with no file by its block in a manifest,
 * `<manifest>#agents.<name>` (`AgentSpec.path`): that pointer is no file.
 * Every other path is one, `#` included: git reads `agents/s#1.md`.
 */
function agentFile(name: string, path: string | null | undefined): string | null {
  const file = path ? trimPath(path) : '';
  return file && !isManifestPointer(file, name) ? file : null;
}

/** A YAML or TOML file name: the manifest part of an agent pointer. */
const MANIFEST_FILE_RE = /\.(?:ya?ml|toml)$/i;

/** `<a YAML or TOML file>#agents.<name>`: the config summary's pointer to the block of agent `name`. */
function isManifestPointer(file: string, name: string): boolean {
  const suffix = `#agents.${name}`;
  return file.endsWith(suffix) && MANIFEST_FILE_RE.test(file.slice(0, -suffix.length));
}

/** The tree folder of agent files (iam/path-access.ts `treePath`): one `<name>.yaml` or `.yml` per agent. */
const AGENTS_TREE = `${CONFIG_TREE.agents}/`;

/**
 * `path_access` on: whether repo path `path` belongs to an agent IAM closes
 * to the caller: its level tree path (`levelTreePath` for root manifest
 * `root`) is that agent's file `/Config/agents/<name>.yaml`. So are the agent file
 * itself and every path of the `agents` folder that names the agent
 * (`agents/<name>.md`, `agents/<name>/prompt.md`). The file name names the
 * agent, as the Files tree names it ({@link configTreeLevels}, Drive-style
 * Access Plan PR6a).
 */
function closedAgentFile(root: string, closedAgent: (name: string) => boolean): (path: string) => boolean {
  return (path) => {
    const tree = levelTreePath(path, root);
    return tree.startsWith(AGENTS_TREE) && closedAgent(tree.slice(AGENTS_TREE.length).replace(/\.ya?ml$/i, ''));
  };
}

export interface ResourceDenier {
  /** true = this repo path belongs to an agent/skill the member is scoped out of. */
  isDenied: (path: string) => boolean;
  /** true = an archive/listing rooted at `subtree` ('' = whole repo) would
   *  INCLUDE a denied file — used to refuse a zip that can't be stripped. */
  containsDenied: (subtree: string) => boolean;
  /** The denied path prefixes/files — for logging. */
  denied: string[];
}

/** The object rules of IAM the agent and skill scope applies to one request ({@link scopeRules}). */
interface ScopeRules {
  agent: ObjectRule;
  skill: ObjectRule;
  /**
   * `path_access` on and the config volume serves the workspace: the
   * caller's Drive-style config facts ({@link readAccessOf}). A path or a
   * name the rules close is hidden only while its level is none: a config
   * grant opens it. Absent: today's scope.
   */
  access?: ConfigAccessFacts;
  /** The request's need (`ResourceAccessContext.need`): with `access`, a write opens a hidden path only at write. */
  need?: ScopeNeed;
  /** A read the level opened (`access.fileRead: false`): the rules of the paths a level opens ({@link withLevelPaths}). */
  opens?: ConfigPathRules;
}

/**
 * IAM's agent and skill rules for this request (`objectRuleFor`), or null
 * when the scope does not apply: IAM lets the caller use every agent and
 * every skill (an owner, an admin, a service account, or a manager whom no
 * grant row leaves out), and no level leaves a path below read
 * ({@link levelScope}). The scope asks IAM's question and no other: an
 * agent with no grant row is closed to a member-tier caller because IAM
 * closes it, in a workspace with grant rows or none. A request the scope does
 * not apply to loads no config and reads no version.
 */
async function scopeRules(ctx: ResourceAccessContext): Promise<ScopeRules | null> {
  const [agent, skill] = await Promise.all([
    objectRuleFor(ctx.actor, ctx.projectId, 'agent'),
    objectRuleFor(ctx.actor, ctx.projectId, 'skill'),
  ]);
  if (agent.everyUsable && skill.everyUsable) return levelScope(ctx, agent, skill);
  // Flag off: no further await, so the scope answers on the same turn as before.
  if (!resolveFeatureFlag(ctx.row.metadata, 'path_access')) return { agent, skill };
  const access = ctx.access ?? (await readAccessOf(ctx));
  return access ? withLevelPaths(ctx, { agent, skill, access, need: ctx.need ?? 'read' }) : { agent, skill };
}

/**
 * `rules` with the rules of the paths a level opens (`levelOpensPath`), for a
 * read the level opened (`access.fileRead: false`): the served manifest's,
 * read once (`levelReadRules`: one indexed read and the manifest), or the
 * caller's own (`ctx.opens`). `rules` itself for any other read and for a
 * write, with no query.
 */
async function withLevelPaths(ctx: ResourceAccessContext, rules: ScopeRules): Promise<ScopeRules> {
  if (rules.need === 'write' || rules.access?.fileRead !== false) return rules;
  return { ...rules, opens: ctx.opens ?? (await levelReadRules(ctx.row)) };
}

/**
 * The scope of a caller IAM lets use every agent and every skill, with
 * `path_access` on: the levels', where they leave a config path below read.
 * - A caller whose role rule leaves a top folder below read
 *   (`roleRuleReadsEveryTop`: a read the level opened, `fileRead: false`,
 *   A2.11): its reads take its levels, as a member's do.
 * - An agent of a seeded workspace (Q5, Drive-style Access Plan design §1:
 *   a seeded agent's level is its config grants, never its live rule) whose
 *   grants leave a config path below read ({@link seededGrantsDecide}). Its
 *   reads take those grants only, as the Files tree does
 *   (projects/config-tree.ts), whatever its `kortix_permissions` add since
 *   the seed (T10).
 * - With stored general access (A2.12, `generalAccessOn`: the row, no
 *   query), a person or a borrowed session whose general access leaves a
 *   top folder below read (`generalReadsEveryTop`: a manager whose role row
 *   a person who manages the path lowered), or whose read the level opened
 *   (`fileRead: false`: only a path a level opens, PR5c): its reads take
 *   its levels.
 * An owner, an admin or a manager reads every top folder by the rule, so no
 * scope applies to them today. A write keeps today's scope: the write
 * decision of `applyConfigChange` asks the levels. Null with no query while
 * `path_access` is off, or for a write.
 */
async function levelScope(ctx: ResourceAccessContext, agent: ObjectRule, skill: ObjectRule): Promise<ScopeRules | null> {
  const need = ctx.need ?? 'read';
  if (need === 'write' || !resolveFeatureFlag(ctx.row.metadata, 'path_access')) return null;
  if (generalAccessOn(ctx.row.metadata) && configPrincipalKind(ctx.actor.credential, null) !== 'agent') {
    const access = ctx.access ?? (await readAccessOf(ctx));
    // PR5c's content rule first: a read the level opened (no `project.file.read`) always takes the scope, which opens
    // only a path a level opens (`levelOpensPath`, the served manifest's rules); then the general rows decide.
    if (access && generalAccessOf(access)) {
      return access.fileRead === false || !generalReadsEveryTop(access) ? withLevelPaths(ctx, { agent, skill, access, need }) : null;
    }
  }
  if (!roleRuleReadsEveryTop(ctx.fileRead ?? ctx.access?.fileRead ?? true, ctx.row.manifestPath ?? MANIFEST_FILENAME)) {
    const access = ctx.access ?? (await readAccessOf(ctx));
    return access ? withLevelPaths(ctx, { agent, skill, access, need }) : null;
  }
  if (pathAccessSeedOf(ctx.row.metadata) === null) return null;
  if (configPrincipalKind(ctx.actor.credential, null) !== 'agent') return null;
  const access = ctx.access ?? (await readAccessOf(ctx));
  return seededGrantsDecide(access) ? { agent, skill, access, need } : null;
}

/**
 * Whether `access` is an agent of a seeded workspace whose config grants
 * leave a top folder of the config tree (`/Config/agents`, `/Config/skills`, `/Config`)
 * below read: its reads take its grants only, and some config path is
 * denied. A grant covers every path below it, so an agent with a grant on
 * each top folder reads every path, and nothing is denied.
 */
function seededGrantsDecide(access: ConfigAccessFacts | null | undefined): access is ConfigAccessFacts {
  return access?.kind === 'agent' && access.seeded === true && Object.values(CONFIG_TREE).some((top) => grantLevel(access.grants, top) === 'none');
}

/**
 * Whether `access` is a person's or a borrowed session's with stored general
 * access (A2.12) that leaves a top folder of the config tree below read
 * (`generalReadsEveryTop`): its reads take its levels, as a seeded agent's
 * do, whatever IAM's `project.file.read` let it open.
 */
function generalDecides(access: ConfigAccessFacts | null | undefined): access is ConfigAccessFacts {
  return !!access && generalAccessOf(access) !== undefined && !generalReadsEveryTop(access);
}

/** Whether the levels alone decide a read of the config, whatever IAM lets the caller use: one of the three cases of {@link levelScope}. */
function levelsDecideReads(access: ConfigAccessFacts | null | undefined, need: ScopeNeed | undefined): boolean {
  return need !== 'write' && (access?.fileRead === false || seededGrantsDecide(access) || generalDecides(access));
}

/**
 * The caller's Drive-style config facts for a read (Drive-style Access Plan
 * A4.1), asked only when the scope applies and `path_access` is on (the
 * request's row, no query; {@link scopeRules} asks it): with the config
 * volume serving the workspace (one indexed read), the principal and the config grants that reach it
 * (`loadConfigPrincipal`, one read), and whether the workspace was seeded
 * (the row, no query: a seeded agent reads by its grants only, Q5). Null
 * otherwise, and the scope is today's. The read decides by
 * `project.file.read` only where the route's gate says the level opened it
 * (`ctx.fileRead: false`, A2.11): every other reader of the scope asked its
 * own read right first (`ConfigAccessFacts.fileRead` absent). A read the
 * level opened takes its facts without the volume check: it never falls
 * back to today's scope.
 */
async function readAccessOf(ctx: ResourceAccessContext): Promise<ConfigAccessFacts | null> {
  const levelOpened = ctx.fileRead === false;
  if (!levelOpened && !(await servedConfigVolumeHead(ctx.row))) return null;
  return {
    // Stored general access (A2.12): a person's general rows stand for the rule (the row, no query).
    ...(await loadConfigPrincipal(ctx.actor, ctx.projectId, { general: generalAccessOn(ctx.row.metadata) })),
    root: ctx.row.manifestPath ?? MANIFEST_FILENAME,
    seeded: pathAccessSeedOf(ctx.row.metadata) !== null,
    ...(levelOpened ? { fileRead: false } : {}),
    ...(resolveFeatureFlag(ctx.row.metadata, 'config_one_tree') ? { oneTree: true } : {}),
  };
}

/**
 * The denier of `declared` under `rules`: the files of every declared agent
 * and skill IAM closes to the caller, but those a config grant opens. With
 * `path_access` on, also every agent file whose agent IAM closes
 * ({@link buildResourceDenier} `closedAgent`), for a read only: a write of
 * an agent file keeps the rule of `path_access` off (A2.2 parity: a role
 * with `project.agent.write` writes `agents/<name>.yaml`, as it writes the
 * agent's block in the root manifest), and the write check decides it.
 */
function deniedBy(declared: DeclaredResources, rules: ScopeRules): ResourceDenier | null {
  return buildResourceDenier(declared, ...scopeInputs(declared, rules));
}

/** What {@link buildResourceDenier} takes of `declared` under `rules`: the usable agents, the usable skills and the Drive-style terms. */
function scopeInputs(declared: DeclaredResources, rules: ScopeRules): [Set<string>, Set<string>, ScopeTerms] {
  const okAgents = new Set((declared.agents ?? []).map((a) => a.name).filter((name) => rules.agent.usable(name)));
  const okSkills = new Set((declared.skills ?? []).map(skillId).filter((slug) => rules.skill.usable(slug)));
  const closedAgent = rules.access && rules.need !== 'write' && !rules.agent.everyUsable ? (name: string) => !rules.agent.usable(name) : undefined;
  return [okAgents, okSkills, { access: rules.access, closedAgent, need: rules.need, ...(rules.opens ? { opens: rules.opens } : {}) }];
}

/**
 * Build a denier from an already-loaded config and the caller's object rules.
 * Returns null when nothing is denied (IAM lets the caller use every declared
 * agent and skill) so callers can skip filtering entirely.
 */
export async function denierFromConfig(
  config: DeclaredResources,
  ctx: ResourceAccessContext,
): Promise<ResourceDenier | null> {
  const rules = await scopeRules(ctx);
  return rules ? deniedBy(config, rules) : null;
}

/**
 * The agents and skills whose files `paths` are, by `declared` (each config
 * a change reads: its base and the config it makes), with the files
 * {@link buildResourceDenier} hides: an agent's own prompt file and its
 * legacy prompt files, a skill's whole folder. With `root` (the root
 * manifest's path, `path_access` on), also the agent of each written agent
 * file `/Config/agents/<name>.yaml`, declared or not, as the read scope hides it
 * ({@link closedAgentFile}). A held suggestion stores them (held-changes.ts):
 * a reader whose scope closes one of them does not read it. A path that is a
 * folder counts with what is in it (a folder a change gives an agent, AD39).
 */
export function resourcesWritten(declared: readonly DeclaredResources[], paths: readonly string[], root?: string): { agents: string[]; skills: string[] } {
  const written = paths.map(trimPath);
  const agents = new Set<string>();
  const skills = new Set<string>();
  if (root !== undefined) {
    for (const path of written) {
      // Only an agent file names an agent: `agents/notes.md` is in /Config/agents too (AD81), and names none.
      const agent = agentOfTree(treePath(path, root));
      if (agent !== null) agents.add(agent);
    }
  }
  for (const config of declared) {
    for (const a of config.agents ?? []) {
      const files = [a.path, ...legacyAgentPromptFiles(a.name, config.opencodeDir)].map((path) => agentFile(a.name, path)).filter((file): file is string => !!file);
      if (written.some((path) => files.some((file) => file === path || file.startsWith(`${path}/`)))) agents.add(a.name);
    }
    for (const s of config.skills ?? []) {
      const trimmed = trimPath(s.path);
      const dir = trimmed.slice(0, trimmed.lastIndexOf('/') + 1);
      if (dir && written.some((path) => path === dir.slice(0, -1) || path.startsWith(dir) || dir.startsWith(`${path}/`))) skills.add(skillId(s));
    }
  }
  return { agents: [...agents].sort(), skills: [...skills].sort() };
}

/**
 * PURE — the path-matching core, split out so it's unit-testable without the DB/
 * engine. Given the member's ACCESSIBLE agent names / skill slugs, returns the
 * denier that blocks the files of everything NOT accessible. Returns null when
 * nothing is denied. Skill dirs are matched with a trailing-slash prefix so a
 * sibling whose slug merely prefixes a denied one (`lead-research-v2`) is safe.
 *
 * With `access` (`path_access` on, Drive-style Access Plan A4.1), a path is
 * denied where its level is none (`pathLevel`): a config grant that reaches
 * the caller opens a denied file, or a whole denied skill folder (a grant on
 * it or above it). A grant on one file of a denied skill folder opens that
 * file; the folder's archive stays refused. With `access` and `closedAgent`
 * (IAM closes that agent name to the caller), every agent file
 * `/Config/agents/<name>.yaml` of a closed name is hidden too, declared or not, as
 * the Files tree hides it ({@link configTreeLevels}): today a split agent's own
 * file stays readable. An archive is refused where it holds the file of a
 * declared one (`agents/<name>.yaml` or `.yml` beside the root). A skill
 * declared outside `skills/` takes the level of `/Config/skills/<slug>` for its
 * files, as its name does ({@link hiddenResourcesForRequest}). With `need:
 * 'write'`, a grant opens a hidden path only at write or above.
 */
export function buildResourceDenier(
  config: DeclaredResources,
  okAgent: Set<string>,
  okSkill: Set<string>,
  terms: ScopeTerms = {},
): ResourceDenier | null {
  const { access, need } = terms;
  const { deniedExact, deniedPrefixes, agentFileClosed, hides, levelPath } = scopeFactsOf(config, okAgent, okSkill, terms);
  // The levels deny what they leave at none, whatever IAM closes: a seeded agent's read (Q5, {@link levelScope}), and a
  // read the level opened (A2.11, `fileRead: false`: `/Config/skills` and `/Config` only through a grant).
  const levelOpened = need !== 'write' && access?.fileRead === false;
  const levelsDecide = levelsDecideReads(access, need);
  if (!levelsDecide && deniedExact.size === 0 && deniedPrefixes.length === 0 && !agentFileClosed) return null;
  const scoped = scopeTest(hides, { access, need, levelPath });
  // A read the level opened: only a path a level opens (`levelOpensPath`). Every other path of the config volume
  // (`docs/open.md`, workspace content) is `/Project`'s, and no config grant opens it. That rule comes first; stored
  // general access (A2.12) decides after it. Its level does not close workspace content (`memory/`, `apps/<name>/`,
  // or a folder that holds only content): a read IAM opened reads it, as `/Project` follows repository access
  // ({@link GENERAL_LEAVES_TO_IAM}). The scope's hidden test comes first: a closed agent's prompt or a closed
  // skill's folder declared there stays hidden ({@link SCOPE_HIDES_BEFORE_CONTENT}).
  const opens: ConfigPathRules = { ...(terms.opens ?? { manifestPath: access?.root ?? null }), ...(access?.oneTree ? { oneTree: true } : {}) };
  const general = !!access && generalAccessOf(access) !== undefined;
  const isDenied = levelOpened
    ? (path: string) => !levelOpensPath(path, opens) || scoped(path)
    : general
      ? (path: string) => scoped(path) && ((SCOPE_HIDES_BEFORE_CONTENT && hides(path)) || !leftToIam(path, opens))
      : scoped;
  // A denied file, or skill folder, that a config grant opens is denied no more.
  const exact = access ? [...deniedExact].filter((file) => isDenied(file)) : [...deniedExact];
  const prefixes = access ? deniedPrefixes.filter((pre) => isDenied(pre.slice(0, -1))) : deniedPrefixes;
  if (!levelsDecide && exact.length === 0 && prefixes.length === 0 && !agentFileClosed) return null;
  const agentFolder = access ? agentFilePath(access.root, 'x').replace(/\/[^/]*$/, '') : '';
  // `path_access` on, with a closed agent name: the agent folder beside the root, and the `agents` config folder (an
  // agent's prompt, `agents/<name>.md`, takes its agent's level). Any file in either may be a closed agent's, declared or
  // not (an undeclared one is never listed here), so an archive that holds either is refused.
  const agentFolders = access && agentFileClosed ? [...new Set([agentFolder, AGENT_FILES_DIR])] : [];
  // The levels decide: the folders whose paths take another top folder's level than the folder above them (the
  // agents folders take `/Config/agents`, the skills folders `/Config/skills`). An archive that holds one it cannot read is refused.
  const grantFolders = levelsDecide && access ? [...new Set([agentFolder, AGENT_FILES_DIR, skillsFolderOf(access.root), 'skills'])] : [];
  const containsDenied = (subtree: string) => {
    const root = trimPath(subtree || '');
    if (!root) return true; // whole-repo archive always includes the denied files
    if (agentFolders.some((folder) => root === folder || folder.startsWith(`${root}/`))) return true;
    if (grantFolders.some((folder) => (root === folder || folder.startsWith(`${root}/`)) && isDenied(folder))) return true;
    if (isDenied(root)) return true; // the subtree root itself is/under a denied resource
    const under = root + '/';
    for (const d of exact) if (d.startsWith(under)) return true;
    for (const pre of prefixes) if (pre.startsWith(under)) return true;
    return false;
  };
  return { isDenied, containsDenied, denied: [...exact, ...prefixes] };
}

/** Whether `path` is workspace content (`isContentPath`), or a folder whose every path is (`memory`, `apps/<name>`; one tree: `memory` only). */
function holdsOnlyContent(path: string, rules: Pick<ConfigPathRules, 'oneTree'> = {}): boolean {
  return isContentPath(path, rules) || isContentPath(`${path}/child`, rules);
}

/**
 * Design question (Drive-style Access Plan A2.12 merged with A4.5, PR5c):
 * which paths stored general access leaves to IAM on a read IAM opened
 * (`project.file.read` held). `content` (fail closed): only workspace
 * content (`memory/`, `apps/<name>/`), known by its name; every other path
 * of the config volume, `docs/open.md` included, takes the general level of
 * its tree path. `non-config`: every path a level does not open
 * (`levelOpensPath` by name alone, which does not know a file the manifest
 * references, so it could hand a config file to IAM). A read the level
 * opened (no `project.file.read`) takes PR5c's rule first either way.
 * Decision AD47 records `content`.
 */
export const GENERAL_LEAVES_TO_IAM: 'content' | 'non-config' = 'content';

/**
 * Strix review 3 of PR6f: with stored general access, the scope's hidden test
 * (`hides`: the files of an agent or a skill IAM closes to the caller) runs
 * before the content exemption ({@link leftToIam}). A valid declaration can
 * name workspace content: after the switch, a config change that writes only
 * the manifest may point an agent's `prompt_file` at `memory/<x>.md` or
 * `apps/<slug>/<x>.md`, or a skill at a folder there (the change path refuses
 * only a write of a content path; the switch refuses such a prompt declared
 * before it). Such a file is hidden from a reader IAM closes it to, unless a
 * config grant opens it, as it is outside content; a path the scope does not
 * hide follows IAM (fail closed).
 */
export const SCOPE_HIDES_BEFORE_CONTENT = true;

/** Whether stored general access leaves `path` to IAM ({@link GENERAL_LEAVES_TO_IAM}). */
function leftToIam(path: string, opens: ConfigPathRules): boolean {
  return GENERAL_LEAVES_TO_IAM === 'content' ? holdsOnlyContent(trimPath(path), opens) : !levelOpensPath(path, opens);
}

/** What a scope hides of a config ({@link scopeFactsOf}), before any grant. */
interface ScopeFacts {
  /** The files of the closed agents (and, with `path_access` on, the agent files of closed names the config declares). */
  deniedExact: Set<string>;
  /** The folders of the closed skills, each with a trailing slash. */
  deniedPrefixes: string[];
  /** `path_access` on, with a closed agent name: whether a path is the agent file of a closed name. */
  agentFileClosed: ((path: string) => boolean) | null;
  /** Whether the scope hides `path`: one of the above. */
  hides: (path: string) => boolean;
  /** With `access`: the config path a level is asked at, for a path the scope hides. */
  levelPath: ((path: string) => string) | undefined;
}

/**
 * The facts of the scope of `config` for a caller who may use the agents
 * `okAgent` and the skills `okSkill` ({@link buildResourceDenier}): what it
 * hides before any grant opens a path. PURE.
 */
function scopeFactsOf(config: DeclaredResources, okAgent: Set<string>, okSkill: Set<string>, terms: ScopeTerms): ScopeFacts {
  const { access, closedAgent } = terms;
  // Denied agents → block their own prompt file (`prompt_file`), and every
  // file a legacy OpenCode folder can hold their prompt in
  // (`legacyAgentPromptFiles`), whether the conversion read it or not. The
  // block of an agent stays in the shared manifest, which stays readable.
  const deniedExact = new Set<string>();
  // With `access`: a denied agent's prompt file takes the level of its agent's file (`agents/<name>.yaml`), where
  // ever it is (`prompt_file`, a legacy OpenCode folder): a grant that opens the agent opens its prompt, and a
  // `/Config` grant opens neither.
  const agentLevelFile = new Map<string, string>();
  for (const a of config.agents ?? []) {
    if (okAgent.has(a.name)) continue;
    for (const path of [a.path, ...legacyAgentPromptFiles(a.name, config.opencodeDir)]) {
      const file = agentFile(a.name, path);
      if (!file) continue;
      deniedExact.add(file);
      if (access) agentLevelFile.set(file, agentFilePath(access.root, a.name));
    }
  }
  // Denied skills → block the whole skill directory (SKILL.md + references/…).
  const deniedPrefixes: string[] = [];
  // A denied skill folder outside `skills/` → the folder `skills/<slug>/` its level is asked at.
  const skillLevelFolder = new Map<string, string>();
  for (const s of config.skills ?? []) {
    if (!okSkill.has(skillId(s))) {
      const trimmed = trimPath(s.path);
      const dir = trimmed.slice(0, trimmed.lastIndexOf('/') + 1); // ".../skills/<slug>/"
      if (dir) deniedPrefixes.push(dir);
      const named = `skills/${skillId(s)}/`;
      if (dir && dir !== named) skillLevelFolder.set(dir, named);
    }
  }

  // `path_access` on: the agent files of closed names. A declared agent's file (`agents/<name>.yaml`
  // or `.yml` beside the root, where the switch's split put it) is listed, so an archive refuses it.
  const agentFileClosed = access && closedAgent ? closedAgentFile(access.root, closedAgent) : null;
  if (access && agentFileClosed) {
    for (const a of config.agents ?? []) {
      const file = agentFilePath(access.root, a.name);
      for (const named of [file, file.replace(/\.yaml$/, '.yml')]) if (agentFileClosed(named)) deniedExact.add(named);
    }
  }

  const hides = (path: string) => {
    const p = trimPath(path);
    if (deniedExact.has(p) || agentFileClosed?.(p)) return true;
    return deniedPrefixes.some((pre) => p === pre.slice(0, -1) || p.startsWith(pre));
  };
  // The path a level is asked at: a denied agent's prompt file at its agent's file; a denied skill's file outside
  // `skills/` at its `skills/<slug>/` path.
  const levelPath =
    access && (skillLevelFolder.size > 0 || agentLevelFile.size > 0)
      ? (p: string) => {
          const agentAt = agentLevelFile.get(p);
          if (agentAt) return agentAt;
          for (const [dir, named] of skillLevelFolder) {
            if (p === dir.slice(0, -1)) return named.slice(0, -1);
            if (p.startsWith(dir)) return named + p.slice(dir.length);
          }
          return p;
        }
      : undefined;
  return { deniedExact, deniedPrefixes, agentFileClosed, hides, levelPath };
}

/** The Drive-style terms of a scope ({@link buildResourceDenier}): all absent while `path_access` is off. */
interface ScopeTerms {
  /** The caller's config principal and grants ({@link readAccessOf}). */
  access?: ConfigAccessFacts;
  /** With `access`: IAM closes this agent name to the caller, and its agent file is hidden. */
  closedAgent?: (name: string) => boolean;
  /** With `access`: a write needs a grant at write or above to open a hidden path. Default: a read. */
  need?: ScopeNeed;
  /** With `access`: the config path a level is asked at, for a path the scope hides. Default: the path. */
  levelPath?: (path: string) => string;
  /** A read the level opened (`access.fileRead: false`): the rules of `levelOpensPath`. Default: the paths by name alone. */
  opens?: ConfigPathRules;
}

/**
 * The level of a scope: `pathLevel` (iam/path-access.ts) of the config with
 * the scope's fact `hides` and the write actions `writes` (default: none).
 * With `access` (`path_access` on), the Drive-style level answers: a config
 * grant opens a path the scope hides, at its own level, asked at
 * `levelPath`. The path is canonical first (`skills//x`, `skills/./x` and
 * `skills/x/` are `skills/x`), for the scope and the grants alike.
 */
function scopeLevel(
  hides: (path: string) => boolean,
  terms: Pick<ScopeTerms, 'access' | 'levelPath'> = {},
): (path: string, writes?: ReadonlySet<string>) => { level: PathLevel; hidden: boolean } {
  const { access, levelPath } = terms;
  return (path, writes = NO_CONFIG_WRITES) => {
    const p = trimPath(path);
    const hidden = hides(p);
    const at = hidden && levelPath ? levelPath(p) : p;
    const facts: PathFacts = { config: { writes, hidden: () => hidden, ...(access ? { access } : {}) } };
    return { level: pathLevel(facts, 'config', at), hidden };
  };
}

/**
 * The test of a scope ({@link scopeLevel}, no write action): a path is
 * denied where its level is none, or, for a write (`need: 'write'`), where
 * the scope hides it and its level is below write.
 */
function scopeTest(hides: (path: string) => boolean, terms: Pick<ScopeTerms, 'access' | 'need' | 'levelPath'> = {}): (path: string) => boolean {
  const levelOf = scopeLevel(hides, terms);
  return (path) => {
    const { level, hidden } = levelOf(path);
    return terms.need === 'write' ? hidden && !pathLevelAtLeast(level, 'write') : level === 'none';
  };
}

/**
 * The denier of a read scope: `hides` is the scope's fact ({@link scopeTest}).
 * `containsDenied` answers a subtree (an archive, a listing) from the scope
 * itself, as `pathLevel` answers one path.
 */
function scopeDenier(hides: (path: string) => boolean, containsDenied: (subtree: string) => boolean, denied: string[]): ResourceDenier {
  return { isDenied: scopeTest(hides), containsDenied, denied };
}

/**
 * The denier when the scope applies to the caller and a config the decision
 * needs cannot decide it: every path is denied (fail closed) but a manifest
 * file at the repository root. That file is config, not an agent's or a
 * skill's file, and a scoped manager reads it to fix the manifest that broke
 * the scope. A read answers as for a missing file, a listing holds the
 * manifest alone, and an archive is refused, so the answer says no more than
 * the answer for a denied path. A manifest path below the root is denied too:
 * a skill folder can hold it.
 */
export function failClosedDenier(manifestPath: string | null): ResourceDenier {
  const yaml = manifestCandidatePaths(manifestPath);
  const readable = new Set([...yaml, yaml[0]!.replace(/\.ya?ml$/i, '.toml')].map(trimPath).filter((path) => !path.includes('/')));
  return scopeDenier(
    (path) => !readable.has(trimPath(path)),
    (subtree) => !readable.has(trimPath(subtree || '')),
    [],
  );
}

/**
 * The fail-closed denier of a read the level opened (`fileRead: false`,
 * A2.11): no path, the root manifest included. That caller does not read
 * `/Config` by the rule, so the manifest {@link failClosedDenier} leaves
 * readable stays hidden too.
 */
const DENY_EVERY_PATH: ResourceDenier = { isDenied: () => true, containsDenied: () => true, denied: [] };

/** The one warn line of a fail-closed answer: `read` names the config read that failed. */
function logFailClosed(ctx: Pick<ResourceAccessContext, 'projectId'>, read: string, err: unknown): void {
  logger.warn(`[resource-denier] ${read} could not be read; hiding every agent and skill file`, {
    projectId: ctx.projectId,
    error: errorMessage(err),
  });
}

/**
 * The file denier of a head config the caller already loaded (`GET detail`):
 * the files of what IAM closes to the caller ({@link scopeRules}), or
 * {@link failClosedDenier} when the scope applies and the config cannot
 * decide it (`headDeclaredResources` throws). The same rule as every file
 * route.
 */
export async function headFileDenier(config: ProjectConfigSummary, ctx: ResourceAccessContext, manifestPath: string | null): Promise<ResourceDenier | null> {
  const rules = await scopeRules(ctx);
  if (!rules) return null;
  let declared: DeclaredResources;
  try {
    declared = headDeclaredResources(config);
  } catch (err) {
    logFailClosed(ctx, 'the head config', err);
    return failClosedDenier(manifestPath);
  }
  return deniedBy(declared, rules);
}

/**
 * After {@link scopeRules}: the resources the head config declares, and the
 * version it was read at (`at`, null when unknown), or null when the head
 * config cannot be read or cannot decide the scope (`headDeclaredResources`
 * throws). The head config is the saved config summary when one may be
 * served (`loadConfigWithFiles`), and a live read only without one or with
 * `forceRefresh`. The null answer logs its one warn line here, and the caller
 * fails closed.
 */
async function headScope(ctx: ResourceAccessContext, opts: { forceRefresh?: boolean } = {}): Promise<{ declared: DeclaredResources; at: string | null } | null> {
  try {
    const head = await loadHeadConfig(ctx.row, opts);
    return { declared: headDeclaredResources(head.config), at: head.at };
  } catch (err) {
    logFailClosed(ctx, 'the head config', err);
    return null;
  }
}

/** The agents and skills a caller is scoped out of, by id: an agent by name, a skill by its slug. */
export interface HiddenResources {
  agent: (name: string) => boolean;
  /**
   * `file`: the skill's `SKILL.md`, for an answer that says what it holds. A
   * skill may be registered at a folder outside `skills/`
   * (`pdf: vendor/pdf`), whose files take that folder's level.
   */
  skill: (slug: string, file?: string) => boolean;
}

/**
 * What a read by name leaves out. `agent` and `skill` hide a name: the read
 * answers as for an undeclared one. The other tests hide what a name holds,
 * where the levels decide the read ({@link levelsDecideReads}); without
 * `path_access` they hide nothing more.
 */
export interface ReadScope extends HiddenResources {
  /**
   * The caller may not read what agent `name`'s file says: its name is
   * hidden, or it is an agent they may run whose file is at level none. That
   * one stays listed, so they can start it (AD55).
   */
  agentConfig: (name: string) => boolean;
  /** A config file (the root manifest) at level none. */
  file: (path: string) => boolean;
  /**
   * An entry of the config's lists (a command, a tool) whose file is at level
   * none. In a workspace switched on later, a caller whose role never read
   * config files keeps the names it lists today (AD11, AD38); one whose role
   * did is at none because a person took the access away, and loses them.
   */
  entry: (path: string) => boolean;
}

/**
 * The agents and skills hidden from the caller, by id, for a route that reads
 * by agent or skill name instead of a path: the ones IAM closes to the caller
 * ({@link scopeRules}), declared or not. The route answers for one as for an
 * undeclared one. IAM decides by the id alone, so no config is read and the
 * answer never fails closed: an agent IAM opens to every member (My Kortix)
 * stays readable while the config cannot decide the file scope. A route that
 * writes by name uses {@link hiddenResourcesForWrite}. Null when the scope
 * does not apply to the caller. With `path_access` on, a config grant that
 * reaches the caller opens a name IAM closes: one on its agent file, its
 * skill folder, or a folder above either. A route that answers what an
 * agent's file or a skill says asks `unread` ({@link ReadScope}).
 */
export async function hiddenResourcesForRequest(ctx: ResourceAccessContext): Promise<ReadScope | null> {
  const rules = await scopeRules(ctx);
  if (!rules) return null;
  const { access } = rules;
  if (!access) {
    const agent = (name: string) => !rules.agent.usable(name);
    return { agent, skill: (slug) => !rules.skill.usable(slug), agentConfig: agent, file: () => false, entry: () => false };
  }
  // `path_access` on: a name IAM closes stays hidden while its level is none, its agent file's
  // (`/Config/agents/<name>.yaml`) or its skill folder's (`/Config/skills/<slug>`): a config grant opens it.
  const closed = scopeTest(() => true, { access, need: rules.need });
  const agent = (name: string) => !rules.agent.usable(name) && closed(agentFilePath(access.root, name));
  // Where the levels alone decide a read, what IAM lets the caller use is read by its level too, as in the Files tree.
  const file = levelsDecideReads(access, rules.need) ? scopeTest(() => false, { access, need: rules.need }) : () => false;
  const entry = pathAccessStartedClosed(ctx.row.metadata) || (await roleReadsFiles(ctx, access, rules.need)) ? file : () => false;
  return {
    agent,
    // The files of a skill IAM closes take the level of `/Config/skills/<slug>`, wherever they are (`levelPath`, scopeFactsOf).
    skill: (slug, file) => (rules.skill.usable(slug) ? entry(`skills/${slug}`) || (file !== undefined && entry(file)) : closed(`skills/${slug}`)),
    agentConfig: (name) => (rules.agent.usable(name) ? file(agentFilePath(access.root, name)) : agent(name)),
    file,
    entry,
  };
}

/** Whether the caller's role or grant reads config files (`project.file.read`), whatever their level: asked only where the levels decide the read. */
async function roleReadsFiles(ctx: ResourceAccessContext, access: ConfigAccessFacts, need: ScopeNeed | undefined): Promise<boolean> {
  if (!levelsDecideReads(access, need) || access.fileRead === false) return false;
  return (await fileReadRefusal(ctx.actor, ctx.projectId)) === null;
}

/** What `actor` may not read of the config, for an answer that says something of it without reading a file ({@link unreadConfigOf}). */
export interface UnreadConfig {
  /** An agent whose file they do not read: what it is given stays out of the answer. */
  agent: (name: string) => boolean;
  /** A skill whose folder is hidden from them, by its slug, and its `SKILL.md` ({@link HiddenResources.skill}). */
  skill: (slug: string, file?: string) => boolean;
  /** A config file they do not read (the root manifest, an agent's file, an imported one). */
  file: (path: string) => boolean;
}

/**
 * What `actor` may not read of the config of `projectId`. `loaded`: the
 * project row the request holds. Null: nothing is hidden, with no query past
 * the row while `path_access` is off.
 */
export async function unreadConfigOf(actor: Actor, projectId: string, loaded?: ResourceAccessContext['row']): Promise<UnreadConfig | null> {
  const row = loaded ?? (await loadProjectRow(projectId));
  if (!row || !resolveFeatureFlag(row.metadata, 'path_access')) return null;
  const scope = await hiddenResourcesForRequest({ actor, projectId, row });
  if (!scope) return null;
  return {
    agent: (name) => !isMyKortixAgentName(name) && scope.agentConfig(name),
    skill: scope.skill,
    file: closedConfigFile(row.manifestPath ?? MANIFEST_FILENAME, scope),
  };
}

/** The agents of {@link unreadConfigOf} alone, for a view of what agents are given (the connector views, the secrets list). */
export async function unreadAgentConfigs(actor: Actor, projectId: string, loaded?: ResourceAccessContext['row']): Promise<UnreadConfig['agent'] | null> {
  return (await unreadConfigOf(actor, projectId, loaded))?.agent ?? null;
}

/**
 * The agents and skills hidden from the caller, by id, for a route that
 * writes by name: the ones IAM closes to the caller that the head config or
 * `written`, the manifest the write applies to, declares. The head config can
 * be older than that manifest (a saved config summary from before a push made
 * on the upstream), so the write's own manifest decides as well. A route that
 * reads no manifest passes null, and the head config is then read fresh. A
 * name neither declares is not hidden: the route answers as for any caller
 * with its permission (`PUT agents/:name/config` creates the agent, `DELETE
 * model-defaults` clears a stale pin). When the head config or `written`
 * cannot decide the scope, every name IAM closes is hidden, as on a read
 * ({@link hiddenResourcesForRequest}). Null when the scope does not apply to
 * the caller.
 */
export async function hiddenResourcesForWrite(
  ctx: ResourceAccessContext,
  written: { raw: Record<string, unknown> } | null,
  options: { suggestsAtRead?: boolean } = {},
): Promise<HiddenResources | null> {
  // A write by name: a config grant opens a name IAM closes only at write or above. `suggestsAtRead`:
  // the route knows the save holds this caller's change for a person (AD2: read makes a change
  // request), so a read grant opens the name too.
  const closed = await hiddenResourcesForRequest({ ...ctx, need: options.suggestsAtRead ? 'read' : 'write' });
  if (!closed) return null;
  const head = (await headScope(ctx, { forceRefresh: written === null }))?.declared;
  const own: DeclaredResources | null = written ? writtenScope(written.raw) : {};
  if (!head || !own) return closed;
  const agents = new Set([head, own].flatMap((declared) => (declared.agents ?? []).map((a) => a.name)));
  const skills = new Set([head, own].flatMap((declared) => (declared.skills ?? []).map(skillId)));
  return { agent: (name) => agents.has(name) && closed.agent(name), skill: (slug) => skills.has(slug) && closed.skill(slug) };
}

/** The agents and skills the manifest a write applies to declares, or null when it cannot decide the scope (`scopeDeclarations` throws). */
export function writtenScope(raw: Record<string, unknown>): DeclaredResources | null {
  try {
    return scopeDeclarations(raw);
  } catch {
    return null;
  }
}

/** The most configs {@link resourceDenierAtRef} loads besides the head config: a diff's two ends and their merge base. */
const MAX_VERSION_CONFIGS = 3;

/**
 * The file denier of a read of the repository at `refs`, for a caller the
 * agent and skill scope applies to ({@link scopeRules}; null for any other
 * caller): a path is denied when the head config or the config at any of
 * `refs` makes it the file of an agent or a skill IAM closes to the caller. A prompt file
 * moved or a skill folder renamed since that version is then denied at its old
 * path there too. `refs` is one ref, or a function that lists them (a commit
 * and its first parent), called only when the scope applies to the caller.
 * The default branch by name, and the version the head config was read at,
 * read the head config alone. Each other version reads its manifest
 * (`declaredResourcesAt`). A read decides at the version it serves: a route
 * that reads git names the commit it reads (`resolveServedCommit`), never a
 * branch the mirror can move between this call and the read. When the head
 * config, the list of refs, or the config at any ref cannot decide the scope,
 * or the refs name more than {@link MAX_VERSION_CONFIGS} versions, every path
 * is denied but the root manifest ({@link failClosedDenier}), with one warn
 * line for the request.
 */
export async function resourceDenierAtRef(
  ctx: ResourceAccessContext,
  refs: string | (() => Promise<Array<string | null | undefined>>),
): Promise<ResourceDenier | null> {
  const rules = await scopeRules(ctx);
  if (!rules) return null;
  const failClosed = rules.access?.fileRead === false ? DENY_EVERY_PATH : failClosedDenier(ctx.row.manifestPath);
  const head = await headScope(ctx);
  if (!head) return failClosed;
  let versions: string[];
  try {
    const listed = typeof refs === 'string' ? [refs] : await refs();
    versions = [...new Set(listed.filter((ref): ref is string => !!ref && ref !== ctx.row.defaultBranch && ref !== head.at))];
    // Each version is one more config read. Past the cap the request fails closed: no request fans out, and none skips a version.
    if (versions.length > MAX_VERSION_CONFIGS) throw new Error(`${versions.length} versions, more than the ${MAX_VERSION_CONFIGS} one request reads`);
  } catch (err) {
    logFailClosed(ctx, 'the version list', err);
    return failClosed;
  }
  let gitProject: ReturnType<typeof withProjectGitAuth> | undefined;
  const git = () => (gitProject ??= withProjectGitAuth(ctx.row));
  const atRefs = await Promise.allSettled(versions.map(async (ref) => deniedBy(await declaredResourcesAt(ctx.row, ref, git), rules)));
  const failed = atRefs.find((result) => result.status === 'rejected');
  if (failed) {
    logFailClosed(ctx, 'the config at a version', failed.reason);
    return failClosed;
  }
  return anyDenier([deniedBy(head.declared, rules), ...atRefs.map((result) => (result.status === 'fulfilled' ? result.value : null))]);
}

/** A path is denied when one of `all` denies it. Null when none of them denies any. */
function anyDenier(all: ReadonlyArray<ResourceDenier | null>): ResourceDenier | null {
  const deniers = all.filter((d): d is ResourceDenier => d !== null);
  if (deniers.length <= 1) return deniers[0] ?? null;
  return {
    isDenied: (path) => deniers.some((d) => d.isDenied(path)),
    containsDenied: (subtree) => deniers.some((d) => d.containsDenied(subtree)),
    denied: deniers.flatMap((d) => d.denied),
  };
}

/**
 * {@link resourceDenierAtRef} for rows that each hold text of another version
 * (a page of eval jobs): the denier of each of `refs`. The caller's rules and
 * the head config are read once, and each other version once,
 * {@link VERSION_CONFIG_READS_AT_ONCE} at a time, none of them when the scope
 * does not apply to the caller. A version past the first `max`, and one whose
 * config cannot decide the scope, denies every path: the row keeps its text.
 */
export async function resourceDeniersAtRefs(ctx: ResourceAccessContext, refs: readonly string[], max: number): Promise<(ref: string) => ResourceDenier | null> {
  const rules = await scopeRules(ctx);
  if (!rules) return () => null;
  const head = await headScope(ctx);
  if (!head) return () => DENY_EVERY_PATH;
  const headDenier = deniedBy(head.declared, rules);
  const isHead = (ref: string) => ref === ctx.row.defaultBranch || ref === head.at;
  const versions = [...new Set(refs.filter((ref) => !isHead(ref)))].slice(0, max);
  let gitProject: ReturnType<typeof withProjectGitAuth> | undefined;
  const git = () => (gitProject ??= withProjectGitAuth(ctx.row));
  const read = new Map(
    await mapWithConcurrency(versions, VERSION_CONFIG_READS_AT_ONCE, async (ref): Promise<[string, ResourceDenier | null]> => {
      try {
        return [ref, anyDenier([headDenier, deniedBy(await declaredResourcesAt(ctx.row, ref, git), rules)])];
      } catch (err) {
        logger.warn('[resource-denier] config load at a version failed; its paths stay hidden', { projectId: ctx.projectId, error: errorMessage(err) });
        return [ref, DENY_EVERY_PATH];
      }
    }),
  );
  return (ref) => {
    if (isHead(ref)) return headDenier;
    const at = read.get(ref);
    return at === undefined ? DENY_EVERY_PATH : at;
  };
}

/** Whether the agent and skill scope applies to this caller ({@link scopeRules}): no config is read. */
export async function resourceScopeApplies(ctx: ResourceAccessContext): Promise<boolean> {
  return (await scopeRules(ctx)) !== null;
}

/** The levels, lowest first: the lowest of several scopes' levels is the first one of them here. */
const LEVELS_LOW_FIRST: readonly PathLevel[] = ['none', 'read', 'write', 'manage'];

/**
 * The Files tree's level at each config path of version `at`, the head it
 * reads (Drive-style Access Plan PR6a, decision AD15): the read scope's own
 * level ({@link scopeLevel}) with the caller's config write actions
 * (`writes`) and `ctx.access`, whose `fileRead` is IAM's `project.file.read`
 * answer. The scope is the one a raw file route asks at `at`
 * ({@link resourceDenierAtRef}: the head config's, and the config at `at`
 * when that is another version; the lowest level of the two): a path it
 * hides takes no rule, and a config grant still opens it. A raw file route
 * asks the same level with no write action, after its own
 * `project.file.read`, so a path is none here exactly where it answers 404.
 * When a config cannot decide the scope, every path but a root manifest is
 * none ({@link failClosedDenier}), as there. `hidden` (the names "Can list"
 * never shows, AD82 and AD45) also holds every skill folder whose slug IAM
 * closes to the caller, declared in the manifest or not, as
 * lib/http-project-access.ts `refuseConfigListed` asks it.
 */
export async function configTreeLevels(
  ctx: ResourceAccessContext & { access: ConfigAccessFacts },
  at: string,
): Promise<ConfigTreeLevels> {
  const open = scopeLevel(() => false, { access: ctx.access });
  const openLevel = (path: string, writes: ReadonlySet<string>) => open(path, writes).level;
  const rules = await scopeRules({ ...ctx, need: 'read' });
  if (!rules) return Object.assign(openLevel, { hidden: () => false });
  const root = ctx.row.manifestPath ?? MANIFEST_FILENAME;
  // A skill folder IAM closes by its slug, wherever the manifest declares it or not.
  const closedSkill = (path: string) => skillIdsOfTree(levelTreeOf(treePath(trimPath(path), root), root)).some((slug) => !rules.skill.usable(slug));
  const shut = failClosedDenier(ctx.row.manifestPath);
  const failClosed = (path: string, writes: ReadonlySet<string>): PathLevel => (shut.isDenied(path) ? 'none' : openLevel(path, writes));
  const head = await headScope(ctx);
  if (!head) return Object.assign(failClosed, { hidden: (path: string) => shut.isDenied(path) || closedSkill(path) });
  const declared = [head.declared];
  if (at !== ctx.row.defaultBranch && at !== head.at) {
    try {
      declared.push(await declaredResourcesAt(ctx.row, at, () => withProjectGitAuth(ctx.row)));
    } catch (err) {
      logFailClosed(ctx, 'the config at a version', err);
      return Object.assign(failClosed, { hidden: (path: string) => shut.isDenied(path) });
    }
  }
  const facts = declared.map((d) => scopeFactsOf(d, ...scopeInputs(d, rules)));
  const scopes = facts.map(({ hides, levelPath }) => scopeLevel(hides, { access: rules.access, levelPath }));
  const level = (path: string, writes: ReadonlySet<string>) => {
    const levels = scopes.map((scope) => scope(path, writes).level);
    return LEVELS_LOW_FIRST.find((l) => levels.includes(l))!;
  };
  return Object.assign(level, { hidden: (path: string) => facts.some(({ hides }) => hides(trimPath(path))) || closedSkill(path) });
}

/**
 * Whether the read scope hides config path `path` from the caller at the
 * head (decision AD45): a file of an agent or a skill IAM closes to them,
 * wherever the config declares it (a prompt in `memory/`, a skill folder
 * outside `skills/`). Such a path never shows by name, not even at "Can
 * list" (AD82). A head that does not load hides every path (fails closed).
 */
export async function scopeHidesAtHead(ctx: ResourceAccessContext, path: string): Promise<boolean> {
  const rules = await scopeRules({ ...ctx, need: 'read' });
  if (!rules) return false;
  const head = await headScope(ctx);
  if (!head) return true;
  return scopeFactsOf(head.declared, ...scopeInputs(head.declared, rules)).hides(path);
}

/**
 * The Files tree's levels ({@link configTreeLevels}) and the read scope's
 * hidden test: a config path of an agent or a skill IAM closes to the
 * caller (decision AD45). A path it hides never shows by name, not even at
 * "Can list" (AD82).
 */
export type ConfigTreeLevels = ((path: string, writes: ReadonlySet<string>) => PathLevel) & { hidden: (path: string) => boolean };

/** The configs {@link resourceDeniersAtVersions} and {@link resourceDeniersAtRefs} read at once. */
const VERSION_CONFIG_READS_AT_ONCE = 4;

/**
 * {@link resourceDenierAtRef} for the config versions a version route reads,
 * failing closed. The config at `head` (the version the workspace serves) and
 * at each of `refs` is read once, manifest only (`declaredResourcesAt`: the
 * stored compile record, else one compile whose listings read at most
 * `CONFIG_LIST_MAX_PAGES` pages each and `CONFIG_COMPILE_MAX_LIST_PAGES` in
 * all, and whose files hold at most `CONFIG_COMPILE_MAX_READ_BYTES`), at most
 * `max` of `refs`: no listing of the whole tree, no SKILL.md. Null when the scope does not apply to the
 * caller. `head`: the head config's denier (null when it denies no path),
 * undefined when that config failed to load. `at(ref)` answers the denier of
 * a read at that ref (the head config's and the ref's; null when neither
 * denies a path), or `undefined` when the head's or the ref's config failed
 * to load or `ref` is past `max`: the caller cannot decide that ref's paths
 * and hides them.
 */
export async function resourceDeniersAtVersions(
  ctx: ResourceAccessContext,
  head: string,
  refs: string[],
  max: number,
): Promise<{ head: ResourceDenier | null | undefined; at: (ref: string) => ResourceDenier | null | undefined } | null> {
  const rules = await scopeRules(ctx);
  if (!rules) return null;
  const versions = [...new Set(refs.filter((ref) => !!ref && ref !== ctx.row.defaultBranch))].slice(0, Math.max(0, max));
  let gitProject: ReturnType<typeof withProjectGitAuth> | undefined;
  const git = () => (gitProject ??= withProjectGitAuth(ctx.row));
  const loaded = new Map<string, ResourceDenier | null | undefined>();
  const toLoad = [...new Set([head, ...versions])];
  for (let i = 0; i < toLoad.length; i += VERSION_CONFIG_READS_AT_ONCE) {
    await Promise.all(toLoad.slice(i, i + VERSION_CONFIG_READS_AT_ONCE).map(async (ref) => {
      try {
        loaded.set(ref, deniedBy(await declaredResourcesAt(ctx.row, ref, git), rules));
      } catch (err) {
        logger.warn('[resource-denier] config load at a version failed; its paths stay hidden', { projectId: ctx.projectId, error: errorMessage(err) });
        loaded.set(ref, undefined);
      }
    }));
  }
  const headDenier = loaded.get(head);
  return {
    head: headDenier,
    at: (ref) => {
      if (headDenier === undefined) return undefined;
      if (ref === ctx.row.defaultBranch) return headDenier;
      const atRef = loaded.get(ref);
      if (atRef === undefined) return undefined;
      return anyDenier([headDenier, atRef]);
    },
  };
}

/** A committed resource mutation must not leave the IAM picker on its old catalog. */
export function invalidateProjectResourceConfig(projectId: string): void {
  configWithFilesMemo.invalidate(projectId);
}
