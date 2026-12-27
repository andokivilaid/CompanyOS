import { pathWithinFolder } from '../drives/folders';
import type { FolderGrant } from '../drives/folders';
import { KORTIX_SKILL_PREFIX, KORTIX_TOOL_NAMES, RETIRED_KORTIX_PERMISSIONS, agentBlockKortixPermissions, excludedNamesV3, grantedNamesV3, isEveryGrant, isHumanOnlyKortixPermission, kortixSetRunsAsRuleSet, kortixToolRef, parseManifestText, policySetsWithoutPermissionRules } from '@kortix/manifest-schema';
import type { KeyScopes } from './key-scope';
import { PROJECT_ACTIONS } from './actions';
import { parse as parseYaml } from 'yaml';
import { CONFIG_TREE, REACHED_BORROWED_LEVEL_CAP, agentOfTree, configAccessLevel, configTreeSource, configWriteAction, generalOf, grantLevel, grantWithinScope, levelTreePath, maxLevel, minLevel, pathLevelAtLeast, personRule, ruleLevel } from './path-level';
import type { ConfigMay, ConfigPrincipalKind, ConfigWriteAction, GeneralAccess, LevelAccessFacts, PathLevel } from './path-level';

/**
 * The keys of an agent's block that are content only (AD13, an allowlist):
 * a change to any other key, an unknown or a future key included, is a
 * change of the agent's permission lines and needs manage on its file. Each
 * key of `AGENT_BLOCK_KEYS_V3` (manifest-schema) is classified:
 * - content: `title`, `description`, `color`, `primary` (the sidebar only),
 *   `mode` and `hidden` (deprecated: read as `primary`, or nothing),
 *   `prompt`, `model`, `variant`, `temperature`, `top_p`, `steps` (model
 *   tuning), `context` (how a full context searches its own session's
 *   record);
 * - the skills list (`skills`, {@link AGENT_WRITE_KEYS}): no permission
 *   line, write changes it (M4, AD39), and adding a skill also needs read on
 *   that skill, as giving an agent any other config file does ({@link readsAdded});
 * - permission lines (not listed): `run` and `timeout` (a program agent runs
 *   a shell command with the project's secrets), `tool_permissions` (the
 *   tool policy; its old name `permission`, AD93), `enabled`, `codemode`, `options` (free-form provider options),
 *   `prompt_file` (which config file becomes the prompt: one the writer may
 *   not read), `tools`, `subagents`, `commands`, `extensions`,
 *   `connectors`, `connectors_required`, `policy_sets`, `secrets`, `apps`,
 *   `kortix_permissions`, `environment` (the sandbox and its network),
 *   `space` (the instructions and memory it reads), and every retired key
 *   (`env`, `file`, `disable`, …).
 */
export const AGENT_CONTENT_KEYS: ReadonlySet<string> = new Set([
  'title',
  'description',
  'color',
  'avatar',
  'primary',
  'mode',
  'hidden',
  'prompt',
  'model',
  'variant',
  'temperature',
  'top_p',
  'steps',
  'context',
]);

/**
 * The keys of an agent's block beside its content that write on its file
 * changes (Drive-style Access Plan A7.5; owner decision M4, PR #14147: "write
 * may change the prompt and the skills list"): the skills list. Every other
 * key that is not {@link AGENT_CONTENT_KEYS} is a permission line and needs
 * manage (AD13). User decision AD39 (2026-12-11): a change that gives an
 * agent a skill (or a prompt file, a tool, an extension, a command: A8.3)
 * also needs read on its file, at any level the writer has
 * ({@link readsAdded}, {@link treeReadLevel}): a session gets its
 * agent's own skills even where the agent's read on them is none (AD31), so
 * without it a writer would hand an agent files the writer cannot read.
 * Removing a skill needs write only.
 */
export const AGENT_WRITE_KEYS: ReadonlySet<string> = new Set(['skills']);

