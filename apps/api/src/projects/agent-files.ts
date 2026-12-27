/**
 * One file per agent (Drive-style Access Plan A1.2 and A1.3). While the flag
 * `path_access` is on, every agent is ONE file beside the root manifest,
 * `agents/<name>.yaml`, that holds only `agents: { <name>: <block> }` with the
 * prompt inline (`prompt: |`). A share of that file then shares that agent
 * alone. The root imports the folder (`imports: [agents/]`). Skills stay
 * folders. Both layouts are valid manifests; the flag decides only where a
 * write puts an agent.
 *
 * This module is pure: files in, files out, no storage call.
 * - {@link placeAgents}: the one placement rule. Each named agent goes to its
 *   file; every other entry stays in the file that declares it
 *   (`splitManifestByOrigin`). An imported file left with no key is removed,
 *   and so is the root's import entry that named only it.
 * - {@link agentFileWrites}: what a manifest writer saves while the flag is
 *   on (`manifestWrites`, manifest-io.ts): a new agent goes to its own file,
 *   a removed agent's emptied file is removed, a rename does both.
 * - {@link promptFileStillNeeded}: whether a prompt file stays after its
 *   agent's prompt went inline.
 * The split that the switch to on runs is `agent-split-plan.ts`.
 *
 * Decision AD91 generalizes the rule to every collection of
 * `ONE_FILE_COLLECTIONS` (manifest-schema resource-files.ts): a connector,
 * trigger, app, environment, tool, command or extension a write adds goes to
 * its own file too ({@link placeEntries}, {@link oneFileWrites}).
 */
import {
  AGENT_FILES_DIR,
  IMPORTABLE_LIST_KEYS,
  IMPORTABLE_MAP_KEYS,
  ONE_FILE_COLLECTIONS,
  ONE_FILE_LIST_COLLECTIONS,
  SLUG_RE,
  isResourceFileStem,
  isTable,
  normalizeImportPath,
  parseManifestText,
  resourceFilePath,
  resourceImportEntry,
  rewriteManifestText,
  serializeManifestObject,
  splitManifestByOrigin,
  type ImportableKey,
  type ManifestOrigins,
  type ManifestSourceFile,
  type OneFileCollection,
  type ResolvedManifest,
} from '@kortix/manifest-schema';

/** A file a placement writes, whole. */
export interface AgentFileWrite {
  path: string;
  content: string;
}

/** The folder of agent files beside the root manifest, with no trailing slash: `agents`, or `config/agents` for `config/kortix.yaml`. */
export function agentFilesFolder(rootPath: string): string {
  return `${rootPath.slice(0, rootPath.lastIndexOf('/') + 1)}${AGENT_FILES_DIR}`;
}

/** The file of agent `name`: `<folder>/<name>.yaml`. */
export function agentFilePath(rootPath: string, name: string): string {
  return `${agentFilesFolder(rootPath)}/${name}.yaml`;
}

/**
 * Whether `name` is a safe file stem. The manifest's agent name rule
 * (`SLUG_RE`: lowercase letters, digits, `-` and `_`, at most 128
 * characters, first a letter or digit) already is one: no `/`, no `.`, no
 * case clash on a case-insensitive disk.
 */
export function isAgentFileStem(name: string): boolean {
  return SLUG_RE.test(name);
}

const ALL_KEYS = [...IMPORTABLE_LIST_KEYS, ...IMPORTABLE_MAP_KEYS];

/** Origins with every collection and no entry: every entry is the root's. */
function rootOrigins(): ManifestOrigins {
  return Object.fromEntries(ALL_KEYS.map((key) => [key, {}])) as ManifestOrigins;
}

/** Structural equality for YAML data. */
export function sameData(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => sameData(item, b[i]));
  }
  if (!isTable(a) || !isTable(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && sameData(a[key], b[key]));
}

