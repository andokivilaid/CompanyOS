/**
 * The paths config files name inside themselves (Drive-style Access Plan
 * A4.9, AD49): what the readers of a merged manifest load once they open the
 * files the manifest names. AD49 says a config field may not name workspace
 * content; these are the fields one file deeper:
 *
 * - an eval suite's `config` file: its `tasks` and `datasets` paths, which the
 *   job planner reads (projects/evals/config.ts `resolveSuite`);
 * - a Postman connector's repository `spec`: every file the Postman reader
 *   loads for it, an index's entity and definition files
 *   (connectors/postman-source.ts `resolvePostmanSource`);
 * - a tool module and a repository pi package (a module, or the modules of
 *   its folder): each import a module of it names, followed through the
 *   modules the version holds by the release builder's own rules
 *   (config-releases/import-resolution.ts, which release-tree.ts
 *   `importClosure` uses too): a relative import resolves against the
 *   module's folder to the first file the version holds for it, whatever its
 *   name (an extensionless module too); `/workspace/<path>` is `<path>`;
 *   `/drives/...` is the Drive. A tool's modules are read as its `folders`
 *   scope release reads them (`scopeFolders`): every code file under the
 *   folder of each file the tool takes, imported or not.
 *
 * Each is a {@link ConfigReference} keyed by the manifest key that leads to
 * it (`evals.<name>.config.tasks`, `connectors.<slug>.spec.files`,
 * `tools.<name>.imports`, `extensions.<name>.pi.imports`), with the value as
 * the file writes it. Only the ones that name workspace content
 * ({@link namesContent}) are kept: config-source/apply-change.ts compares
 * them before and after a change, as it does the manifest's own pairs.
 *
 * The walk fails closed ({@link NestedCheckTooLargeError}) past any of its
 * bounds: {@link MAX_NESTED_MODULES} modules, a module over
 * `MAX_PARSED_MODULE_BYTES`, and the compile's read bounds when it reads
 * through a `boundedFileReader` (config-volume/record.ts): a file over
 * `CONFIG_FILE_MAX_BYTES`, `CONFIG_COMPILE_MAX_READ_BYTES` in all.
 */
import { posix } from 'node:path';
import { parseYamlText, readEvalSuites } from '@kortix/manifest-schema';
import { resolvePostmanSource } from '../../connectors/postman-source';
import { canonicalTreePath } from '../../shared/config-folders';
import { CODE_FILE, MAX_PARSED_MODULE_BYTES, followsImport, importCandidates, importLoaderOf, parsesImports, resolutionCandidates, scopeFolders } from '../../config-releases/import-resolution';
import type { BoundedReadRefusal, SizedVersionReader } from '../config-volume/record';
import { BOX_DRIVES_ROOT, manifestReferences, namesContent, openedPath, repositorySpecs, type ConfigPathRules, type ConfigReference } from './config-paths';

/**
 * What the nested walk reads of one version. A read or a listing the store
 * refuses or fails throws: the walk never takes a failure for a missing file
 * or an empty folder (A4.9 round 5), so the save or the switch fails closed.
 */
export interface NestedFiles {
  /** The text of the file at `path`; null when the version holds no file there. */
  read(path: string): Promise<string | null>;
  /** The files directly in `folder` (`''` = the root), or under it when `recursive`; empty when the version holds no folder there. */
  list(folder: string, recursive: boolean): Promise<string[]>;
  /** The size of the file at `path` as its folder lists it, when known: the walk refuses a module too large to parse before it reads it. */
  size?(path: string): Promise<number | null | undefined>;
  /** Fetches modules the walk is about to read, several at once. It decides nothing and never throws: `read` answers for each file. */
  ahead?(paths: readonly string[]): Promise<void>;
}

/**
 * The {@link NestedFiles} of a version reader with sizes (a
 * `boundedFileReader`). The listing of a file's folder says whether the
 * version holds it: a file it does not list is null, unread. A read of a
 * listed file that fails throws, and so does a listing that fails (a page
 * bound passed: `listing_too_large`, which the save answers
 * `config_change_too_large`; a fault). A read past the bounds of a
 * `boundedFileReader` built with {@link nestedReadRefusal} throws
 * {@link NestedCheckTooLargeError}. `ahead`: the walk may read several modules
 * at once; for a version on the volume, where each read is a call to the
 * store. A git reader starts processes per read, and stays one at a time.
 */