/** JSON with the keys of every object sorted: equal for equal YAML data. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v,
  );
}

/**
 * The `agents` map of one file's text: {} for no text, null when it does not
 * parse or holds no map there. `read`: the manifest parse (deprecated shapes
 * rewritten, as the runtime reads them), or the YAML as written.
 */
function agentBlocksOf(text: string | null, read: (text: string) => unknown = parseManifestText): Record<string, Record<string, unknown>> | null {
  if (text === null || !text.trim()) return {};
  try {
    const agents = (read(text) as Record<string, unknown> | null)?.agents;
    if (agents === undefined || agents === null) return {};
    if (typeof agents !== 'object' || Array.isArray(agents)) return null;
    return agents as Record<string, Record<string, unknown>>;
  } catch {
    return null;
  }
}

/**
 * Whether a change of one agent file from `before` to `after` (that file's
 * own text; null: absent) changes the permission lines of an agent it
 * declares (AD13, T19): every key but {@link AGENT_CONTENT_KEYS} and
 * {@link AGENT_WRITE_KEYS} (the skills list, M4), compared
 * per agent this file declares, on parsed values (key order and formatting
 * do not count), both as the runtime reads them (deprecated shapes
 * rewritten: `env` is `secrets`) and as written (a deprecated key the
 * runtime drops, such as `subagents`, still counts). An agent the change adds
 * changes them (its omitted lines are defaults, such as every secret), so
 * creating an agent needs manage and from write it is a suggestion (decision
 * AD44: the author of a new agent gets manage on it, so write must not
 * create); an agent it removes changes none (a removal narrows). A side that
 * does not parse changes them (fail closed).
 */
export function agentPermissionLinesChanged(before: string | null, after: string | null): boolean {
  return linesChanged(before, after, parseManifestText) || linesChanged(before, after, parseYamlRenamed);
}

/**
 * Agent keys renamed with the same value: old name → new name. The runtime
 * reads the old name as the new one, so a save that writes the new name for
 * the old one (every editor save heals the file) changes no permission line.
 * AD93: `permission` is `tool_permissions` (deprecation `agent-tool-permissions`).
 */
const RENAMED_AGENT_KEYS: Readonly<Record<string, string>> = { permission: 'tool_permissions' };

/**
 * The YAML as written, with only {@link RENAMED_AGENT_KEYS} read as their new
 * name, and only where the block does not hold the new name too (both keys:
 * a conflict the runtime refuses, compared as written).
 */
function parseYamlRenamed(text: string): unknown {
  const doc = parseYaml(text) as Record<string, unknown> | null;
  const agents = doc?.agents;
  if (!agents || typeof agents !== 'object' || Array.isArray(agents)) return doc;
  for (const block of Object.values(agents as Record<string, unknown>)) {
    if (!block || typeof block !== 'object' || Array.isArray(block)) continue;
    const entry = block as Record<string, unknown>;
    for (const [from, to] of Object.entries(RENAMED_AGENT_KEYS)) {
      if (!Object.hasOwn(entry, from) || Object.hasOwn(entry, to)) continue;
      entry[to] = entry[from];
      delete entry[from];
    }
  }
  return doc;
}

/**
 * An agent block with its Kortix permissions compared by meaning (AD95): the
 * old `kortix_permissions` list (or `kortix_cli`) and the permission rules of
 * its `kortix` set are one permission line, so a save that writes the same
 * permissions in the other form (the switch's conversion) changes none.
 * Any other change of either key still does, and so do two things the
 * meaning alone drops but the runtime reads:
 * - whether the `kortix` set runs as the agent's rule set
 *   (`kortixSetRunsAsRuleSet`): an empty set asks by default, a set of
 *   permission rules only is a list;
 * - a retired or people-only entry of the list: it grants nothing, but the
 *   runtime keeps it, so the list is not Off.
 */