/**
 * `next` with the import entry `<folder>/` added to the root's `imports`,
 * unless an entry names that folder already. A root with no `imports` gets
 * the key where its `agents` key is (else at the end), so the file reads
 * `default_agent`, …, `imports` in place of the agents it no longer holds.
 */
export function withFolderImport(rootRaw: Record<string, unknown>, next: Record<string, unknown>, folder: string): Record<string, unknown> {
  return withImportEntries(rootRaw, next, [`${folder}/`]);
}

/**
 * `next` with each of `entries` (an import path as the root writes it:
 * `triggers/`, `connectors/<slug>/connector.yaml`) added to the root's
 * `imports`, in order, unless an entry names that path already. A root with
 * no `imports` gets the key where its first one-file collection key is
 * (`agents`, `connectors`, …; else at the end), so the file reads
 * `default_agent`, …, `imports` in place of the entries it no longer holds.
 */
export function withImportEntries(rootRaw: Record<string, unknown>, next: Record<string, unknown>, entries: readonly string[]): Record<string, unknown> {
  const current = Array.isArray(next.imports) ? next.imports : null;
  const named = new Set((current ?? []).map((value) => normalizeImportPath(value)));
  const added: string[] = [];
  for (const entry of entries) {
    const path = normalizeImportPath(entry);
    if (path === null || named.has(path)) continue;
    named.add(path);
    added.push(entry);
  }
  if (current) return added.length === 0 ? next : { ...next, imports: [...current, ...added] };
  if (added.length === 0) return next;
  const out: Record<string, unknown> = {};
  let placed = false;
  for (const [key, value] of Object.entries(next)) {
    if (key === 'imports') {
      out.imports = added;
      placed = true;
      continue;
    }
    if (!placed && (ONE_FILE_COLLECTIONS as readonly string[]).includes(key) && Object.hasOwn(rootRaw, key)) {
      out.imports = added;
      placed = true;
    }
    out[key] = value;
  }
  if (!placed) out.imports = added;
  return out;
}

/** A file of a placement: its path, what it holds after, and its text as read (absent: a new file). */
export interface PlacedFile {
  path: string;
  raw: Record<string, unknown>;
  text?: string;
}

/** What {@link placeAgents} decided: the root's content, the imported files it changed or made, and the files it removes. */
export interface AgentPlacement {
  root: Record<string, unknown>;
  rootChanged: boolean;
  files: PlacedFile[];
  removes: string[];
}

/** Each one-file collection's entries, by id, and the file each goes to. */
export type EntryTargets = Partial<Record<OneFileCollection, ReadonlyMap<string, string>>>;

/**
 * Place the edited merged document `next` over the files of `resolved`:
 * each agent `targets` names goes to that file (a new file when the tree
 * has none there), every other entry stays in the file that declares it, and
 * a new entry `targets` does not name goes to the root. Then:
 * - an `agents` map this placement emptied is dropped from its file;
 * - an imported file it left with no key is removed;
 * - each root import entry that named only removed files is dropped (a
 *   folder entry that matches no file is an import error), and `imports`
 *   with it when no entry is left.
 * `next.imports` is the root's list as it should read before that last step.
 */
export function placeAgents(resolved: ResolvedManifest, next: Record<string, unknown>, targets: ReadonlyMap<string, string>): AgentPlacement {
  return placeEntries(resolved, next, { agents: targets });
}

/**
 * {@link placeAgents} for every one-file collection (AD91): each entry of
 * each collection `targets` names goes to that file, and a collection this
 * placement emptied in a file is dropped from it (a list as an empty map).
 */