export function nestedFilesOf(reader: SizedVersionReader, opts: { ahead?: boolean } = {}): NestedFiles {
  return {
    read: async (path) => ((await reader.size(path)) === undefined ? null : (await reader.read(path))[0]),
    list: async (folder, recursive) => (await reader.list(folder, recursive)).map(([path]) => path),
    size: (path) => reader.size(path),
    ...(opts.ahead ? { ahead: (paths: readonly string[]) => reader.ahead(paths, MAX_PARSED_MODULE_BYTES) } : {}),
  };
}

/** The refusal a `boundedFileReader` of the nested check throws: {@link NestedCheckTooLargeError} naming the bound and the file. */
export function nestedReadRefusal({ path, unit, bound }: BoundedReadRefusal): NestedCheckTooLargeError {
  return new NestedCheckTooLargeError(unit, bound, path, []);
}

/**
 * The most modules one walk parses (A4.9 round 2): a version whose tools and
 * pi packages need more fails the check closed ({@link NestedCheckTooLargeError}),
 * as a module past the bound could import workspace content.
 */
export const MAX_NESTED_MODULES = 500;

/** The refusal code of a check that cannot read all it must (more than {@link MAX_NESTED_MODULES} modules, or past a byte bound). */
export const NESTED_CHECK_TOO_LARGE_CODE = 'config_path_check_too_large';

/**
 * The bound a nested check passed: `modules` ({@link MAX_NESTED_MODULES}),
 * `module_bytes` (one module over `MAX_PARSED_MODULE_BYTES`, which the
 * release builder ships unparsed), `file_bytes` (one file over
 * `CONFIG_FILE_MAX_BYTES`), `bytes` (the files read together past
 * `CONFIG_COMPILE_MAX_READ_BYTES`).
 */
export type NestedCheckBound = 'modules' | 'module_bytes' | 'file_bytes' | 'bytes';

/**
 * Thrown by {@link nestedContentDeclarations} when the walk cannot read all
 * it must: `bound` of `unit`, `module` the first file it did not check,
 * `found` what it found before it (sorted, content only).
 */
export class NestedCheckTooLargeError extends Error {
  constructor(
    readonly unit: NestedCheckBound,
    readonly bound: number,
    readonly module: string,
    readonly found: ConfigReference[],
  ) {
    super(tooLargeMessage(unit, bound, module));
    this.name = 'NestedCheckTooLargeError';
  }
}

function tooLargeMessage(unit: NestedCheckBound, bound: number, module: string): string {
  const n = bound.toLocaleString('en-US');
  switch (unit) {
    case 'modules':
      return `The config check follows at most ${n} modules of the tools and pi packages the config names, and this config needs more: ${module} is the first it did not check. A module past the bound could import workspace content, so the check fails closed.`;
    case 'module_bytes':
      return `The config check parses modules of at most ${n} bytes, and ${module} is larger. The check cannot see what it imports, so it fails closed.`;
    case 'file_bytes':
      return `The config check reads files of at most ${n} bytes, and ${module} is larger. The check cannot see what it names, so it fails closed.`;
    case 'bytes':
      return `The config check reads at most ${n} bytes of the files the tools, pi packages, eval configs and Postman specs of the config load, and ${module} is past them. A file past the bound could name workspace content, so the check fails closed.`;
  }
}

/** The folder a session's box holds the workspace at. */
const BOX_WORKSPACE = '/workspace/';

/**
 * Every content path the files a merged manifest document (`raw`) names
 * point at, one file deeper ({@link NestedFiles} reads `files`). Sorted by
 * key, then path. Throws {@link NestedCheckTooLargeError} past a bound of
 * the walk, with what it found before it.
 */
