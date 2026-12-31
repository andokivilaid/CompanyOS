/**
 * The agents a write configures or calls, for the agent boundary
 * (`iam/kortix-rules.ts` `decideAgentBoundary`): an agent changes its own
 * config freely and another agent's only as its settings allow (`@self`,
 * `@agents`, `@agents.<name>`), and calls another agent unless they forbid
 * it (`@call`, `@call.<name>`).
 *
 * One entry per operation that configures an agent: its config and scope, a
 * secret granted to it, a trigger that runs it (created, moved, changed or
 * removed), a skill it holds (created or removed), the default agent, any
 * file committed straight to the default branch, and any write to the config
 * head: every agent, or, in view mode (`path_access` on and seeded), the
 * agents its paths configure ({@link configPathTargets}). Using an
 * agent (firing a trigger, starting a session) is not configuring it and is
 * not listed. `null`: the operation names no agent.
 *
 * Every agent-config write the catalog exposes to agents must be listed here:
 * agent-boundary-targets.test.ts fails on one that is not.
 *
 * The heavy readers load on first use: the agent gate imports this module.
 */
import type { AgentBoundaryKind } from '../../iam/kortix-rules';
import type { ProjectRow } from './serializers';
import { isUuid } from '../../shared/validate';

type Args = Record<string, unknown>;
type Resolver = (args: Args, project: () => Promise<ProjectRow | null>, userId: string | null) => Promise<string[]>;

/** Whether a person shared a config tree path with the calling agent at write (iam/config-grant-store.ts `agentWriteShares`); read on first use. */
export type WriteShares = () => Promise<(tree: string) => boolean>;

/** The agents a write reaches; `shared`: those it reaches only through skills a person shared with the caller at write (AD100). */
export interface BoundaryReach {
  targets: string[];
  shared?: string[];
}

const named = (value: unknown): string[] => (typeof value === 'string' && value.trim() ? [value.trim()] : []);

/** `agent` as a trigger names it; absent or `default` is the workspace's default agent. */
async function triggerAgent(value: unknown, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  const { canonicalAgentName } = await import('@kortix/shared');
  // The name the session handlers run (`meta` is My Kortix's legacy name).
  const agent = canonicalAgentName(typeof value === 'string' && value.trim() ? value.trim() : 'default');
  if (agent !== 'default') return [agent];
  const row = await project();
  if (!row) return [];
  const { resolveHandlerAgent } = await import('./handler-agent');
  return [await resolveHandlerAgent(row, 'default')];
}

/**
 * The agent a kortix.yaml trigger runs, read from the manifest. A trigger it
 * cannot find may be any agent's: every agent (`*`), so an unresolved target
 * fails closed (the route answers 404 for a missing one anyway).
 */
async function manifestTriggerAgent(slug: unknown, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  if (typeof slug !== 'string') return ['*'];
  const manifest = await servedManifest(project);
  if (manifest === UNREADABLE || !manifest) return ['*'];
  const { extractTriggers } = await import('../triggers');
  const spec = extractTriggers(manifest).specs.find((s) => s.slug === slug);
  return spec ? triggerAgent(spec.agent, project) : ['*'];
}

/** The agent a session runs, or `*` when the session is not this workspace's. */
async function sessionAgent(sessionId: unknown, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  const row = await project();
  if (typeof sessionId !== 'string' || !row) return ['*'];
  const [{ db }, { projectSessions }, { and, eq }] = await Promise.all([import('../../shared/db'), import('@kortix/db'), import('drizzle-orm')]);
  const [session] = await db
    .select({ agentName: projectSessions.agentName })
    .from(projectSessions)
    .where(and(eq(projectSessions.sessionId, sessionId), eq(projectSessions.projectId, row.projectId)))
    .limit(1);
  return session ? triggerAgent(session.agentName, project) : ['*'];
}

/** The agents a stored prompt's retry reaches: the agent it is delivered as, and the session's own. */
async function storedPromptAgent(args: Args, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  const row = await project();
  if (!row || typeof args.sessionId !== 'string' || typeof args.promptId !== 'string') return ['*'];
  const [{ db }, { sessionLifecycleCommands }, { and, eq }] = await Promise.all([import('../../shared/db'), import('@kortix/db'), import('drizzle-orm')]);
  const [prompt] = await db
    .select({ payload: sessionLifecycleCommands.payload })
    .from(sessionLifecycleCommands)
    .where(and(eq(sessionLifecycleCommands.sessionId, args.sessionId), eq(sessionLifecycleCommands.commandId, args.promptId)))
    .limit(1);
  const overrides = (prompt?.payload as Args | null | undefined)?.overrides as Args | null | undefined;
  const delivered = await deliveredAgent(args.sessionId, overrides ?? null, project);
  return [...new Set([...delivered, ...(await sessionAgent(args.sessionId, project))])];
}

/**
 * The agent a prompt is delivered as: its own `overrides.agent`, else the
 * session's agent (`continuationOverrides` completes only the model).
 */
async function deliveredAgent(sessionId: unknown, own: Args | null, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  if (typeof sessionId !== 'string') return ['*'];
  const { continuationOverrides } = await import('../session-lifecycle/queued-continue-delivery');
  const delivered = await continuationOverrides(sessionId, (own ?? undefined) as Parameters<typeof continuationOverrides>[1]);
  const agent = delivered?.agent;
  return typeof agent === 'string' && agent.trim() ? triggerAgent(agent, project) : sessionAgent(sessionId, project);
}

/**
 * The agents a peer message's `to` reaches, resolved as the handler resolves
 * it. `*` when the sender or the recipient cannot be read.
 */