function withKortixPermissionsByMeaning(block: Record<string, unknown>): Record<string, unknown> {
  const { kortix_permissions: _list, kortix_cli: _cli, policy_sets: sets, ...rest } = block;
  const policySets = policySetsWithoutPermissionRules(sets);
  // No set and a set of permission rules only both run no rule set: only a set that runs as one is marked.
  const kortixSet = sets && typeof sets === 'object' && !Array.isArray(sets) ? (sets as Record<string, unknown>).kortix : undefined;
  const list = block.kortix_permissions ?? block.kortix_cli;
  const kept = Array.isArray(list)
    ? list
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter((item) => RETIRED_KORTIX_PERMISSIONS.includes(item) || isHumanOnlyKortixPermission(item))
        .sort()
    : [];
  return {
    ...rest,
    ...(policySets === undefined ? {} : { policy_sets: policySets }),
    ...(kortixSet !== undefined && kortixSetRunsAsRuleSet(kortixSet) ? { kortix_set_runs_as_rule_set: true } : {}),
    kortix_permissions: agentBlockKortixPermissions(block),
    ...(kept.length > 0 ? { kortix_permissions_kept: kept } : {}),
  };
}

/** {@link agentPermissionLinesChanged} for one reading of the text (`agentBlocksOf`). */
function linesChanged(before: string | null, after: string | null, read: (text: string) => unknown): boolean {
  const was = agentBlocksOf(before, read);
  const now = agentBlocksOf(after, read);
  if (was === null || now === null) return true;
  for (const [name, block] of Object.entries(now)) {
    const old = Object.hasOwn(was, name) ? was[name] : undefined;
    if (!old || typeof old !== 'object' || !block || typeof block !== 'object') return true;
    const [a, b] = [withKortixPermissionsByMeaning(old), withKortixPermissionsByMeaning(block)];
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (AGENT_CONTENT_KEYS.has(key) || AGENT_WRITE_KEYS.has(key)) continue;
      if (canonical(a[key]) !== canonical(b[key])) return true;
    }
  }
  return false;
}

/** A skill or a file a change gives an agent (AD39), and the tree path the writer must read. */
export interface ReadAdded {
  /** The agent; `*`: not known, the manifest after the change does not read. */
  agent: string;
  /** What names it: the agent's skills, its `prompt_file`, or a tool, an extension or a command of its lists. */
  what: 'skill' | 'prompt' | 'tool' | 'extension' | 'command';
  /** Its name in the registry; `*`: every skill, those registered later too. A prompt: its path. */
  name: string;
  /** Whose read it asks: `/Config/skills/<slug>` (the read scope's name of the skill), `/Config/skills` for `*`, else the tree path that gives the file its level ({@link levelTreePath}). */
  tree: string;
  /** The skill's folder or the file, as the registry names it. Absent: `*`, or a skill the registry does not hold. */
  path?: string;
  /** Set when `tree` is the skill or the agent that declares `path`: the tree path the change itself names, for an answer to name. */
  given?: string;
}

const isTable = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** The parsed document of a manifest text; {} for no text, null when it does not parse. */
function manifestDocOf(text: string | null): Record<string, unknown> | null {
  if (text === null || !text.trim()) return {};
  try {
    const doc: unknown = parseManifestText(text);
    return isTable(doc) ? doc : null;
  } catch {
    return null;
  }
}

/**
 * The tree paths whose read opens skill `name` registered at repository
 * folder `folder`: `/Config/skills/<slug>`, the slug the read scope and IAM's skill
 * rule key it by (`skillId`, projects/lib/project-resources.ts: the path
 * below a `skills/` folder, else the name), and the path that gives its files
 * their level where that is another one: a folder outside the skills folders,
 * and one in a `skills` folder of another folder (`support/skills/<s>`).
 */
function skillTreesOf(name: string, folder: unknown, root: string): string[] {
  const path = typeof folder === 'string' ? folder.trim().replace(/\/+$/, '') : '';
  const slug = /(?:^|\/)skills\/(.+)$/.exec(path)?.[1];
  const tree = `${CONFIG_TREE.skills}/${slug ?? name}`;
  const own = path ? levelTreePath(path, root) : tree;
  return own === tree ? [tree] : [tree, own];
}

