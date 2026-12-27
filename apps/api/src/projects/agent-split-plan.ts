/**
 * The split that turning `path_access` on runs first (Drive-style Access
 * Plan A1.2), as a pure function: the config files in, the version to save
 * out. `agent-split.ts` reads the files from the config volume head and
 * saves the version.
 *
 * What the version holds:
 * - every agent declared anywhere (the root manifest or a file it imports)
 *   in `agents/<name>.yaml` beside the root, holding only
 *   `agents: { <name>: <block> }`. An agent alone in `agents/<name>.yml`
 *   keeps that file;
 * - a `prompt_file` (a `.md` file that exists) read and written inline as
 *   `prompt`: its body, without frontmatter, as the compile reads it. Two
 *   agents that name one file get one copy each. The file is removed in the
 *   same version unless the manifest still names it after the split, it is
 *   a root instruction file, or it is under `skills/`
 *   (`promptFileStillNeeded`). A prompt file that does not exist, or holds no prompt, stays
 *   `prompt_file` (the agent compiles off before and after);
 * - every connector, trigger, app, environment, tool, command and extension
 *   (decision AD91) in its own file (manifest-schema `resourceFilePath`):
 *   `connectors/<slug>/connector.yaml`, `triggers/<slug>.yaml`,
 *   `app-configs/<slug>.yaml`, `environments/<name>.yaml`, `tools/<name>.yaml`,
 *   `commands/<name>.yaml`, `extensions/<name>.yaml`. An entry alone in its
 *   own file spelled `.yml` keeps it. Each move is listed (`moves`): the
 *   switch gives each new file the config grants of the file the entry left
 *   (`resource-split-grants.ts`);
 * - the root's `imports` with the entry `agents/` and each one-file entry
 *   (`triggers/`, `connectors/<slug>/connector.yaml`, …; added once). An
 *   imported file left with no key is removed, with the root's entry that
 *   named only it. Every root key (`default_agent`, `project`, `env`,
 *   `policies`, `skills`, …) stays in the root; the root keeps its comments
 *   (`rewriteManifestText`).
 *
 * The plan refuses, and nothing is saved (`AgentSplitRefusal`):
 * - 409 `agent_split_no_manifest`: the version has no manifest;
 * - 409 `agent_split_legacy_manifest`: `kortix.toml` or `kortix_version` 1 or 2
 *   (the switch to the config volume converts it first, `config-switch/convert.ts`);
 * - 409 `agent_split_manifest_invalid`: the manifest or an import does not read;
 * - 409 `agent_name_not_file_stem`: an agent name the manifest's name rule
 *   (`SLUG_RE`) refuses, so no file name is invented for it;
 * - 409 `resource_name_not_file_stem`: the same for any other entry, and a
 *   list entry with no `slug`;
 * - 409 `agent_split_path_taken`: the agent folder, or a folder a one-file
 *   import names, holds a YAML file the manifest does not import (or one
 *   stands at a connector's own file). The split would overwrite it, or the
 *   new import would take it in;
 * - 413 `agent_split_too_large`: the manifest and its imports would hold more
 *   than `YAML_TEXT_MAX_CHARS` characters with the prompts inline;
 * - 422 `agent_split_invalid`: the tree after the split does not read
 *   (a stray YAML file under `agents/` that the new import takes in);
 * - 409 `agent_split_access_unexpressible`: an access row of a declared agent
 *   cannot be written into its YAML (`agent-split-access.ts`, M5); the
 *   answer lists each `{ agent, connector, account, reason }`;
 * - 500 `agent_split_changes_rules`: with the access rows in the YAML, what an
 *   agent may do on a connector would change (`effectiveAccess`);
 * - 500 `agent_split_changes_agents`: the compiled config of an agent would
 *   change. The compile (`compileAgentConfig`, the config release compile)
 *   runs on both trees; they must match. Two parts may differ and still
 *   match: the order of agents (a folder import merges them in path order)
 *   and the `line`/`column` of a manifest error (the merged read of an
 *   imported manifest has none). `etagUnchanged` says whether the compiled
 *   JSON, and so `agentConfigEtag`, stays byte for byte.
 * With `access` (the switch passes it), the project's access rows move into
 * the agents' blocks in the same version (`moveAccessIntoAgents`).
 * Each agent's `kortix_permissions` becomes permission rules of its own set
 * on `kortix` in the same version (AD95, `kortixPermissionsAsRules`): a
 * workspace with Drive-style access holds its agents' Kortix permissions as
 * rules. The conversion is exact or keeps the key, and the split refuses
 * (500 `agent_split_changes_agents`) when an agent's permissions would read
 * differently after it.
 * A tree already in this layout, whose YAML already says what the rows say,
 * plans `unchanged`: no version.
 */