async function peerRecipientAgents(args: Args, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  const row = await project();
  if (!row || typeof args.sessionId !== 'string' || typeof args.to !== 'string') return ['*'];
  const [{ db }, { projectSessions }, { and, eq }, { resolveRecipient }] = await Promise.all([
    import('../../shared/db'),
    import('@kortix/db'),
    import('drizzle-orm'),
    import('../peer-messages/service'),
  ]);
  const [sender] = await db
    .select()
    .from(projectSessions)
    .where(and(eq(projectSessions.sessionId, args.sessionId), eq(projectSessions.projectId, row.projectId)))
    .limit(1);
  if (!sender) return ['*'];
  const projectId = typeof args.project_id === 'string' ? args.project_id : sender.projectId;
  const found = await resolveRecipient(sender, args.to, projectId).catch(() => ({ kind: 'none' as const }));
  if (found.kind === 'none') return ['*'];
  const rows = found.kind === 'one' ? [found.row] : found.rows;
  // An agent in another workspace is never this one's agent, whatever its
  // name: any agent, so the per-agent rules and the no-person default decide.
  if (projectId !== row.projectId) return ['*'];
  const agents = await Promise.all(rows.map((recipient) => triggerAgent(recipient.agentName, project)));
  return [...new Set(agents.flat())];
}

/**
 * The agent a runtime trigger's `target` runs: `{ agent }`, the agent of
 * `{ session_id }`, none for `{ app }` (an App route, no agent). Any other
 * shape: every agent.
 */
export async function runtimeTargetAgent(target: unknown, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  if (!target || typeof target !== 'object' || Array.isArray(target)) return ['*'];
  const t = target as Record<string, unknown>;
  if (typeof t.app === 'string' && t.agent === undefined && t.session_id === undefined) return [];
  if (typeof t.agent === 'string' && t.session_id === undefined) return triggerAgent(t.agent, project);
  if (typeof t.session_id === 'string' && t.agent === undefined) return sessionAgent(t.session_id, project);
  return ['*'];
}

/** The agent a runtime trigger runs, read from its row; `*` when it is not found. */
async function runtimeTriggerAgent(id: unknown, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  if (typeof id !== 'string') return ['*'];
  const row = await project();
  if (!row) return ['*'];
  const { loadRuntimeTrigger, triggerTargetOf } = await import('./runtime-triggers');
  const trigger = await loadRuntimeTrigger(row.projectId, id);
  const spec = trigger?.scheduleSpec as Parameters<typeof triggerTargetOf>[0] | null | undefined;
  if (!spec) return ['*'];
  const target = triggerTargetOf(spec);
  if (target.kind === 'app') return [];
  if (target.kind === 'session') return sessionAgent(target.session_id, project);
  return triggerAgent(target.agent, project);
}

const UNREADABLE = Symbol('unreadable');

/**
 * The manifest the workspace serves (git or its config volume), read
 * strictly: null when it has none, `UNREADABLE` when the read fails or the
 * workspace is not found. A caller answers every agent (`*`) for
 * `UNREADABLE`, so a failed read never lets a write skip the boundary.
 */
async function servedManifest(project: () => Promise<ProjectRow | null>) {
  const row = await project();
  if (!row) return UNREADABLE;
  const { configSourceFor } = await import('../config-source');
  try {
    return await configSourceFor(row).readManifest({ rethrowReadErrors: true });
  } catch {
    return UNREADABLE;
  }
}

function agentBlocks(raw: Record<string, unknown> | null | undefined): [string, Record<string, unknown>][] {
  const agents = raw?.agents;
  if (!agents || typeof agents !== 'object' || Array.isArray(agents)) return [];
  return Object.entries(agents as Record<string, unknown>).map(([name, block]) => [name, block && typeof block === 'object' ? (block as Record<string, unknown>) : {}]);
}

/** Does a `skills` grant hold `skill`? `*`/`all`, `{ exclude }` without it, or a list naming it. Absent: none. */
export function holdsSkill(grant: unknown, skill: string): boolean {
  if (typeof grant === 'string') return ['*', 'all'].includes(grant.trim().toLowerCase());
  if (Array.isArray(grant)) return grant.some((item) => typeof item === 'string' && (item.trim() === '*' || item.trim() === skill));
  if (grant && typeof grant === 'object' && Array.isArray((grant as { exclude?: unknown }).exclude)) {
    return !((grant as { exclude: unknown[] }).exclude).includes(skill);
  }
  return false;
}

/** The agents that hold a skill: a change to it changes each of them. Every agent when the manifest cannot be read. */
async function skillHolders(skill: string, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  if (!skill) return ['*'];
  const manifest = await servedManifest(project);
  if (manifest === UNREADABLE) return ['*'];
  return agentBlocks(manifest?.raw).filter(([, block]) => holdsSkill(block.skills, skill)).map(([name]) => name);
}

/** A skill folder's name: its last segment (`.agents/skills/report` → `report`). */
export const skillOfFolder = (folder: unknown): string =>
  typeof folder === 'string' ? (folder.replace(/\/+$/, '').split('/').pop() ?? '') : '';

/**
 * A commit straight to the default branch is live at once, and a file there
 * can configure any agent: the manifest (at any path a workspace sets), a
 * prompt, a skill, a tool module that runs in each agent that uses it. So an
 * agent's commit there configures every agent (`*`), whatever the path. Its
 * own branch reaches the default branch through a change request, whose merge
 * names each agent it changes (change-request-policy.ts).
 */