export async function nestedContentDeclarations(raw: Record<string, unknown>, files: NestedFiles, rules: Pick<ConfigPathRules, 'oneTree'> = {}): Promise<ConfigReference[]> {
  const out: ConfigReference[] = [];
  const found = () =>
    out.filter(({ path, folder }) => namesContent(path, folder, rules)).sort((a, b) => (a.key === b.key ? a.path.localeCompare(b.path) : a.key < b.key ? -1 : 1));
  try {
    // The few eval and spec files first: a walk that stops at a module bound has compared them.
    await evalJobReferences(raw, files, out);
    await postmanSpecReferences(raw, files, out, rules);
    await moduleImportReferences(raw, files, out, rules);
  } catch (err) {
    if (err instanceof NestedCheckTooLargeError) throw new NestedCheckTooLargeError(err.unit, err.bound, err.module, found());
    throw err;
  }
  return found();
}

/**
 * Whether a path is one the readers of a merged manifest document open past
 * the manifest's own paths, by the walks of {@link nestedContentDeclarations}
 * over the version `files`: a file they read (or ask for and miss), a folder
 * they list, an eval job's `tasks` and `datasets`. A file added to a listed
 * folder counts: an import can resolve to it. For a workspace that keeps app
 * source with its config (`config_one_tree`), where such a path may be under
 * `apps/`. Throws as the walk does, past its bounds and for a failed read.
 */
export async function nestedReadsOf(raw: Record<string, unknown>, files: NestedFiles): Promise<(path: string) => boolean> {
  const whole = new Set<string>();
  const listed = new Set<string>();
  const seen: NestedFiles = {
    read: (path) => (whole.add(path), files.read(path)),
    list: (folder, recursive) => ((recursive ? whole : listed).add(folder), files.list(folder, recursive)),
    ...(files.size ? { size: (path: string) => files.size!(path) } : {}),
  };
  const out: ConfigReference[] = [];
  const rules = { oneTree: true };
  await evalJobReferences(raw, seen, out);
  await postmanSpecReferences(raw, seen, out, rules);
  await moduleImportReferences(raw, seen, out, rules);
  for (const { path } of out) whole.add(path);
  const within = (path: string, folder: string) => folder === '' || path === folder || path.startsWith(`${folder}/`);
  return (path) =>
    [...whole].some((at) => within(path, at) || at.startsWith(`${path}/`)) ||
    [...listed].some((folder) => (posix.dirname(path) === '.' ? '' : posix.dirname(path)) === folder || within(folder, path));
}

/**
 * The repository path an import of a module in folder `from` names; `/drives/...` as written; null outside the
 * repository. A `:` in it is part of a file name (`c:x.ts`), as the release builder reads it: the scheme rule of
 * `openedPath` is for manifest values alone.
 */
function nestedPath(value: string, from: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed === BOX_DRIVES_ROOT || trimmed.startsWith(`${BOX_DRIVES_ROOT}/`)) return posix.normalize(trimmed);
  const inWorkspace = trimmed.startsWith(BOX_WORKSPACE);
  if (!inWorkspace && trimmed.startsWith('/')) return null;
  const path = posix.normalize(inWorkspace ? trimmed.slice(BOX_WORKSPACE.length) : posix.join(from, trimmed));
  return path === '..' || path.startsWith('../') ? null : canonicalTreePath(path) || null;
}