import {
  ManifestImportError,
  ONE_FILE_LIST_COLLECTIONS,
  RESOURCE_COLLECTIONS,
  RESOURCE_NOUNS,
  YAML_TEXT_MAX_CHARS,
  frontmatterBody,
  hasManifestImports,
  agentBlockKortixPermissions,
  isResourceFileStem,
  isTable,
  kortixPermissionsAsRules,
  legacyFormatOf,
  parseManifestText,
  resolveManifestImportsSync,
  resourceFilePath,
  resourceFolderOf,
  resourceImportEntry,
  safeAgentFile,
  sameKortixPermissions,
  usableManifest,
  validateManifest,
  type ManifestImportReaderSync,
  type OneFileCollection,
  type ResolvedManifest,
  type ResourceCollection,
} from '@kortix/manifest-schema';
import { changedAccess, effectiveAccess, moveAccessIntoAgents, type AccessMove, type SplitAccessInput } from './agent-split-access';
import { agentFilePath, agentFilesFolder, entryIds, isAgentFileStem, placeEntries, promptFileStillNeeded, renderManifestFile, sameData, withImportEntries, type AgentFileWrite, type EntryTargets } from './agent-files';
import { configReferences, referencePath } from './config-source/config-paths';
import { compileAgentConfig } from './lib/compile-agent-config';

/** The message of the version the split saves when it moves agents only. */
export const AGENT_SPLIT_MESSAGE = 'Move each agent into its own file';
/** The message of the version the split saves when it moves any other resource (AD91). */
export const RESOURCE_SPLIT_MESSAGE = 'Move each agent, connector, trigger and other resource into its own file';

/** The message of the version the switch converts an old manifest format in, before the split (config-switch/convert.ts). */
export const CONFIG_CONVERSION_MESSAGE = 'Convert the config to the current format';

/** One entry the split moves out of the file that declared it (AD91): the switch copies that file's config grants to its new file. */
export interface ResourceMove {
  key: ResourceCollection;
  id: string;
  /** The file that declared it before. */
  from: string;
  /** Its own file after. */
  to: string;
}

export type AgentSplitCode =
  | 'agent_split_no_manifest'
  | 'agent_split_legacy_manifest'
  | 'agent_split_manifest_invalid'
  | 'agent_name_not_file_stem'
  | 'resource_name_not_file_stem'
  | 'agent_split_path_taken'
  | 'agent_split_too_large'
  | 'agent_split_invalid'
  | 'agent_split_access_unexpressible'
  | 'agent_split_changes_rules'
  | 'agent_split_changes_agents';

export interface AgentSplitRefusal {
  status: 'refused';
  httpStatus: 409 | 413 | 422 | 500;
  code: AgentSplitCode;
  error: string;
  detail?: Record<string, unknown>;
}