async function fileTargets(args: Args, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  const row = await project();
  if (!row) return ['*'];
  const ref = typeof args.ref === 'string' ? args.ref.replace(/^refs\/heads\//, '') : '';
  return ref === row.defaultBranch ? ['*'] : [];
}

/**
 * Is the workspace in view mode for config writes: `path_access` on and
 * seeded, so the path levels decide each write (Drive-style Access Plan
 * A2.3)? False when it cannot be read.
 */
export async function configWritesByPath(project: () => Promise<ProjectRow | null>): Promise<boolean> {
  const row = await project();
  if (!row) return false;
  const [{ resolveFeatureFlag }, { pathAccessSeedOf }] = await Promise.all([import('../../feature-flags/registry'), import('../../iam/path-access')]);
  return resolveFeatureFlag(row.metadata, 'path_access') && pathAccessSeedOf(row.metadata) !== null;
}

/** One path a config write changes, and its new text: null for a removal, undefined when the caller does not know it. */
export interface ConfigPathChange {
  path: string;
  content?: string | null;
}

/**
 * The agents a config write configures in view mode, from the paths it
 * changes, at the head the workspace serves:
 * - an agent file (`agents/<n>.yaml`, beside the root manifest): `<n>`. With
 *   `path_access` on, a written agent file declares exactly its own agent
 *   (`config_agent_file_invalid` otherwise), so the file is that agent's,
 *   while it holds `agents:` alone, as served and in its new text; every
 *   agent otherwise, and when the new text is unknown;
 * - a file or folder of a skill (`skills/<s>`, `skills/<s>/…`): each agent
 *   that holds `<s>` ({@link skillHolders}), as `skills.create` and
 *   `skills.remove` resolve it, for a Markdown file; every agent for any other
 *   file or a folder (a module may load it), and when another manifest entry
 *   names the path or a path inside it (an agent's `prompt_file`, a tool
 *   module, an imported file), or the manifest's paths cannot be read;
 * - a trigger file (`triggers/<file>.yaml`): the agent of each trigger it
 *   declares at the head (its import origin) and in its new text; every agent
 *   when the new text is unknown or does not parse, or when the file holds a
 *   top-level key besides `triggers:`;
 * - with `config_one_tree`, an app's source (`apps/<slug>`, `apps/<slug>/…`): no
 *   agent, while nothing in the config runs or reads it. Every agent when the
 *   config or a sandbox template sets any command a box runs
 *   (`BOX_COMMAND_KEYS`: its text does not say which files it opens, and every
 *   agent's box may hold the app's files); when a manifest entry or a sandbox
 *   template names the path, a path in it or a folder over it; when a file the
 *   config names reads it in turn (`nestedReadsOf`: a Postman index, an eval
 *   job, a module's import); or when one of these cannot be read;
 * - any other path (the root manifest, a connector, a prompt, a tool, a
 *   script, `AGENTS.md`, `skills/` itself or a file directly in it): every
 *   agent (`*`).
 * Each path is first normalized as the change plan saves it (`normalizeTreePath`):
 * a path it refuses configures every agent. Every agent when the manifest
 * cannot be read. An empty list configures none.
 */
export async function configPathTargets(changes: readonly ConfigPathChange[], project: () => Promise<ProjectRow | null>): Promise<string[]> {
  return (await configPathReach(changes, project)).targets;
}

/**
 * {@link configPathTargets}, and which of them the change reaches only through
 * Markdown files of skills a person shared with the calling agent at write
 * (`shares`, AD100). A target another path of the change also names is not
 * `shared`, and neither is every agent (`*`).
 */
export async function configPathReach(changes: readonly ConfigPathChange[], project: () => Promise<ProjectRow | null>, shares?: WriteShares): Promise<BoundaryReach> {
  const viaShare = new Set<string>();
  const targets = await pathTargets(changes, project, viaShare, shares);
  if (targets.includes('*')) return { targets };
  const shared = [...viaShare].filter((name) => !targets.includes(name));
  return { targets: [...targets, ...shared], ...(shared.length ? { shared } : {}) };
}

/** The agents {@link configPathReach} names, without the holders of a skill shared with the caller: those go to `viaShare`. */
async function pathTargets(changes: readonly ConfigPathChange[], project: () => Promise<ProjectRow | null>, viaShare: Set<string>, shares?: WriteShares): Promise<string[]> {
  if (changes.length === 0) return [];
  const manifest = await servedManifest(project);
  if (manifest === UNREADABLE || !manifest) return ['*'];
  const [{ treePath, agentOfTree, skillsFolderOf, CONFIG_TREE }, { parseManifestText }, { extractTriggers }, { normalizeTreePath }, { boxCommandKeys, isWorkspaceContent, manifestReferences }] = await Promise.all([
    import('../../iam/path-access'),
    import('@kortix/manifest-schema'),
    import('../triggers'),
    import('../git/mirror'),
    import('../config-source/config-paths'),
  ]);
  const root = manifest.path || 'kortix.yaml';
  const triggersFolder = `${skillsFolderOf(root).slice(0, -'skills'.length)}triggers/`;
  const origins = manifest.imports?.origins;
  // Every repository path the manifest names (prompt files, tool modules, imported files, …), read once; null when it
  // cannot be read.
  let references: ReturnType<typeof manifestReferences> | null | undefined;
  const referencesOf = () => {
    if (references === undefined) {
      try {
        const raw = manifest.raw;
        references = raw ? manifestReferences(raw, (manifest.imports?.files ?? []).map((file) => file.path)) : null;
      } catch {
        references = null;
      }
    }
    return references;
  };
  // The served text of each manifest file (the root, then each imported file), and whether a document holds one key alone.
  const served = new Map((manifest.imports?.files ?? []).map((file) => [file.path, file.raw]));
  const holdsOnly = (raw: unknown, key: string) => !!raw && typeof raw === 'object' && !Array.isArray(raw) && Object.keys(raw).every((k) => k === key);
  const parsed = (text: string): unknown => {
    try {
      return parseManifestText(text);
    } catch {
      return null;
    }
  };
  const overlaps = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  let appRules: AppSourceRules | undefined;
  let nested: ((path: string) => boolean) | undefined;
  const namesNoAgent = async (path: string): Promise<boolean> => {
    // App source: content without the flag (`apps/<slug>/`), a tree file with it.
    if (!isWorkspaceContent(path) || isWorkspaceContent(path, { oneTree: true })) return false;
    const [row, raw, refs] = [await project(), manifest.raw, referencesOf()];
    if (!row || !raw || !refs) return false;
    appRules ??= await appSourceRules(row);
    if (!appRules.oneTree || appRules.runsCommand || boxCommandKeys(raw).length) return false;
    if ([...refs.map((ref) => ref.path), ...appRules.dockerfiles].some((named) => overlaps(path, named))) return false;
    try {
      nested ??= await nestedReadsAt(row, raw);
    } catch {
      return false;
    }
    return !nested(path);
  };
  const targets = new Set<string>();
  for (const change of changes) {
    // The path the write saves: normalized as the change plan normalizes it (`skills/./foo/x.md`, `agents//b.yaml`).
    // A path it refuses maps to every agent.
    let path: string | null;
    try {
      path = normalizeTreePath(change.path);
    } catch {
      return ['*'];
    }
    if (!path) return ['*'];
    const tree = treePath(path, root);
    const agent = agentOfTree(tree);
    if (agent) {
      // An agent file is its agent's only while it holds `agents:` alone, as served and in its new text: another
      // top-level key (`skills:`, `imports:`, …) configures every agent. Unknown or unreadable new text, or the
      // removal of a file the manifest does not load: every agent.
      if (change.content === undefined) return ['*'];
      if (change.content !== null && !holdsOnly(parsed(change.content), 'agents')) return ['*'];
      const before = served.get(path);
      if (before ? !holdsOnly(before, 'agents') : change.content === null) return ['*'];
      targets.add(agent);
      continue;
    }
    // A file or folder inside one skill's folder. An entry of the skills folder itself (a skill's folder, which a
    // tree write may remove or move whole, or a file directly in it) is every agent's.
    const skill = tree.startsWith(`${CONFIG_TREE.skills}/`) ? tree.slice(CONFIG_TREE.skills.length + 1).split('/') : [];
    if (skill.length > 1 && skill[0]) {
      // Only a Markdown file is the skill's alone: a code or data file (or a folder) may be loaded by another entry
      // (a tool or pi module imports it, a release takes every code file under a tool's folder). Every agent.
      if (!/\.md$/i.test(path)) return ['*'];
      // A path another manifest entry names (an agent's prompt_file, a tool module, an import), or a folder that holds
      // one, is that entry's config too: every agent. Only the skill's own entry (`skills.<s>: <its folder>`) is the
      // skill's. Every agent when the references cannot be read.
      const folder = path.split('/').slice(0, -(skill.length - 1)).join('/');
      const refs = referencesOf();
      if (!refs || refs.some((ref) => !(ref.key === `skills.${skill[0]}` && ref.path === folder) && overlaps(path, ref.path))) return ['*'];
      const into = shares && (await shares())(tree) ? viaShare : targets;
      for (const holder of await skillHolders(skill[0], project)) into.add(holder);
      continue;
    }
    if (path.startsWith(triggersFolder) && /\.ya?ml$/i.test(path) && !path.slice(triggersFolder.length).includes('/') && change.content !== undefined) {
      // A trigger file holds `triggers:` alone, as served and in its new text; another top-level key: every agent.
      const before = served.get(path);
      if (before && !holdsOnly(before, 'triggers')) return ['*'];
      for (const [slug, origin] of Object.entries(origins?.triggers ?? {})) {
        if (origin === path) for (const holder of await manifestTriggerAgent(slug, project)) targets.add(holder);
      }
      if (change.content !== null) {
        let raw: Record<string, unknown>;
        try {
          raw = parseManifestText(change.content);
        } catch {
          return ['*'];
        }
        if (!holdsOnly(raw, 'triggers')) return ['*'];
        for (const spec of extractTriggers({ raw, path }).specs) for (const holder of await triggerAgent(spec.agent, project)) targets.add(holder);
      }
      continue;
    }
    if (await namesNoAgent(path)) continue;
    return ['*'];
  }
  return [...targets];
}

interface AppSourceRules {
  oneTree: boolean;
  /** The Dockerfiles the workspace's own sandbox templates name. */
  dockerfiles: string[];
  /** One of those templates starts its box with a command of its own. */
  runsCommand: boolean;
}

/** Whether `row` keeps its whole repository on the config volume, and then what its sandbox templates name and run. */
async function appSourceRules(row: ProjectRow): Promise<AppSourceRules> {
  const { resolveFeatureFlag } = await import('../../feature-flags/registry');
  if (!resolveFeatureFlag(row.metadata, 'config_one_tree')) return { oneTree: false, dockerfiles: [], runsCommand: false };
  const [{ templateDockerfilePaths, templatesRunCommand }, { openedPath }] = await Promise.all([import('../../snapshots/templates'), import('../config-source/config-paths')]);
  const [paths, runsCommand] = await Promise.all([templateDockerfilePaths(row.projectId), templatesRunCommand(row.projectId)]);
  return { oneTree: true, dockerfiles: paths.map((path) => openedPath(path) ?? path), runsCommand };
}

/** The paths the files the served config names read in turn (nested-references.ts `nestedReadsOf`), at the head. */
export async function nestedReadsAt(row: ProjectRow, raw: Record<string, unknown>): Promise<(path: string) => boolean> {
  const [{ configReaderAt }, { boundedRefFiles }, { nestedReadsOf }] = await Promise.all([
    import('../config-source'),
    import('../config-source/bounded-ref-files'),
    import('../config-source/nested-references'),
  ]);
  return nestedReadsOf(raw, boundedRefFiles(await configReaderAt(row, row.defaultBranch, { gitAuth: 'none' })));
}

/** The paths of a `config.changes.create` body, each with its new text; null when the body names none in the shape it takes. */
function changeOfBody(args: Args): ConfigPathChange[] | null {
  const files = args.files;
  const removes = args.removes ?? [];
  if (!Array.isArray(files) || !Array.isArray(removes)) return null;
  const changes: ConfigPathChange[] = [];
  for (const file of files) {
    if (!file || typeof file !== 'object' || typeof (file as Args).path !== 'string') return null;
    const { path, content, content_base64: base64 } = file as Args;
    // Exactly one of the two, as the route takes it (`ConfigChangeFileInputSchema`).
    if ((typeof content === 'string') === (typeof base64 === 'string')) return null;
    changes.push({ path: path as string, content: typeof content === 'string' ? content : Buffer.from(base64 as string, 'base64').toString('utf8') });
  }
  for (const path of removes) {
    if (typeof path !== 'string') return null;
    changes.push({ path, content: null });
  }
  return changes;
}

/**
 * The agent a trigger body names, read as the trigger parser reads it
 * (`parseTriggerDraft`: `normalizeTriggerEntry` flattens `on:`/`run:`, then
 * `agent ?? agent_name`). Absent: undefined (the default agent).
 */
async function draftAgent(args: Args): Promise<unknown> {
  const { normalizeTriggerEntry } = await import('@kortix/manifest-schema');
  const body = normalizeTriggerEntry(args) as Args;
  return body.agent ?? body.agent_name;
}

/**
 * The agents a write to one project secret reaches: those whose `secrets`
 * grant holds it. Delivery resolves a grant to every identifier it covers, a
 * new one included (`grant-policy.ts`), so a secret written now reaches every
 * agent whose grant holds it, whether or not it existed before. Every agent
 * when the manifest cannot be read.
 */
async function secretHolders(id: unknown, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  const handle = idOf(id);
  if (!handle || !(await project())) return ['*'];
  const manifest = await servedManifest(project);
  if (manifest === UNREADABLE) return ['*'];
  return agentBlocks(manifest?.raw)
    .filter(([, block]) => secretGrantHolds(block.secrets, handle))
    .map(([name]) => name);
}

/**
 * Does a `secrets:` grant hold the secret `handle`? Names match in any case
 * (iam/agent-scope.ts `agentMayUseEnv`); `"*"` and `{ exclude }` hold every
 * name they do not exclude.
 */
export function secretGrantHolds(grant: unknown, handle: string): boolean {
  return holdsSkill(upperGrant(grant), handle.trim().toUpperCase());
}

/** A grant with its names upper-cased, for a case-insensitive `holdsSkill`. */
function upperGrant(grant: unknown): unknown {
  const upper = (list: unknown[]) => list.map((item) => (typeof item === 'string' && item.trim() !== '*' ? item.trim().toUpperCase() : item));
  if (Array.isArray(grant)) return upper(grant);
  if (grant && typeof grant === 'object' && Array.isArray((grant as { exclude?: unknown }).exclude)) {
    return { exclude: upper((grant as { exclude: unknown[] }).exclude) };
  }
  return grant;
}

/** The handle a secret write stores: its `identifier`, else its `name` upper-cased (projects/lib/secret-write-input.ts). */
export function secretHandle(args: Args): string | null {
  return idOf(args.identifier) ?? (idOf(args.name)?.toUpperCase() ?? null);
}

/** A pause or resume configures no agent (an agent may only pause; the handler refuses its resume); any other body is every agent. */
const pauseOrEveryAgent: Resolver = async (args) => (typeof args.paused === 'boolean' ? [] : ['*']);

/** Does the session a create forks sit in a space? Unreadable: yes. */
async function forkInSpace(sessionId: unknown, project: () => Promise<ProjectRow | null>): Promise<boolean> {
  const row = await project();
  if (!row || typeof sessionId !== 'string') return true;
  const [{ db }, { projectSessions }, { and, eq }] = await Promise.all([import('../../shared/db'), import('@kortix/db'), import('drizzle-orm')]);
  const [session] = await db
    .select({ spaceId: projectSessions.spaceId })
    .from(projectSessions)
    .where(and(eq(projectSessions.sessionId, sessionId), eq(projectSessions.projectId, row.projectId)))
    .limit(1);
  return !session || session.spaceId !== null;
}

/** A session's agent, from the path's `sessionId`. */
const pathSession: Resolver = async (args, project) => sessionAgent(args.sessionId, project);

/** A string id, else null. */
const idOf = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

/**
 * A channel an agent answers on (a phone number, an email inbox, a Slack or
 * Teams binding) belongs to that agent: a change to it, or moving it to
 * another agent, configures both. No agent named is the default agent; a
 * channel that is not found is any agent's.
 */
async function channelAgents(current: string | null | undefined, next: unknown, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  if (current === undefined) return ['*'];
  // Present but null or empty moves it to the default agent, as the route stores it.
  const moved = next === undefined ? [] : await triggerAgent(next, project);
  return [...(await triggerAgent(current ?? undefined, project)), ...moved];
}

async function phoneNumberAgents(args: Args, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  const row = await project();
  const id = idOf(args.connectionId);
  if (!row || !id) return ['*'];
  const { loadPhoneNumberAccount } = await import('../../channels/phone/numbers');
  const account = await loadPhoneNumberAccount(row.projectId, id);
  return channelAgents(account ? account.agentName : undefined, args.agent_name, project);
}

async function defaultInboxAgents(_args: Args, project: () => Promise<ProjectRow | null>, userId: string | null): Promise<string[]> {
  const row = await project();
  if (!row || !userId) return ['*'];
  const { loadDefaultVisibleEmailInboxAccount } = await import('../../channels/email/installs');
  const account = await loadDefaultVisibleEmailInboxAccount(row.projectId, userId);
  return account ? triggerAgent(account.agentName ?? undefined, project) : [];
}

async function emailInboxAgents(args: Args, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  const row = await project();
  const id = idOf(args.connectionId);
  if (!row || !id) return ['*'];
  const { loadEmailInboxAccount } = await import('../../channels/email/installs');
  const account = await loadEmailInboxAccount(row.projectId, id);
  return channelAgents(account ? account.agentName : undefined, args.agent_name, project);
}

async function bindingAgents(args: Args, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  const row = await project();
  const id = idOf(args.bindingId);
  if (!row || !id) return ['*'];
  const { getChannelBindingById } = await import('../../channels/slack/selection');
  const binding = await getChannelBindingById(row.projectId, id);
  // `default` or null resets the binding to the default agent.
  const next = typeof args.agentName === 'string' && args.agentName.trim().toLowerCase() !== 'default' ? args.agentName : args.agentName === undefined ? undefined : 'default';
  return channelAgents(binding ? binding.agentName : undefined, next, project);
}

/** The agent a Files folder grant gives access: its service account's agent; none for a person or a group. */
async function folderGrantAgent(args: Args, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  const id = idOf(args.grantId);
  if (!id || !isUuid(id)) return ['*'];
  const [{ db }, { roleAssignments, serviceAccounts }, { eq }] = await Promise.all([import('../../shared/db'), import('@kortix/db'), import('drizzle-orm')]);
  const [grant] = await db
    .select({ principalType: roleAssignments.principalType, agentName: serviceAccounts.agentName })
    .from(roleAssignments)
    .leftJoin(serviceAccounts, eq(serviceAccounts.serviceAccountId, roleAssignments.principalId))
    .where(eq(roleAssignments.assignmentId, id))
    .limit(1);
  if (!grant) return ['*'];
  if (grant.principalType !== 'service_account') return [];
  return grant.agentName ? triggerAgent(grant.agentName, project) : ['*'];
}

const RESOLVERS: Record<string, Resolver> = {
  'agents.config.set': async (args) => named(args.agentName),
  'agents.scope.set': async (args) => named(args.agentName),
  // One App, connector, secret or Kortix permission onto the agent's list.
  'agents.grants.add': async (args) => named(args.agentName),
  'agent_directory.pause.set': async (args) => named(args.name),
  'secrets.grant': async (args) => named(args.agent),
  'triggers.create': async (args, project) => triggerAgent(await draftAgent(args), project),
  'triggers.runtime.create': async (args, project) => runtimeTargetAgent(args.target, project),
  // A change may also move the trigger to another agent: both are configured.
  'triggers.update': async (args, project) => {
    const moved = await draftAgent(args);
    return [...(await manifestTriggerAgent(args.slug, project)), ...(moved === undefined ? [] : await triggerAgent(moved, project))];
  },
  'triggers.delete': async (args, project) => manifestTriggerAgent(args.slug, project),
  'triggers.runtime.update': async (args, project) => runtimeTriggerAgent(args.id, project),
  'triggers.runtime.delete': async (args, project) => runtimeTriggerAgent(args.id, project),
  // A new skill lands in every agent that holds all skills; a removed one leaves each holder.
  'skills.create': async (args, project) => skillHolders(typeof args.name === 'string' ? args.name.trim() : '', project),
  'skills.remove': async (args, project) => skillHolders(skillOfFolder(args.folder), project),
  'files.content.set': fileTargets,
  // The config head is live at once and can hold any agent's config. In view mode its paths name the agents it changes.
  // `agentBoundaryTargets` answers this one itself: it also needs the caller's shares.
  'config.changes.create': async () => ['*'],
  'config.restore': async () => ['*'],
  // `agentBoundaryTargets` answers this one itself too: the version names the paths.
  'config.versions.revert': async () => ['*'],
  // A new repository replaces every agent's config at once.
  'git.repository.replace': async () => ['*'],
  // A secret's value and delivery reach every agent whose grant holds it.
  'secrets.set': async (args, project) => secretHolders(secretHandle(args), project),
  'secrets.delete': async (args, project) => secretHolders(args.name, project),
  'secrets.strategy.set': async (args, project) => secretHolders(args.identifier, project),
  // A setup link writes each secret it names when a person submits it.
  'secrets.requests.create': async (args, project) => {
    // A provider key (Models → Providers) is a workspace credential every
    // agent's model calls run on, held by no agent's `secrets:` grant.
    if (args.scope !== undefined && !['runtime', 'connector', 'browser'].includes(String(args.scope))) return ['*'];
    const names = Array.isArray(args.names) ? args.names : args.name !== undefined ? [args.name] : [];
    if (names.length === 0 || names.some((name) => typeof name !== 'string')) return ['*'];
    const holders = await Promise.all(names.map((name) => secretHolders(String(name).trim().toUpperCase(), project)));
    return [...new Set(holders.flat())];
  },
  // An agent's channels: a number, an inbox or a channel binding answers as that agent.
  'channels.phone.numbers.create': async (args, project) => triggerAgent(args.agent_name, project),
  'channels.phone.numbers.update': phoneNumberAgents,
  'channels.phone.numbers.delete': phoneNumberAgents,
  // Both read the agent as the route does (`agent_name ?? agentName`).
  'channels.email.inboxes.create': async (args, project) => triggerAgent(args.agent_name ?? args.agentName, project),
  'channels.email.connect': async (args, project) => triggerAgent(args.agent_name ?? args.agentName, project),
  // The default inbox: its sender policy, or removing it.
  'channels.email.installation.update': defaultInboxAgents,
  'channels.email.disconnect': defaultInboxAgents,
  'channels.email.inboxes.update': emailInboxAgents,
  'channels.email.inboxes.delete': emailInboxAgents,
  'channels.bindings.update': bindingAgents,
  // A session's reminders are runtime triggers of its agent.
  'sessions.reminders.create': pathSession,
  'sessions.reminders.update': pathSession,
  'sessions.reminders.delete': pathSession,
  // Pausing every automation only stops runs (an emergency stop anyone may
  // pull); resuming is refused to every agent by the handler itself
  // (`resume_person_only`). A pause crosses no boundary; any other body is
  // every agent, should the handler ever let an agent do more.
  'automations.update': pauseOrEveryAgent,
  // A Files folder an agent mounts: sharing it with an agent, or taking it back, configures that agent.
  'drives.access.set': async (args, project) => (idOf(args.principalId) ? triggerAgent(args.principalId, project) : ['*']),
  'drives.access.delete': folderGrantAgent,
  // The default agent runs every unnamed session and `agent: default` trigger; pausing triggers stops every agent's.
  'default_agent.set': async () => ['*'],
  'triggers.activation.set': pauseOrEveryAgent,
  // The same rule: a preview only reads, and the handler refuses an agent that applies it (`session_readers_person_only`).
  'triggers.session_readers.reconcile': async (args) => (typeof args.dry_run === 'boolean' ? [] : ['*']),
};

/**
 * The agent a new session runs: `agent_name`, the session it forks, else the
 * default agent. A session in a space may run that space's agent: any agent.
 */
async function newSessionAgent(args: Args, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  const pending = args.pending_prompt && typeof args.pending_prompt === 'object' ? (args.pending_prompt as Args) : null;
  // The first turn runs the first prompt's agent pick, when it names one.
  const first = typeof pending?.agent === 'string' && pending.agent.trim() ? await triggerAgent(pending.agent, project) : [];
  return [...new Set([...first, ...(await declaredSessionAgent(args, project))])];
}

async function declaredSessionAgent(args: Args, project: () => Promise<ProjectRow | null>): Promise<string[]> {
  if (args.space_id !== undefined) return ['*'];
  // A fork of a thread in a space can run that space's agent (a DM answers as
  // its agent, whatever the body names): every agent.
  if (args.fork_from_session_id !== undefined && (await forkInSpace(args.fork_from_session_id, project))) return ['*'];
  const named = args.agent_name ?? args.agentName;
  if (named !== undefined) return typeof named === 'string' && named.trim() ? triggerAgent(named, project) : ['*'];
  if (args.fork_from_session_id !== undefined) return sessionAgent(args.fork_from_session_id, project);
  return triggerAgent(undefined, project);
}

/**
 * The operations that make an agent run: start, prompt, wake or switch a
 * session, fire a trigger, emit an event any trigger may hear. Each names the
 * agents it runs. Every agent-exposed write under `project.session.start` or
 * `project.trigger.fire` is listed (agent-boundary-targets.test.ts).
 */
const CALL_RESOLVERS: Record<string, Resolver> = {
  'sessions.create': newSessionAgent,
  'sessions.start': pathSession,
  'sessions.restart': pathSession,
  'sessions.recover': pathSession,
  'sessions.resize': pathSession,
  'sessions.reload': pathSession,
  'sessions.reload_stream': pathSession,
  'sessions.restore': pathSession,
  // `overrides.agent` switches the turn to that agent.
  // The agent delivery runs and the session's own agent, which reads the text.
  'sessions.prompts.send': async (args, project) => {
    const delivered = await deliveredAgent(args.sessionId, args.overrides && typeof args.overrides === 'object' ? (args.overrides as Args) : null, project);
    return [...new Set([...delivered, ...(await sessionAgent(args.sessionId, project))])];
  },
  'sessions.prompts.hold': pathSession,
  // A retry re-sends the stored prompt, its `overrides.agent` included.
  'sessions.prompts.retry': storedPromptAgent,
  'sessions.prompts.update': pathSession,
  'sessions.reminders.run': pathSession,
  'sessions.question.answer': pathSession,
  'sessions.inbound.set': pathSession,
  // The session then runs the new agent.
  'sessions.agent.set': async (args, project) => (typeof args.agent_name === 'string' && args.agent_name.trim() ? triggerAgent(args.agent_name, project) : ['*']),
  // `to` is read as the handler reads it (`resolveRecipient`): `parent` and
  // `main` run the agent of the session they reach, which a spawner chose.
  'sessions.peer_messages.send': peerRecipientAgents,
  'triggers.fire': async (args, project) => manifestTriggerAgent(args.slug, project),
  'triggers.runs.replay': async (args, project) => manifestTriggerAgent(args.slug, project),
  'triggers.runtime.run': async (args, project) => runtimeTriggerAgent(args.id, project),
  // Any trigger may hear the event.
  'events.emit': async () => ['*'],
  // A goal's owner session runs its agent; an edit may move it to another.
  'goals.create': async (args, project) => (typeof args.agent === 'string' && args.agent.trim() ? triggerAgent(args.agent, project) : ['*']),
  'goals.update': async (args, project) => (typeof args.agent === 'string' && args.agent.trim() ? triggerAgent(args.agent, project) : []),
  // A job's trials run the agents its config names.
  'evals.jobs.create': async () => ['*'],
  'evals.jobs.rerun': async () => ['*'],
  'evals.jobs.trials.retry': async () => ['*'],
  // A post can ask a thread's agent, or mention one.
  'spaces.posts.create': async () => ['*'],
};

/**
 * Writes under `project.session.start` that run no agent: they change a
 * session, its workspace volume files, a space, goal, memory or upload
 * without starting a turn or waking a computer. Each was
 * read; a new operation under the action is classified in one of the two lists.
 */
export const AGENT_CALL_EXEMPT: ReadonlySet<string> = new Set([
  'attachments.create',
  'attachments.complete',
  'attachments.chunks.upload',
  'attachments.delete',
  'chat.threads.create',
  'dictation.transcribe',
  'evals.jobs.cancel',
  'evals.jobs.trials.cancel',
  'memory.layers.notes.create',
  'memory.layers.pages.create',
  'memory.me.agent.pages.delete',
  'memory.me.agent.pages.set',
  'memory.pages.delete',
  'memory.pages.update',
  'session_groups.create',
  'session_groups.order.set',
  'session_groups.tabs.set',
  'session_groups.update',
  'sessions.attachments.create',
  'sessions.cancelCreate',
  'sessions.group.set',
  'sessions.prompts.delete',
  'sessions.update',
  'sessions.workspace_volume.files.content.put',
  'sessions.workspace_volume.files.delete',
  'sessions.workspace_volume.files.mkdir',
  'sessions.workspace_volume.files.move',
  'spaces.dm.open',
  'spaces.links.create',
  'spaces.links.delete',
  'spaces.links.update',
  'spaces.members.add',
  'spaces.members.remove',
  'spaces.tabs.set',
  'spaces.update',
]);

/** The operations that configure an agent, and those that call one. */
export const AGENT_BOUNDARY_OPERATIONS: ReadonlySet<string> = new Set(Object.keys(RESOLVERS));
export const AGENT_CALL_OPERATIONS: ReadonlySet<string> = new Set(Object.keys(CALL_RESOLVERS));

/** The kind of boundary `operationId` crosses, or null for none. */
export function agentBoundaryKind(operationId: string): AgentBoundaryKind | null {
  if (RESOLVERS[operationId]) return 'configure';
  if (CALL_RESOLVERS[operationId]) return 'call';
  return null;
}

/** The workspace row of `projectId`, read once on first use. */
function projectLoader(projectId: string): () => Promise<ProjectRow | null> {
  let loaded: Promise<ProjectRow | null> | null = null;
  return () => {
    loaded ??= import('./project-access').then(({ loadProjectRow }) => loadProjectRow(projectId) as Promise<ProjectRow | null>);
    return loaded;
  };
}

/**
 * The agents a config write of `changes` configures (a Files write in the
 * config tree, which names its paths but not the agents): in view mode
 * {@link configPathTargets}, else every agent (`*`). `changes` null: the
 * write names a path no config path maps to, every agent.
 */
export async function configWriteAgents(projectId: string | null, changes: readonly ConfigPathChange[] | null, shares?: WriteShares): Promise<BoundaryReach> {
  if (!projectId || !changes) return { targets: ['*'] };
  const project = projectLoader(projectId);
  return (await configWritesByPath(project)) ? configPathReach(changes, project, shares) : { targets: ['*'] };
}

/** {@link configWriteAgents} of the revert of version `versionId`: every agent when what it writes cannot be told. */
async function revertReach(projectId: string, versionId: unknown, shares?: WriteShares): Promise<BoundaryReach> {
  const project = projectLoader(projectId);
  const row = typeof versionId === 'string' && (await configWritesByPath(project)) ? await project() : null;
  if (!row) return { targets: ['*'] };
  const [{ servedConfigVolume }, { revertedPathChanges }] = await Promise.all([import('./config-volume-files'), import('../config-versions/service')]);
  const cv = await servedConfigVolume(row).catch(() => null);
  const changes = cv && (await revertedPathChanges(cv, versionId as string));
  return changes?.length ? configPathReach(changes, project, shares) : { targets: ['*'] };
}

/** The agents `operationId` configures or calls with these arguments, or null when it crosses no boundary. */
export async function agentBoundaryTargets(
  operationId: string,
  args: Args,
  projectId: string | null,
  userId: string | null = null,
  shares?: WriteShares,
): Promise<({ kind: AgentBoundaryKind } & BoundaryReach) | null> {
  const kind = agentBoundaryKind(operationId);
  if (!kind || !projectId) return null;
  // `kortix config push`: decided as a save in Files is, by its paths and the caller's shares.
  if (operationId === 'config.changes.create') return { kind, ...(await configWriteAgents(projectId, changeOfBody(args), shares)) };
  // An undo: decided as a save of the paths it puts back.
  if (operationId === 'config.versions.revert') return { kind, ...(await revertReach(projectId, args.versionId, shares)) };
  const resolve = (kind === 'configure' ? RESOLVERS : CALL_RESOLVERS)[operationId]!;
  return { kind, targets: await resolve(args, projectLoader(projectId), userId) };
}