/** Whether a skills list selects every skill, those registered later too: `"*"`, `all`, a list that holds `"*"`, `{ exclude: [...] }`. */
const selectsEvery = (value: unknown): boolean => isEveryGrant(value) || excludedNamesV3(value) !== null;

/** The file a tool, an extension or a command of the registry runs or reads; null: none of this workspace (a Kortix tool, an npm package, an inline prompt). */
export const REGISTERED_FILE = {
  tool: (entry: unknown) => (typeof entry === 'string' && kortixToolRef(entry) === null ? entry : null),
  extension: (entry: unknown) => {
    const pi = isTable(entry) ? entry.pi : undefined;
    const source = isTable(pi) ? pi.source : pi;
    return typeof source === 'string' && !source.startsWith('npm:') ? source : null;
  },
  command: (entry: unknown) => (isTable(entry) && typeof entry.prompt_file === 'string' ? entry.prompt_file : null),
} as const;

/** The key of each registry, the same on the project and on an agent, and what an agent's omitted list selects. */
const REGISTRY_LISTS = [
  ['tool', 'tools', '*'],
  ['extension', 'extensions', 'none'],
  ['command', 'commands', 'none'],
] as const;

/** What agent `name` of manifest `doc` is given from the config: its own skills, its prompt file, and the files of its tools, extensions and commands. */
function readsOfAgent(doc: Record<string, unknown>, name: string, root: string): Array<Omit<ReadAdded, 'agent'>> {
  const agents = isTable(doc.agents) ? doc.agents : {};
  const block = Object.hasOwn(agents, name) ? agents[name] : undefined;
  if (!isTable(block)) return [];
  const skills = isTable(doc.skills) ? doc.skills : {};
  const out: Array<Omit<ReadAdded, 'agent'>> = [];
  for (const skill of new Set(grantedNamesV3(block.skills, Object.keys(skills)))) {
    if (skill.startsWith(KORTIX_SKILL_PREFIX)) continue;
    const folder = skills[skill];
    for (const tree of skillTreesOf(skill, folder, root)) out.push({ what: 'skill', name: skill, tree, ...(typeof folder === 'string' && folder.trim() ? { path: folder.trim() } : {}) });
  }
  const give = (what: 'prompt' | keyof typeof REGISTERED_FILE, entry: string, file: unknown) => {
    if (typeof file !== 'string' || !file.trim()) return;
    out.push({ what, name: entry, tree: levelTreePath(file.trim(), root), path: file.trim() });
  };
  if (typeof block.prompt_file === 'string') give('prompt', block.prompt_file, block.prompt_file);
  for (const [what, key, omitted] of REGISTRY_LISTS) {
    const registry = isTable(doc[key]) ? (doc[key] as Record<string, unknown>) : {};
    // A session loads every Kortix tool, whatever the list: one the registry points at a file of the workspace is each agent's.
    const replaced = what === 'tool' ? KORTIX_TOOL_NAMES : [];
    for (const entry of new Set([...grantedNamesV3(block[key] ?? omitted, Object.keys(registry)), ...replaced])) {
      if (Object.hasOwn(registry, entry)) give(what, entry, REGISTERED_FILE[what](registry[entry]));
    }
  }
  return out;
}

/**
 * Decision AD39: what a change gives its agents to read, from the merged
 * manifest text of each side (`CompiledVersion.manifest.content`; null: no
 * manifest). A session gets what its agent's file names, whatever the
 * agent's own level there, so whoever gives it must read it.
 *
 * For each agent at `after`: each workspace skill its list selects, its
 * prompt file, and each file a tool, an extension or a command of its lists
 * names, that the same agent did not have at `before`. Each side is read
 * against its own registry, so pointing a registered name at another folder
 * or file counts, and so does registering one that a list of every name then
 * selects. A Kortix skill or tool and an npm package are no workspace files
 * and ask nothing; nor does a file the change itself writes (`written`), as
 * its author knows what it says.
 *
 * A skills list that newly selects every skill, those registered later
 * included (`"*"`, `all`, a list that holds `"*"`, `{ exclude: [...] }`),
 * also adds `*`: read on `/Config/skills` itself. A skill the registry does not hold
 * takes `/Config/skills/<name>`. An agent new at `after` adds all it names. A
 * `before` that does not parse holds no agent; an `after` that does not parse
 * adds `*` (its validation refuses the change anyway). Pure.
 */