/** Each eval suite's `config` file: the `tasks` and `datasets` paths it names, as the manifest's own eval keys read them. */
async function evalJobReferences(raw: Record<string, unknown>, files: NestedFiles, out: ConfigReference[]): Promise<void> {
  for (const suite of readEvalSuites(raw.evals)) {
    const configPath = suite.configPath ? openedPath(suite.configPath) : null;
    if (!configPath) continue;
    const text = await files.read(configPath);
    if (text === null) continue;
    let parsed: unknown;
    try {
      parsed = configPath.endsWith('.json') ? JSON.parse(text) : parseYamlText(text);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const { tasks, datasets } = parsed as Record<string, unknown>;
    // The same reader as the manifest's own `evals.<name>.tasks` / `.datasets`: a `git_url` source is another repository.
    for (const ref of manifestReferences({ evals: { [suite.name]: { tasks, datasets } } })) {
      out.push({ ...ref, key: ref.key.replace(/\.(tasks|datasets)$/, '.config.$1') });
    }
  }
}

/** Each Postman connector's repository spec: every file the Postman reader asks for, a content one left unread. */
async function postmanSpecReferences(raw: Record<string, unknown>, files: NestedFiles, out: ConfigReference[], rules: Pick<ConfigPathRules, 'oneTree'> = {}): Promise<void> {
  const slugOf = new Map(manifestReferences({ connectors: raw.connectors }).map(({ key, path }) => [path, key.replace(/\.spec$/, '')]));
  for (const { provider, spec } of repositorySpecs(raw)) {
    if (provider !== 'postman') continue;
    const key = `${slugOf.get(spec) ?? 'connectors'}.spec.files`;
    // A read that fails (past a bound of the walk, a fault), kept: the Postman reader may catch what a load throws,
    // and a failed read is never a missing file (A4.9 round 5).
    const failed: unknown[] = [];
    const read = (path: string) =>
      files.read(path).catch((err: unknown) => {
        failed.push(err);
        throw err;
      });
    const load = async (source: string): Promise<string> => {
      const path = nestedPath(source, '');
      if (!path || path === spec) {
        const text = path ? await read(path) : null;
        if (text === null) throw new Error(`${source} is not in the version`);
        return text;
      }
      out.push({ key, path, folder: false, value: source });
      if (namesContent(path, false, rules)) throw new Error(`${source} is workspace content`);
      const text = await read(path);
      if (text === null) throw new Error(`${source} is not in the version`);
      return text;
    };
    try {
      await resolvePostmanSource(spec, load);
    } catch {
      // A spec the Postman reader cannot use fails there the same way; the files it asked for are kept.
    }
    if (failed.length) throw failed[0];
  }
}

/**
 * The imports of the modules each tool and each repository pi package of the
 * manifest loads, followed through the version as the release builder
 * follows them (config-releases/import-resolution.ts): a relative import
 * goes to the first file the version holds for it, whatever its name, and
 * every such file but a JSON file is parsed. A tool is read in its widest
 * release, the `folders` scope (`scopeFolders`): every code file under the
 * folder of each file the tool takes is read and followed too, imported or
 * not. A view and an `agent:` release read less (`exact`), but
 * `agentReleaseClosure` reads every agent's tools in this scope (the files
 * the config import keeps as config, change request governance), and a
 * `repo-agent:` archive does; the check reads the union. A pi package is not
 * a tool: the builder ships its folder and parses none of it, so the check
 * follows its modules' imports only. Each module is parsed once (a module
 * two roots share counts once). Throws {@link NestedCheckTooLargeError} past
 * {@link MAX_NESTED_MODULES} modules or at a module over
 * `MAX_PARSED_MODULE_BYTES`. A listing that fails throws as it fails: a
 * folder the walk cannot list could hold the next module of the chain.
 */
async function moduleImportReferences(raw: Record<string, unknown>, files: NestedFiles, out: ConfigReference[], rules: Pick<ConfigPathRules, 'oneTree'> = {}): Promise<void> {
  const roots: Array<{ key: string; modules: string[]; tool: boolean }> = [];
  for (const ref of manifestReferences({ tools: raw.tools, extensions: raw.extensions })) {
    const key = `${ref.key}.imports`;
    const tool = ref.key.startsWith('tools.');
    if (tool || CODE_FILE.test(ref.path)) roots.push({ key, modules: [ref.path], tool });
    else roots.push({ key, modules: (await files.list(ref.path, true)).filter((path) => CODE_FILE.test(path)), tool });
  }
  const listings = new Map<string, Promise<Set<string>>>();
  const holds = async (path: string) => {
    const folder = posix.dirname(path) === '.' ? '' : posix.dirname(path);
    let listing = listings.get(folder);
    if (!listing) listings.set(folder, (listing = files.list(folder, false).then((paths) => new Set(paths))));
    return (await listing).has(path);
  };
  const trees = new Map<string, Promise<string[]>>();
  // Every code file under `folder` (a `scopeFolderOf` prefix, `tools/`), from one recursive listing per folder.
  const codeUnder = async (folder: string): Promise<string[]> => {
    let listing = trees.get(folder);
    if (!listing) trees.set(folder, (listing = files.list(folder.slice(0, -1), true).then((paths) => paths.filter((path) => CODE_FILE.test(path)))));
    return listing;
  };
  let count = 0;
  // The import specifiers of `module`, null when the version does not hold it.
  const importsAt = async (module: string): Promise<string[] | null> => {
    if (!parsesImports(module)) return (await holds(module)) ? [] : null;
    const listed = await files.size?.(module);
    if (listed != null && listed > MAX_PARSED_MODULE_BYTES) throw new NestedCheckTooLargeError('module_bytes', MAX_PARSED_MODULE_BYTES, module, []);
    const text = await files.read(module);
    if (text === null) return null;
    if (count >= MAX_NESTED_MODULES) throw new NestedCheckTooLargeError('modules', MAX_NESTED_MODULES, module, []);
    if (Buffer.byteLength(text) > MAX_PARSED_MODULE_BYTES) throw new NestedCheckTooLargeError('module_bytes', MAX_PARSED_MODULE_BYTES, module, []);
    count++;
    return importsOf(module, text);
  };
  const parsed = new Map<string, string[] | null>();
  // Reading ahead: the modules known so far, fetched together; each is still read, bounded and parsed in the walk's order.
  const asked = new Set<string>();
  const ahead = async (modules: readonly string[]) => {
    if (!files.ahead) return;
    const next = [...new Set(modules)].filter((path) => !asked.has(path) && !parsed.has(path) && parsesImports(path)).slice(0, MAX_NESTED_MODULES - count);
    for (const path of next) asked.add(path);
    if (next.length > 1) await files.ahead(next);
  };
  await ahead(roots.flatMap(({ modules }) => modules));
  // Follows the imports of `modules` for `key`: the modules it newly takes that the version holds.
  const follow = async (key: string, seen: Set<string>, modules: readonly string[]): Promise<string[]> => {
    const taken: string[] = [];
    const queue = [...modules];
    while (queue.length > 0) {
      const module = queue.shift()!;
      if (seen.has(module)) continue;
      seen.add(module);
      if (!parsed.has(module) && !asked.has(module)) await ahead([module, ...queue]);
      if (!parsed.has(module)) parsed.set(module, await importsAt(module));
      const imports = parsed.get(module);
      if (imports === null || imports === undefined) continue;
      taken.push(module);
      for (const specifier of imports) {
        const relative = specifier.startsWith('./') || specifier.startsWith('../');
        if (!relative && !specifier.startsWith('/')) continue;
        const path = nestedPath(specifier, posix.dirname(module));
        if (!path) continue;
        if (namesContent(path, true, rules)) {
          out.push({ key, path, folder: true, value: specifier });
          continue;
        }
        if (path.startsWith('/')) continue;
        // The builder's candidates, in Bun's order; a `/workspace/<path>` import resolves as `<path>` does.
        const candidates = !relative ? resolutionCandidates(path) : followsImport(specifier) ? importCandidates(module, specifier) : [];
        for (const candidate of candidates) {
          if (await holds(candidate)) {
            queue.push(candidate);
            break;
          }
        }
      }
    }
    return taken;
  };
  for (const { key, modules, tool } of roots) {
    const seen = new Set<string>();
    const taken = await follow(key, seen, modules);
    if (tool) {
      await scopeFolders(taken, {
        codeUnder: async (folder) => (await codeUnder(folder)).filter((path) => !seen.has(path)),
        follow: (code) => follow(key, seen, code),
      });
    }
  }
}

// replica-local: one import scanner per loader; scanImports keeps no state between calls.
const scanners = new Map<string, InstanceType<typeof Bun.Transpiler>>();

/** The import specifiers of module `path` (`text`); none when it does not parse. */
function importsOf(path: string, text: string): string[] {
  const loader = importLoaderOf(path);
  let scanner = scanners.get(loader);
  if (!scanner) scanners.set(loader, (scanner = new Bun.Transpiler({ loader })));
  try {
    return scanner.scanImports(text).map((entry) => entry.path);
  } catch {
    return [];
  }
}