export interface AgentSplitInput {
  /** The root manifest path (`kortix.yaml`, or the project's `manifest_path`). */
  rootPath: string;
  /**
   * Repository-relative path → text of every file the split reads: the root,
   * each file its imports name (every YAML file under an imported folder),
   * and every YAML file under the agent folder. A path not here does not exist.
   */
  files: ReadonlyMap<string, string>;
  /** `prompt_file` as an agent names it → the file's text, for each one that exists. */
  prompts: ReadonlyMap<string, string>;
  /** The project's access rows (M5). Absent: the plan moves no access. */
  access?: SplitAccessInput;
  /** Every path under the one-file folders but the agent folder (AD91): where the moved entries' grants stand (`resource-split-grants.ts`). */
  held?: readonly string[];
}

/** What the access move did: rows now in YAML, rows of undeclared agents, and the own sets that went inline. */
export type AgentSplitAccessSummary = Pick<AccessMove, 'moved' | 'skipped' | 'inlined'>;

export type AgentSplitPlan =
  | { status: 'unchanged'; agents: number; access?: AgentSplitAccessSummary }
  | {
      status: 'split';
      files: AgentFileWrite[];
      removes: string[];
      /** Every agent, now each in its file. */
      agents: string[];
      /** Every other entry the split moved into its own file (AD91). */
      moves: ResourceMove[];
      /** The version's message: {@link AGENT_SPLIT_MESSAGE}, or {@link RESOURCE_SPLIT_MESSAGE} when it moves more than agents. */
      message: string;
      /** The agents whose `prompt_file` went inline. */
      inlined: string[];
      /** The agents whose `kortix_permissions` became permission rules of their `kortix` set (AD95). */
      permissionRules: string[];
      /** Prompt files that went inline and stay (still named, or an instruction file). */
      keptPromptFiles: string[];
      /** The compiled config is the same JSON before and after: `agentConfigEtag` does not change. */
      etagUnchanged: boolean;
      access?: AgentSplitAccessSummary;
    }
  | AgentSplitRefusal;