export function readsAdded(before: string | null, after: string | null, root: string, written: ReadonlySet<string> = new Set()): ReadAdded[] {
  if (before === after) return [];
  const now = manifestDocOf(after);
  if (now === null) return [{ agent: '*', what: 'skill', name: '*', tree: CONFIG_TREE.skills }];
  const was = manifestDocOf(before) ?? {};
  const skillsOf = (doc: Record<string, unknown>, agent: string) => {
    const block = isTable(doc.agents) && Object.hasOwn(doc.agents, agent) ? doc.agents[agent] : undefined;
    return isTable(block) ? block.skills : undefined;
  };
  const out: ReadAdded[] = [];
  for (const agent of Object.keys(isTable(now.agents) ? now.agents : {})) {
    const key = (read: Pick<ReadAdded, 'what' | 'tree' | 'path'>) => (read.what === 'skill' ? `skill ${read.tree}` : `file ${read.path}`);
    const had = new Set(readsOfAgent(was, agent, root).map(key));
    for (const read of readsOfAgent(now, agent, root)) {
      if (had.has(key(read)) || (read.what !== 'skill' && read.path !== undefined && written.has(read.path))) continue;
      out.push({ agent, ...read });
    }
    if (selectsEvery(skillsOf(now, agent)) && !selectsEvery(skillsOf(was, agent))) out.push({ agent, what: 'skill', name: '*', tree: CONFIG_TREE.skills });
  }
  return out;
}

/**
 * Decision AD39: the level of a principal at `tree`, a path of
 * {@link readsAdded} (`/Config/skills/<slug>`, `/Config/skills` itself, a file's tree
 * path): {@link configAccessLevel} there, with its write action (`writes`:
 * write), `project.file.read` (`fileRead`: read), IAM's skill or agent rule
 * (`closed`: the rule gives none, as the read scope hides the path), a seeded
 * agent's grants only, and its config grants capped by the key scope. The
 * level a read of those files answers.
 */
export function treeReadLevel(
  tree: string,
  f: Pick<LevelAccessFacts, 'kind' | 'root' | 'grants' | 'seeded' | 'keyScopes' | 'general'> & { writes: ReadonlySet<string>; fileRead: boolean; closed: boolean },
): PathLevel {
  const path = configTreeSource(tree, f.root);
  if (path === null) return 'none';
  const access: LevelAccessFacts = {
    kind: f.kind,
    root: f.root,
    grants: f.grants,
    fileRead: f.fileRead,
    ...(f.seeded ? { seeded: true } : {}),
    ...(f.keyScopes ? { keyScopes: f.keyScopes } : {}),
    ...(f.general ? { general: f.general } : {}),
  };
  return configAccessLevel(path, { writes: f.writes, hidden: () => f.closed }, access);
}

/** The code of a change held, or an accept refused, because it gives an agent a skill, a prompt file, a tool, an extension or a command that the writer, or the accepter, cannot read (AD39). */
export const SKILL_NOT_READABLE = 'skill_not_readable';

/**
 * The action a tree path's rule asks: `project.agent.write` under `/Config/agents`,
 * `project.skill.write` under `/Config/skills`, else the config path's beside root
 * manifest `root` ({@link configWriteAction}: `config/agents/` and
 * `config/skills/` for `config/kortix.yaml`, never looser than at the top).
 */