export function placeEntries(resolved: ResolvedManifest, next: Record<string, unknown>, targets: EntryTargets): AgentPlacement {
  const [root] = resolved.files;
  if (!root) throw new Error('A placement needs the root manifest file');
  const files: ManifestSourceFile[] = [...resolved.files];
  const known = new Set(files.map((file) => file.path));
  const made = new Set<string>();
  const origins = { ...resolved.origins } as ManifestOrigins;
  for (const [key, byId] of Object.entries(targets) as Array<[OneFileCollection, ReadonlyMap<string, string>]>) {
    origins[key] = { ...resolved.origins[key] };
    for (const [id, path] of byId) {
      origins[key][id] = path;
      if (known.has(path)) continue;
      files.push({ path, raw: {} });
      known.add(path);
      made.add(path);
    }
  }
  const [rootPart, ...rest] = splitManifestByOrigin({ raw: resolved.raw, files, origins }, next);
  const readAs = new Map(files.map((file) => [file.path, file]));
  const dropEmptied = (raw: Record<string, unknown>, was: Record<string, unknown>) => {
    for (const key of ONE_FILE_COLLECTIONS) {
      if (collectionEmptied(raw[key]) && entryIds(was, key).length > 0) delete raw[key];
    }
  };
  const rootRaw = rootPart!.raw;
  dropEmptied(rootRaw, root.raw);
  const placed: PlacedFile[] = [];
  const removes: string[] = [];
  for (const part of rest) {
    const was = readAs.get(part.path)!;
    dropEmptied(part.raw, was.raw);
    if (!made.has(part.path) && Object.keys(part.raw).length === 0 && Object.keys(was.raw).length > 0) removes.push(part.path);
    else if (made.has(part.path) || !sameData(part.raw, was.raw)) placed.push({ path: part.path, raw: part.raw, ...(was.text !== undefined ? { text: was.text } : {}) });
  }
  if (removes.length > 0 && Array.isArray(rootRaw.imports)) {
    const gone = new Set(removes);
    const remaining = [...known].filter((path) => path !== root.path && !gone.has(path));
    const matches = (entry: string, path: string) => path === entry || path.startsWith(`${entry}/`);
    const kept = rootRaw.imports.filter((value) => {
      const entry = normalizeImportPath(value);
      if (entry === null) return true;
      return !removes.some((path) => matches(entry, path)) || remaining.some((path) => matches(entry, path));
    });
    // A list this placement emptied goes with its last entry.
    if (kept.length > 0) rootRaw.imports = kept;
    else delete rootRaw.imports;
  }
  return { root: rootRaw, rootChanged: !sameData(rootRaw, root.raw), files: placed, removes };
}

/** A collection value with no entry left: an empty list or an empty map. */
function collectionEmptied(value: unknown): boolean {
  return (Array.isArray(value) && value.length === 0) || (isTable(value) && Object.keys(value).length === 0);
}

/**
 * The ids of collection `key` in `raw`, in order: a map's keys, a list's
 * entries' `slug` (an entry with none counts as `''`, so a list of entries
 * with no slug is not empty).
 */
export function entryIds(raw: Record<string, unknown>, key: ImportableKey): string[] {
  const value = raw[key];
  if (Array.isArray(value)) return value.map((entry) => (isTable(entry) && typeof entry.slug === 'string' ? entry.slug : ''));
  return isTable(value) ? Object.keys(value) : [];
}

/** `raw` written into `text` (comments kept), or rendered whole when there is no text or the edit cannot be proven. */
export function renderManifestFile(raw: Record<string, unknown>, text: string | undefined): string {
  return (text !== undefined ? rewriteManifestText(text, raw) : null) ?? serializeManifestObject(raw);
}

/** What one manifest edit saves while the flag is on (the shape of `ManifestWrites` in manifest-io.ts). */
export interface AgentFileWrites {
  files: AgentFileWrite[];
  alsoExpect: Array<{ path: string; sha: string }>;
  deletes: string[];
}

/** The parts of a `ParsedManifest` {@link oneFileWrites} reads. */
export interface AgentFileManifest {
  /** The edited merged document. */
  raw: Record<string, unknown>;
  imports?: ResolvedManifest;
  source?: string | null;
}