function refused(httpStatus: AgentSplitRefusal['httpStatus'], code: AgentSplitCode, error: string, detail?: Record<string, unknown>): AgentSplitRefusal {
  return { status: 'refused', httpStatus, code, error, ...(detail ? { detail } : {}) };
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The import reader over `files`: a path lists itself, or every file under it. */
function treeReader(files: ReadonlyMap<string, string>): ManifestImportReaderSync {
  return {
    list: (path) => [...files.keys()].filter((p) => p === path || p.startsWith(`${path}/`)).map((p) => ({ path: p })),
    read: (path) => {
      const text = files.get(path);
      if (text === undefined) throw new ManifestImportError(`${path} is not in the config`);
      return text;
    },
  };
}

/** The root at `rootPath` with its imports resolved over `files`. Throws a syntax or import error. */
function resolveTree(rootPath: string, rootText: string, files: ReadonlyMap<string, string>): ResolvedManifest {
  return resolveManifestImportsSync({ path: rootPath, raw: parseManifestText(rootText), text: rootText }, treeReader(files));
}

/** The manifest as read, with its agent names; a refusal when it does not read. */
function readBefore(input: AgentSplitInput): { resolved: ResolvedManifest; names: string[] } | AgentSplitRefusal {
  const text = input.files.get(input.rootPath);
  if (text === undefined) return refused(409, 'agent_split_no_manifest', `The config has no ${input.rootPath}: there is no agent to move.`);
  const legacy = `${input.rootPath} is in a legacy format. Turn config_volume on again (or run the script with --switch): it converts the config first.`;
  if (/\.toml$/i.test(input.rootPath)) return refused(409, 'agent_split_legacy_manifest', legacy);
  let resolved: ResolvedManifest;
  try {
    resolved = resolveTree(input.rootPath, text, input.files);
  } catch (err) {
    return refused(409, 'agent_split_manifest_invalid', `${input.rootPath} does not read: ${message(err)}. Fix it, then turn path_access on again.`);
  }
  if (legacyFormatOf(resolved.files[0]!.raw)) return refused(409, 'agent_split_legacy_manifest', legacy);
  const agents = resolved.raw.agents;
  if (agents !== undefined && agents !== null && !isTable(agents)) {
    return refused(409, 'agent_split_manifest_invalid', `\`agents\` in ${input.rootPath} is not a map of agent name to agent. Fix it, then turn path_access on again.`);
  }
  for (const key of RESOURCE_COLLECTIONS) {
    const value = resolved.raw[key];
    if (value === undefined || value === null) continue;
    const list = ONE_FILE_LIST_COLLECTIONS.has(key);
    if (list ? !Array.isArray(value) : !isTable(value)) {
      return refused(409, 'agent_split_manifest_invalid', `\`${key}\` in ${input.rootPath} is not ${list ? 'a list' : 'a map'}. Fix it, then turn path_access on again.`);
    }
  }
  return { resolved, names: isTable(agents) ? Object.keys(agents) : [] };
}

/** Each agent block with its existing `.md` `prompt_file` written inline as `prompt`, in the key's place. */
function inlinePrompts(agents: Record<string, unknown>, prompts: ReadonlyMap<string, string>): { agents: Record<string, unknown>; inlined: string[]; files: string[] } {
  const out: Record<string, unknown> = {};
  const inlined: string[] = [];
  const files: string[] = [];
  for (const [name, block] of Object.entries(agents)) {
    const file = isTable(block) ? block.prompt_file : undefined;
    const text = typeof file === 'string' && safeAgentFile(file) ? prompts.get(file) : undefined;
    // An inline `prompt` wins over `prompt_file` in the compile: such a block stays as it is. An empty prompt file
    // stays named too, as a missing one does: inline, an empty prompt compiles otherwise.
    if (!isTable(block) || block.prompt !== undefined || text === undefined || frontmatterBody(text).trim() === '') {
      out[name] = block;
      continue;
    }
    out[name] = Object.fromEntries(Object.entries(block).map(([key, value]) => (key === 'prompt_file' ? ['prompt', frontmatterBody(text)] : [key, value])));
    inlined.push(name);
    files.push(file as string);
  }
  return { agents: out, inlined, files };
}

/** The root content: `kortix_version` is never written, as every manifest writer drops it. */
function renderRoot(raw: Record<string, unknown>, text: string): string {
  const { kortix_version: _obsolete, ...out } = raw;
  return renderManifestFile(out, text);
}

/** What one split decided, before its checks. */
interface Drafted {
  before: ResolvedManifest;
  names: string[];
  targets: EntryTargets;
  moves: ResourceMove[];
  written: AgentFileWrite[];
  removes: string[];
  inlined: string[];
  promptFiles: string[];
  access: AgentSplitAccessSummary | undefined;
  permissionRules: string[];
}

/** The entries of each collection besides agents, by id, in order (AD91). An entry with no slug counts as `''`. */
function resourceEntries(raw: Record<string, unknown>): Array<[ResourceCollection, string[]]> {
  return RESOURCE_COLLECTIONS.map((key) => [key, entryIds(raw, key)] as [ResourceCollection, string[]]).filter(([, ids]) => ids.length > 0);
}

/**
 * The YAML files a one-file import would take in that the root does not
 * import yet: under `agents/` and each folder a folder entry imports
 * (`triggers/`, …), and at each connector's own file. The split would
 * overwrite them, or the new import would read them as manifest files.
 */
function takenPaths(input: AgentSplitInput, resolved: ResolvedManifest, connectorFiles: readonly string[]): string[] {
  const imported = new Set(resolved.files.map((file) => file.path));
  const folders = [agentFilesFolder(input.rootPath), ...RESOURCE_COLLECTIONS.filter((key) => key !== 'connectors').map((key) => resourceFolderOf(input.rootPath, key))];
  const connectors = new Set(connectorFiles);
  return [...input.files.keys()].filter(
    (path) => !imported.has(path) && /\.ya?ml$/i.test(path) && (folders.some((folder) => path.startsWith(`${folder}/`)) || connectors.has(path)),
  );
}

/** Plan the split of `input`; see the header. */
export function planAgentSplit(input: AgentSplitInput): AgentSplitPlan {
  const read = readBefore(input);
  if ('status' in read) return read;
  const { resolved, names } = read;
  const others = resourceEntries(resolved.raw);
  if (names.length === 0 && others.length === 0) return { status: 'unchanged', agents: 0 };
  const bad = names.filter((name) => !isAgentFileStem(name));
  if (bad.length > 0) {
    return refused(409, 'agent_name_not_file_stem', `${bad.length} agent name(s) cannot be a file name (lowercase letters, digits, "-" and "_" only): ${bad.slice(0, 5).join(', ')}. Rename them, then turn path_access on again.`, {
      agents: bad.slice(0, 50),
    });
  }
  // AD91: every other entry needs a name that can be its file's.
  const unnamed = others.flatMap(([key, ids]) => ids.filter((id) => !isResourceFileStem(id)).map((id) => `${key}: ${id === '' ? '(no slug)' : id}`));
  if (unnamed.length > 0) {
    return refused(409, 'resource_name_not_file_stem', `${unnamed.length} entr${unnamed.length === 1 ? 'y has' : 'ies have'} no name that can be a file name (lowercase letters, digits, "-" and "_" only): ${unnamed.slice(0, 5).join(', ')}. Name or rename them, then turn path_access on again.`, {
      entries: unnamed.slice(0, 50),
    });
  }
  const folder = agentFilesFolder(input.rootPath);
  const connectorFiles = others.flatMap(([key, ids]) => (key === 'connectors' ? ids.map((id) => resourceFilePath(input.rootPath, key, id)) : []));
  const taken = takenPaths(input, resolved, connectorFiles);
  if (taken.length > 0) {
    const where = names.length > 0 && others.length === 0 ? `${folder}/` : 'The one-file folders';
    return refused(409, 'agent_split_path_taken', `${where} hold${where.endsWith('/') ? 's' : ''} ${taken.length} YAML file(s) ${input.rootPath} does not import: ${taken.slice(0, 5).join(', ')}. Move or import them, then turn path_access on again.`, {
      paths: taken.slice(0, 50),
    });
  }
  const prompted = names.length > 0 ? inlinePrompts(resolved.raw.agents as Record<string, unknown>, input.prompts) : { agents: undefined, inlined: [], files: [] };
  const { inlined, files: promptFiles } = prompted;
  const moved = input.access && prompted.agents ? moveAccessIntoAgents(prompted.agents, resolved.raw.connectors, input.access) : null;
  if (moved && !moved.ok) {
    const rows = moved.refusals.slice(0, 50);
    const named = rows.slice(0, 5).map((row) => `${row.agent} on ${row.connector} (${row.reason})`).join(', ');
    const reasons: Record<string, number> = {};
    for (const row of moved.refusals) reasons[row.reason] = (reasons[row.reason] ?? 0) + 1;
    return refused(409, 'agent_split_access_unexpressible', `${moved.refusals.length} access row(s) cannot be written into the agents' files: ${named}. Fix them with path_access off (give the agent an active account and a rule set its connector declares), then turn path_access on again.`, {
      rows,
      reasons,
    });
  }
  const declared = moved ? moved.move.agents : prompted.agents;
  const converted = declared ? withKortixPermissionRules(declared) : { agents: undefined, names: [] };
  const agents = converted.agents;
  const access: AgentSplitAccessSummary | undefined = moved ? { moved: moved.move.moved, skipped: moved.move.skipped, inlined: moved.move.inlined } : undefined;
  const targets: EntryTargets = {};
  const agentTargets = new Map(
    names.map((name) => {
      const yml = `${folder}/${name}.yml`;
      return [name, resolved.origins.agents[name] === yml ? yml : agentFilePath(input.rootPath, name)] as const;
    }),
  );
  if (agentTargets.size > 0) targets.agents = agentTargets;
  const imports: string[] = names.length > 0 ? [`${folder}/`] : [];
  const moves: ResourceMove[] = [];
  const reused: string[] = [];
  for (const [key, ids] of others) {
    const byId = new Map<string, string>();
    for (const id of ids) {
      const own = resourceFilePath(input.rootPath, key, id);
      // An entry alone in its own file spelled `.yml` keeps that file.
      const from = resolved.origins[key][id] ?? input.rootPath;
      const to = from === own.replace(/\.yaml$/, '.yml') ? from : own;
      // A file already at the own path of an entry that moves holds other config: the entry would take its grants.
      if (from !== to && input.files.has(to)) reused.push(to);
      byId.set(id, to);
      imports.push(resourceImportEntry(input.rootPath, key, id));
      if (from !== to) moves.push({ key, id, from, to });
    }
    targets[key] = byId;
  }
  if (reused.length > 0) {
    // AD91: config grants stand on paths (`resource-split-grants.ts`), so a moved entry never takes over a file that is there.
    return refused(409, 'agent_split_path_taken', `${reused.length} file(s) at the own file of an entry that moves already hold other config: ${reused.slice(0, 5).join(', ')}. The entry would take the grants of that file. Move or rename them, then turn path_access on again.`, {
      paths: reused.slice(0, 50),
    });
  }
  const rootText = input.files.get(input.rootPath)!;
  const merged = { ...resolved.raw, ...(agents ? { agents } : {}), ...(moved?.move.inlined.length ? { connectors: moved.move.connectors } : {}) };
  const next = withImportEntries(resolved.files[0]!.raw, merged, imports);
  const placement = placeEntries(resolved, next, targets);
  const written: AgentFileWrite[] = [];
  if (placement.rootChanged) written.push({ path: input.rootPath, content: renderRoot(placement.root, rootText) });
  for (const file of placement.files) {
    const content = renderManifestFile(file.raw, file.text);
    if (content !== input.files.get(file.path)) written.push({ path: file.path, content });
  }
  if (written.length === 0 && placement.removes.length === 0) {
    // Nothing to write: the YAML must already say what the rows say.
    const changes = input.access ? accessChanges(resolved.raw, resolved.raw, input.access) : null;
    return changes ?? { status: 'unchanged', agents: names.length, ...(access ? { access } : {}) };
  }
  return checkedSplit(input, { before: resolved, names, targets, written, removes: placement.removes, inlined, promptFiles, access, permissionRules: converted.names, moves });
}

/**
 * The agents with each `kortix_permissions` written as permission rules of
 * its own set on `kortix` (AD95, `kortixPermissionsAsRules`: exact, or the
 * key stays), and the names of the agents it changed.
 */
function withKortixPermissionRules(agents: Record<string, unknown>): { agents: Record<string, unknown>; names: string[] } {
  const out: Record<string, unknown> = {};
  const names: string[] = [];
  for (const [name, block] of Object.entries(agents)) {
    const rules = isTable(block) ? kortixPermissionsAsRules(block) : null;
    if (rules) names.push(name);
    out[name] = rules ?? block;
  }
  return { agents: out, names };
}

/** The agents whose Kortix permissions read differently in `after` than in `before` (`agentBlockKortixPermissions`). */
function changedKortixPermissions(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  const table = (value: unknown) => (isTable(value) ? value : {});
  const [was, now] = [table(before.agents), table(after.agents)];
  return Object.keys(was).filter((name) => !sameKortixPermissions(agentBlockKortixPermissions(table(was[name])), agentBlockKortixPermissions(table(now[name]))));
}

/** The tree after the draft: read again, its prompt files decided, and its compile compared with the one before. */
function checkedSplit(input: AgentSplitInput, draft: Drafted): AgentSplitPlan {
  const after = new Map(input.files);
  for (const path of draft.removes) after.delete(path);
  for (const file of draft.written) after.set(file.path, file.content);
  const chars = importedChars(input.rootPath, draft.before, after, new Set(draft.removes), draft.written);
  if (chars > YAML_TEXT_MAX_CHARS) {
    return refused(413, 'agent_split_too_large', `With every prompt inline, ${input.rootPath} and its imports would hold ${chars.toLocaleString('en-US')} characters, more than the ${YAML_TEXT_MAX_CHARS.toLocaleString('en-US')} Kortix reads. Shorten the longest prompts, then turn path_access on again.`, {
      chars,
      limit_chars: YAML_TEXT_MAX_CHARS,
    });
  }
  let resolved: ResolvedManifest;
  try {
    resolved = resolveTree(input.rootPath, after.get(input.rootPath)!, after);
  } catch (err) {
    return refused(422, 'agent_split_invalid', `After the split, ${input.rootPath} would not read: ${message(err)}. Nothing was saved.`);
  }
  const misplaced = draft.names.filter((name) => resolved.origins.agents[name] !== draft.targets.agents?.get(name));
  if (misplaced.length > 0) {
    return refused(422, 'agent_split_invalid', `After the split, ${misplaced.length} agent(s) would not be in their own file: ${misplaced.slice(0, 5).join(', ')}. Nothing was saved.`, { agents: misplaced.slice(0, 50) });
  }
  const strays = RESOURCE_COLLECTIONS.flatMap((key) => [...(draft.targets[key] ?? new Map<string, string>())].filter(([id, path]) => resolved.origins[key][id] !== path).map(([id]) => `${RESOURCE_NOUNS[key]} ${id}`));
  if (strays.length > 0) {
    return refused(422, 'agent_split_invalid', `After the split, ${strays.length} entr${strays.length === 1 ? 'y' : 'ies'} would not be in their own file: ${strays.slice(0, 5).join(', ')}. Nothing was saved.`, { entries: strays.slice(0, 50) });
  }
  const named = configReferences(resolved.raw, resolved.files.slice(1).map((file) => file.path));
  const kept = new Set<string>();
  const promptRemoves = new Set<string>();
  for (const value of draft.promptFiles) {
    const path = referencePath(value);
    if (!path) continue;
    if (promptFileStillNeeded(path, named)) kept.add(path);
    else promptRemoves.add(path);
  }
  const beforeSet = compiledAgentSet(hasManifestImports(draft.before.files[0]!.raw) ? draft.before.raw : input.files.get(input.rootPath)!, input.prompts);
  const afterSet = compiledAgentSet(resolved.raw, input.prompts);
  const changed = changedParts(beforeSet, afterSet);
  if (changed.agents.length > 0 || changed.keys.length > 0) {
    return refused(500, 'agent_split_changes_agents', `The split would change the compiled config (${[...changed.agents.map((a) => `agent ${a}`), ...changed.keys].slice(0, 5).join(', ')}). Nothing was saved.`, changed);
  }
  const permissionsChanged = changedKortixPermissions(draft.before.raw, resolved.raw);
  if (permissionsChanged.length > 0) {
    return refused(500, 'agent_split_changes_agents', `The split would change the Kortix permissions of ${permissionsChanged.slice(0, 5).map((a) => `agent ${a}`).join(', ')}. Nothing was saved.`, {
      agents: permissionsChanged.slice(0, 50),
      keys: ['kortix_permissions'],
    });
  }
  const changes = input.access ? accessChanges(draft.before.raw, resolved.raw, input.access) : null;
  if (changes) return changes;
  return {
    status: 'split',
    files: draft.written,
    removes: [...draft.removes, ...promptRemoves],
    agents: draft.names,
    moves: draft.moves,
    message: draft.moves.length > 0 ? RESOURCE_SPLIT_MESSAGE : AGENT_SPLIT_MESSAGE,
    inlined: draft.inlined,
    permissionRules: draft.permissionRules,
    keptPromptFiles: [...kept],
    etagUnchanged: beforeSet === afterSet,
    ...(draft.access ? { access: draft.access } : {}),
  };
}

/**
 * 500 `agent_split_changes_rules` when what an agent may do on a connector
 * differs: before, the YAML and the rows as the runtime reads them; after,
 * the YAML alone, as the access sync writes the rows from it. Null when equal.
 */
function accessChanges(beforeRaw: Record<string, unknown>, afterRaw: Record<string, unknown>, access: SplitAccessInput): AgentSplitRefusal | null {
  const pairs = changedAccess(effectiveAccess(beforeRaw, access.rows), effectiveAccess(afterRaw, null));
  if (pairs.length === 0) return null;
  return refused(500, 'agent_split_changes_rules', `Moving the access rows into the agents' files would change what ${pairs.length} agent(s) may do on a connector (${pairs.slice(0, 5).map((p) => `${p.agent} on ${p.connector}`).join(', ')}). Nothing was saved.`, {
    pairs: pairs.slice(0, 50),
  });
}

/**
 * The characters of the root and every YAML file it imports after the split:
 * the files it imported before that stay, every YAML file under the agent
 * folder and each folder a one-file import names, and each file the split
 * writes (a connector's own file).
 */
function importedChars(rootPath: string, before: ResolvedManifest, after: ReadonlyMap<string, string>, removed: ReadonlySet<string>, written: readonly AgentFileWrite[]): number {
  const folders = [agentFilesFolder(rootPath), ...RESOURCE_COLLECTIONS.filter((key) => key !== 'connectors').map((key) => resourceFolderOf(rootPath, key))].map((f) => `${f}/`);
  const paths = new Set(before.files.slice(1).map((file) => file.path).filter((path) => !removed.has(path)));
  for (const file of written) if (file.path !== rootPath) paths.add(file.path);
  for (const path of after.keys()) if (folders.some((folder) => path.startsWith(folder)) && /\.ya?ml$/i.test(path)) paths.add(path);
  let chars = after.get(rootPath)?.length ?? 0;
  for (const path of paths) chars += after.get(path)?.length ?? 0;
  return chars;
}

/** The compiled agent set of a manifest (its text, or a merged document), as the release compile builds it (`applyManifest`, compile-agent-config.ts). */
export function compiledAgentSet(source: string | Record<string, unknown>, prompts: ReadonlyMap<string, string>): string {
  const { parsed, issues } = validateManifest(source);
  return JSON.stringify(compileAgentConfig(usableManifest(parsed, issues), Object.fromEntries(prompts), [...issues]));
}

/**
 * The parts of two compiled sets that differ, compared without the two
 * differences a split may make: the order of agents (and so of each
 * command's runner list) and the `line`/`column` of manifest issues.
 */
export function changedParts(beforeSet: string, afterSet: string): { agents: string[]; keys: string[] } {
  if (beforeSet === afterSet) return { agents: [], keys: [] };
  const canonical = (json: string) => {
    const set = JSON.parse(json) as Record<string, unknown>;
    if (isTable(set.commands)) {
      for (const command of Object.values(set.commands)) if (isTable(command) && Array.isArray(command.agents)) command.agents = [...command.agents].sort();
    }
    if (Array.isArray(set.manifest_issues)) {
      set.manifest_issues = set.manifest_issues
        .map((issue) => {
          const { line: _line, column: _column, ...rest } = issue as Record<string, unknown>;
          return JSON.stringify(rest);
        })
        .sort();
    }
    return set;
  };
  const a = canonical(beforeSet);
  const b = canonical(afterSet);
  const agentsA = isTable(a.agent) ? a.agent : {};
  const agentsB = isTable(b.agent) ? b.agent : {};
  const agents = [...new Set([...Object.keys(agentsA), ...Object.keys(agentsB)])].filter((name) => !sameData(agentsA[name], agentsB[name]));
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((key) => key !== 'agent' && !sameData(a[key], b[key]));
  return { agents, keys };
}