export function treeWriteAction(tree: string, root: string): ConfigWriteAction {
  if (pathWithinFolder(tree, CONFIG_TREE.agents)) return PROJECT_ACTIONS.PROJECT_AGENT_WRITE;
  if (pathWithinFolder(tree, CONFIG_TREE.skills)) return PROJECT_ACTIONS.PROJECT_SKILL_WRITE;
  return configWriteAction(tree.slice(CONFIG_TREE.config.length + 1), root);
}

/**
 * With `path_access` on, why the text of agent file `tree` (`/Config/agents/<n>.yaml`)
 * may not be saved, or null: it declares exactly one agent, keyed `<n>`.
 * The level of an agent file is keyed on its name ({@link agentOfTree}), so
 * a file that declares another agent, or several, would let a writer of one
 * agent edit another. `agentFileIssues` (manifest-schema) warns about the
 * same shapes when the flag is off. Null text: no file. A text that does not
 * parse: the validation of the save answers it.
 */
export function agentFileDeclarationIssue(tree: string, text: string | null): string | null {
  const name = agentOfTree(tree);
  if (name === null || text === null) return null;
  const blocks = agentBlocksOf(text);
  if (blocks === null) return null;
  const declared = Object.keys(blocks);
  if (declared.length === 1 && declared[0] === name) return null;
  const what = declared.length === 0 ? 'no agent' : declared.map((agent) => `"${agent}"`).join(', ');
  return `${tree} is an agent file: it declares exactly one agent, keyed "${name}". It declares ${what}.`;
}

/** The tree path of skill folder `slug`: `/Config/skills/<slug>`. */
export function skillTreePath(slug: string): string {
  return `${CONFIG_TREE.skills}/${slug}`;
}

/** One principal's facts for the write decision (PR4): loaded once per request, then pure. */
export interface WriteLevelFacts {
  kind: ConfigPrincipalKind;
  /** The root manifest's path: its agent folder holds the agent files. */
  root: string;
  /** The config grants that reach the principal. */
  grants: readonly Pick<FolderGrant, 'path' | 'level'>[];
  /** IAM's answer for each config write action the decision asks. */
  may: ConfigMay;
  /** An agent: whether it may automerge (`agentMayAutomerge`); its live rule writes only then (T3). */
  automerge: boolean;
  /** An agent: its own name; its own file takes no AD20 check. */
  agent: string | null;
  /** An agent: whether it holds at least agent `name` ({@link agentHoldsAgent}, AD20). */
  holds: (name: string) => boolean;
  /**
   * The agents whose `prompt_file` names config path `path`, in the manifest
   * before or after the change: that file is theirs for AD20 and AD28,
   * wherever it lives (`prompts/b.md` as `agents/b.md`). Absent: none.
   */
  promptOwners?: (path: string) => readonly string[];
  /** The workspace was seeded (A2.3, {@link ConfigAccessFacts.seeded}): an agent's level is its grants only. */
  seeded?: boolean;
  /** The acting key's scope: it caps what a grant gives ({@link grantWithinScope}). */
  keyScopes?: KeyScopes | null;
  /**
   * An activated agent session with no agent grant: AD20 and AD28 have no
   * grant of its to compare, so it holds no other agent (fail closed; `holds`
   * answers false). Its own agent's file keeps the normal rule.
   */
  ungoverned?: boolean;
  /** Stored general access ({@link ConfigAccessFacts.general}): a person's or a borrowed session's rule. */
  general?: GeneralAccess;
  /** A borrowed session another person reaches ({@link ConfigAccessFacts.othersReach}): capped at read. */
  othersReach?: boolean;
}

/**
 * The level at tree path `tree` from the principal's rule and its grants:
 * write when IAM grants the path's action ({@link treeWriteAction}; an
 * agent also needs automerge, T3), manage for `/Config/agents` with
 * `project.agent.write`, else read; a grant raises it, at most to read where
 * the acting key's scope leaves the action out ({@link grantWithinScope}).
 * A seeded agent has no rule: its grants decide (A2.3). `tree` is a level
 * tree path ({@link levelTreePath}). No borrowed cap and no AD20.
 */