/**
 * The files one manifest edit saves while `path_access` is on, or null when
 * the edit adds and removes no entry of a one-file collection
 * (`ONE_FILE_COLLECTIONS`: agents, connectors, triggers, apps, environments,
 * tools, commands, extensions): the writer then saves as with the flag off,
 * each edited entry in the file that declares it. `asRead` is the merged
 * document before the edit; `rootContent` renders the root (the writer's
 * comment-keeping serializer).
 * - A new entry goes to its own file (`agents/<name>.yaml`,
 *   `triggers/<slug>.yaml`, `connectors/<slug>/connector.yaml`, …: AD67,
 *   AD91); the root gets the import entry that takes it in
 *   (`resourceImportEntry`) when it has none, and changes in nothing else.
 * - A removed entry leaves its file: an imported file left with no key is
 *   removed, with the root's import entry that named only it.
 * - A rename is both: the file of the new name is written, the old one removed.
 * A name that is not a file stem stays in the root (the validator refuses
 * such a name anyway). The root is written when it changed, or when no other
 * file is (as with the flag off).
 */
export function oneFileWrites(
  manifest: AgentFileManifest,
  rootPath: string,
  asRead: Record<string, unknown>,
  rootContent: (raw: Record<string, unknown>) => string,
): AgentFileWrites | null {
  const targets: EntryTargets = {};
  const imports: string[] = [];
  let changed = false;
  for (const key of ONE_FILE_COLLECTIONS) {
    const before = new Set(entryIds(asRead, key));
    const after = entryIds(manifest.raw, key);
    const added = after.filter((id) => !before.has(id));
    if (added.length > 0 || [...before].some((id) => !after.includes(id))) changed = true;
    const own = added.filter(isResourceFileStem);
    if (own.length === 0) continue;
    targets[key] = new Map(own.map((id) => [id, resourceFilePath(rootPath, key, id)] as const));
    for (const id of own) imports.push(resourceImportEntry(rootPath, key, id));
  }
  if (!changed) return null;
  const resolved: ResolvedManifest = manifest.imports ?? {
    raw: asRead,
    files: [{ path: rootPath, raw: typeof manifest.source === 'string' ? parseManifestText(manifest.source) : asRead }],
    origins: rootOrigins(),
  };
  const rootFile = resolved.files[0]!;
  const next = imports.length > 0 ? withImportEntries(rootFile.raw, manifest.raw, imports) : manifest.raw;
  const placement = placeEntries(resolved, next, targets);
  const files: AgentFileWrite[] = placement.files.map((file) => ({ path: file.path, content: renderManifestFile(file.raw, file.text) }));
  if (placement.rootChanged || files.length === 0) files.unshift({ path: rootPath, content: rootContent(placement.root) });
  const alsoExpect = resolved.files.slice(1).flatMap((file) => (typeof file.revision === 'string' ? [{ path: file.path, sha: file.revision }] : []));
  return { files, alsoExpect, deletes: placement.removes };
}

/** The files and folders the merged manifest names (`configReferences` in config-source/config-paths.ts). */
export interface NamedPaths {
  files: ReadonlySet<string>;
  folders: Iterable<string>;
}

/** The root files every session reads as project instructions (`ROOT_FILES` in config-paths.ts). */
const INSTRUCTION_FILES = new Set(['AGENTS.md', 'CLAUDE.md']);

/**
 * Whether the prompt file at `path` (repository-relative) stays after the
 * prompt of every agent that named it went inline: when the merged manifest
 * after the change still names it (another agent's or a command's
 * `prompt_file`, a tool module, a file under a skill folder it names), when
 * it is a root instruction file (`AGENTS.md`, `CLAUDE.md`), or when it is
 * under `skills/`. Any other prompt file is removed in the same version.
 */
export function promptFileStillNeeded(path: string, named: NamedPaths): boolean {
  if (INSTRUCTION_FILES.has(path) || path === 'skills' || path.startsWith('skills/') || named.files.has(path)) return true;
  for (const folder of named.folders) if (path.startsWith(`${folder}/`)) return true;
  return false;
}