export function treeLevel(tree: string, f: Pick<WriteLevelFacts, 'kind' | 'grants' | 'may' | 'automerge' | 'root' | 'seeded' | 'keyScopes' | 'general'>): PathLevel {
  const action = treeWriteAction(tree, f.root);
  const general = generalOf(f);
  const writes = !general && f.may(action) && (f.kind !== 'agent' || f.automerge);
  return ruleLevel({
    tree: tree,
    action,
    seeded: f.kind === 'agent' && f.seeded === true,
    general,
    keyScopes: f.keyScopes,
    generalFloor: WRITE_DECISION_PERSON_FLOOR,
    live: () =>
      !writes
        ? 'read'
        : action === PROJECT_ACTIONS.PROJECT_AGENT_WRITE && pathWithinFolder(tree, CONFIG_TREE.agents)
          ? 'manage'
          : 'write',
    granted: grantWithinScope(grantLevel(f.grants, tree), tree, action, f.keyScopes),
  });
}

/**
 * Design question (Drive-style Access Plan A2.12, day-one parity): the level
 * a person's stored general access gives in the write decision
 * ({@link treeLevel}) where it gives none. The live rule's write decision
 * gives a person who does not write read on every config path: the read gate
 * in front (`configLevelReads`, `config-write-gate.ts`) decides who may see a
 * path. Stored general access keeps that floor, so a change the gate let
 * through and that also needs a path the person does not see (AD37's cleared
 * folder, the agent folder of a removed skill) is a suggestion, as today,
 * never a 403. Read never saves: a person with the level accepts it. The
 * read gate, the tree and the access view take the stored level as is, and
 * so does a path the change names itself ({@link opensNothing}: 403).
 */
const WRITE_DECISION_PERSON_FLOOR: PathLevel = 'read';

/**
 * Whether the stored access of `f`'s principal opens nothing at config path
 * `path`: no general access and no grant reaches it, whatever
 * {@link WRITE_DECISION_PERSON_FLOOR} reads there. False where the live rule
 * decides (no stored general access; an agent of a workspace never seeded).
 */
export function opensNothing(path: string, f: Pick<WriteLevelFacts, 'kind' | 'grants' | 'root' | 'seeded' | 'general'>): boolean {
  const general = generalOf(f);
  if (!general && !(f.kind === 'agent' && f.seeded === true)) return false;
  const tree = levelTreePath(path, f.root);
  return maxLevel(general ? personRule(tree, general) : 'none', grantLevel(f.grants, tree)) === 'none';
}

/**
 * The level of `f`'s principal at config path `path` with `path_access` on
 * (PR4): {@link treeLevel} at its level tree path ({@link levelTreePath}: an
 * agent's prompt takes its agent file's level, a `/Config` grant never opens
 * it), and read for an agent's write of another agent's file or prompt it
 * does not hold (AD20). A borrowed session (My Kortix) has its person's
 * level (AD85), capped at read while another person reaches it
 * ({@link REACHED_BORROWED_LEVEL_CAP}).
 */
export function writeLevel(path: string, f: WriteLevelFacts): PathLevel {
  const tree = levelTreePath(path, f.root);
  let level = treeLevel(tree, f);
  if (f.kind === 'borrowed' && f.othersReach) level = minLevel(level, REACHED_BORROWED_LEVEL_CAP);
  if (f.kind === 'agent' && pathLevelAtLeast(level, 'write') && fileAgents(path, tree, f).some((target) => target !== f.agent && !f.holds(target))) return 'read';
  return level;
}

/** The agents config path `path` (level tree path `tree`) belongs to: the agent of its agent file, and every agent whose `prompt_file` it is. */
export function fileAgents(path: string, tree: string, f: Pick<WriteLevelFacts, 'promptOwners'>): string[] {
  const own = agentOfTree(tree);
  return [...new Set([...(own === null ? [] : [own]), ...(f.promptOwners?.(path) ?? [])])];
}
