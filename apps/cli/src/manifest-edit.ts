import { closeSync, constants, existsSync, ftruncateSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeSync } from 'node:fs';
import { basename, dirname, relative, resolve, sep } from 'node:path';
import { parseDocument, stringify as stringifyYaml } from 'yaml';
import {
  MANIFEST_DOCUMENT_OPTIONS,
  MANIFEST_YAML_OPTIONS,
  ONE_FILE_COLLECTIONS,
  ONE_FILE_LIST_COLLECTIONS,
  type OneFileCollection,
  fixManifestText,
  isResourceFileStem,
  legacyFormatOf,
  manifestCandidatePaths,
  normalizeImportPath,
  parseManifestText,
  resourceFilePath,
  resourceImportCollection,
  resourceImportEntry,
} from '@kortix/manifest-schema';
import { insideFolder } from './inside-folder.ts';
import { resolveLocalManifestImports } from './manifest-imports.ts';
import { legacyWriteRefusal } from './manifest-legacy.ts';

type YamlDocument = ReturnType<typeof parseDocument>;

type YamlComments = { commentBefore?: string | null; comment?: string | null };

/**
 * Local manifest editing — the CLI mutates config IN THE FILE (the source of
 * truth), not via a server round-trip. Edits are comment-preserving so the
 * heavily-commented scaffold survives intact. `kortix ship` then reconciles
 * the change.
 *
 * Edits are text surgery or go through the `yaml` package's Document API
 * (mutating the parsed AST in place), which preserves comments natively.
 * Every write saves the latest shape, comments kept (`writeManifest` → `fixManifestText`).
 * A multi-line string is written as a literal block, never folded
 * (`MANIFEST_YAML_OPTIONS`, `MANIFEST_DOCUMENT_OPTIONS`).
 */

/** Resolve the on-disk manifest (kortix.yaml, else kortix.yml), or the
 *  canonical kortix.yaml default when none exists. */
function resolveManifest(cwd: string = process.cwd()): { path: string; exists: boolean } {
  for (const candidate of manifestCandidatePaths()) {
    const abs = resolve(cwd, candidate);
    if (existsSync(abs)) return { path: abs, exists: true };
  }
  // A legacy kortix.toml still runs; the CLI edits only the current format.
  if (existsSync(resolve(cwd, 'kortix.toml'))) throw new Error(legacyWriteRefusal('kortix.toml', 1));
  return { path: resolve(cwd, 'kortix.yaml'), exists: false };
}

/** Write a manifest file (the root or an imported one). A legacy format is converted first, by `kortix validate --fix`. */
function writeManifest(file: string, text: string): void {
  // `kortix.yaml` or an imported file: never through a link out of its folder (the caller checks the folder against the manifest's).
  insideFolder(dirname(file), file);
  const fd = openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    const from = legacyFormatOf(parseManifestText(readFileSync(fd, 'utf8')));
    if (from) throw new Error(legacyWriteRefusal(basename(file), from));
    const content = fixManifestText(text).text;
    ftruncateSync(fd, 0);
    // readFileSync advanced the descriptor; positional writes start at zero.
    const bytes = Buffer.from(content);
    for (let offset = 0; offset < bytes.length;) {
      offset += writeSync(fd, bytes, offset, bytes.length - offset, offset);
    }
  } finally {
    closeSync(fd);
  }
}

export function manifestFile(cwd: string = process.cwd()): string {
  return resolveManifest(cwd).path;
}

export function readManifestText(cwd?: string): string {
  const m = resolveManifest(cwd);
  if (!m.exists) {
    throw new Error('No kortix manifest here — run `kortix init` first (config is file-based).');
  }
  return readFileSync(m.path, 'utf8');
}

/** Parse the resolved manifest, `imports:` merged (read-only). */
function readParsedManifest(cwd?: string): Record<string, unknown> {
  const m = resolveManifest(cwd);
  if (!m.exists) {
    throw new Error('No kortix manifest here — run `kortix init` first (config is file-based).');
  }
  // Merged with `imports:`, so an existence check sees an entry declared in an
  // imported file and `add` cannot create a second one with the same name.
  return resolveLocalManifestImports(m.path).raw;
}

function writeManifestText(text: string, cwd?: string): void {
  writeManifest(manifestFile(cwd), text);
}

/**
 * The file an existing array entry is declared in: an imported file when
 * `imports:` brought it in, else the root manifest. Edits and removals go to
 * that file; `append` always writes the root.
 */
function declaringFile(section: string, value: string, cwd?: string): string {
  const m = resolveManifest(cwd);
  if (!m.exists) return m.path;
  if (section !== 'triggers' && section !== 'connectors') return m.path;
  const origin = resolveLocalManifestImports(m.path).origins[section][value];
  return origin ? insideFolder(dirname(m.path), resolve(dirname(m.path), origin)) : m.path;
}

/**
 * Resolve a (possibly dotted) section path to its parsed value. `triggers`
 * returns `data.triggers`; `sandbox.templates` walks into `data.sandbox.templates`.
 */
function resolveSection(data: Record<string, unknown>, section: string): unknown {
  let node: unknown = data;
  for (const seg of section.split('.')) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return undefined;
    node = (node as Record<string, unknown>)[seg];
  }
  return node;
}

/** Does a `section` list entry with `field: value` already exist? */
export function arrayEntryExists(
  section: string,
  field: string,
  value: string,
  cwd?: string,
): boolean {
  const data = readParsedManifest(cwd);
  const arr = resolveSection(data, section);
  if (!Array.isArray(arr)) return false;
  return arr.some(
    (e) => e && typeof e === 'object' && (e as Record<string, unknown>)[field] === value,
  );
}

/** Read a single `section` list entry as an object (or null). */
export function readArrayEntry(
  section: string,
  field: string,
  value: string,
  cwd?: string,
): Record<string, unknown> | null {
  const data = readParsedManifest(cwd);
  const arr = resolveSection(data, section);
  if (!Array.isArray(arr)) return null;
  return (
    (arr.find(
      (e) => e && typeof e === 'object' && (e as Record<string, unknown>)[field] === value,
    ) as Record<string, unknown> | undefined) ?? null
  );
}

// ── YAML editing ────────────────────────────────────────────────────────────
// Against the `yaml` package's Document AST — comments are attached to nodes,
// so mutating the AST in place and re-stringifying preserves them.

interface YamlSeqLike {
  items: unknown[];
}

function isYamlSeqLike(value: unknown): value is YamlSeqLike {
  return !!value && typeof value === 'object' && Array.isArray((value as YamlSeqLike).items);
}

/** Ensure every segment of `path` exists, creating an empty seq at the final
 *  segment and empty maps for the intermediate ones. */
function ensureYamlSeqPath(doc: YamlDocument, path: string[]): void {
  for (let i = 0; i < path.length; i += 1) {
    const sub = path.slice(0, i + 1);
    if (!doc.hasIn(sub)) {
      doc.setIn(sub, doc.createNode(i === path.length - 1 ? [] : {}));
    }
  }
}

/** Ensure every segment of `path` exists as a map. */
function ensureYamlMapPath(doc: YamlDocument, path: string[]): void {
  for (let i = 0; i < path.length; i += 1) {
    const sub = path.slice(0, i + 1);
    if (!doc.hasIn(sub)) doc.setIn(sub, doc.createNode({}));
  }
}

/** Index of the seq entry at `path` whose `field` equals `value`, or -1. */
function findYamlArrayIndex(doc: YamlDocument, path: string[], field: string, value: string): number {
  const seq = doc.getIn(path, true);
  if (!isYamlSeqLike(seq)) return -1;
  return seq.items.findIndex((item) => {
    if (!item || typeof (item as { get?: unknown }).get !== 'function') return false;
    return (item as { get: (k: string) => unknown }).get(field) === value;
  });
}

// ── One file per resource (decision AD91) ──────────────────────────────────

/**
 * Whether the local config is in the one-file layout: the root manifest
 * imports an entry of it (`agents/`, `triggers/`,
 * `connectors/<slug>/connector.yaml`, …; manifest-schema
 * `resourceImportCollection`). A workspace with Drive-style access on is
 * (the switch moved every agent and resource into its own file); a save
 * that declares a new resource anywhere else is refused there with
 * `config_resource_file_invalid`. Every CLI writer then puts a NEW entry in
 * its own file ({@link writeOwnEntryFile}); an existing entry is edited in
 * the file that declares it. Any other config keeps today's place: the root.
 */
export function oneFileLayout(rootFile: string): boolean {
  if (!existsSync(rootFile)) return false;
  let raw: Record<string, unknown>;
  try {
    raw = parseManifestText(readFileSync(rootFile, 'utf8'));
  } catch {
    return false;
  }
  const imports = Array.isArray(raw.imports) ? raw.imports : [];
  return imports.some((value) => {
    const entry = normalizeImportPath(value);
    return entry !== null && resourceImportCollection(basename(rootFile), entry) !== null;
  });
}

/** Whether `key` is a collection the one-file layout holds one file per entry of. */
export function isOneFileCollection(key: string): key is OneFileCollection {
  return (ONE_FILE_COLLECTIONS as readonly string[]).includes(key);
}

/**
 * Write a new entry `id` of `key` into its own file beside the root manifest
 * (`triggers/<id>.yaml`, `connectors/<id>/connector.yaml`, …), holding only
 * that entry, and add the import entry that takes it in to the root
 * (`triggers/`, or the connector's file). Refuses a file that exists. Returns
 * the file's path from the root's folder.
 */
export function writeOwnEntryFile(rootFile: string, key: OneFileCollection, id: string, entry: unknown, opts: { overwrite?: boolean } = {}): string {
  if (!isResourceFileStem(id)) throw new Error(`"${id}" cannot be a file name: use lowercase letters, digits, "-" and "_".`);
  const rel = resourceFilePath(basename(rootFile), key, id);
  const abs = insideFolder(dirname(rootFile), resolve(dirname(rootFile), rel));
  if (existsSync(abs) && !opts.overwrite) throw new Error(`${rel} exists. Each ${key === 'apps' ? 'app' : key.replace(/s$/, '')} has its own file: edit that file, or remove it first.`);
  mkdirSync(dirname(abs), { recursive: true });
  const body = ONE_FILE_LIST_COLLECTIONS.has(key) ? { [key]: [entry] } : { [key]: { [id]: entry } };
  writeManifest(abs, stringifyYaml(body, MANIFEST_YAML_OPTIONS));
  addManifestImport(rootFile, resourceImportEntry(basename(rootFile), key, id));
  return rel;
}

/**
 * The one-file layout for a YAML file that declares several entries (a
 * template's `<id>.yaml`): each entry of a one-file collection goes into its
 * own file, imported from the root ({@link writeOwnEntryFile}); what is left
 * (`skills`, …) stays in `file`. Returns the files written and whether
 * `file` still holds anything: when not, the caller removes it and its
 * import. Nothing is written unless the root is in the one-file layout.
 */
export function splitIntoOwnFiles(rootFile: string, file: string, opts: { overwrite?: boolean } = {}): { written: string[]; rest: boolean } | null {
  if (!oneFileLayout(rootFile)) return null;
  insideFolder(dirname(rootFile), file);
  const raw = parseManifestText(readFileSync(file, 'utf8'));
  const written: string[] = [];
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!isOneFileCollection(key)) {
      rest[key] = value;
      continue;
    }
    const entries: Array<[string, unknown]> = Array.isArray(value)
      ? value.map((entry) => [entry && typeof entry === 'object' && typeof (entry as { slug?: unknown }).slug === 'string' ? (entry as { slug: string }).slug : '', entry])
      : value && typeof value === 'object'
        ? Object.entries(value as Record<string, unknown>)
        : [];
    const kept: Array<[string, unknown]> = [];
    for (const [id, entry] of entries) {
      if (isResourceFileStem(id)) written.push(writeOwnEntryFile(rootFile, key, id, entry, opts));
      else kept.push([id, entry]);
    }
    if (kept.length > 0) rest[key] = Array.isArray(value) ? kept.map(([, entry]) => entry) : Object.fromEntries(kept);
  }
  const left = Object.keys(rest).length > 0;
  if (left) writeManifest(file, stringifyYaml(rest, MANIFEST_YAML_OPTIONS));
  return { written, rest: left };
}

/**
 * After a removal in the one-file layout (AD91): an imported file left with
 * no entry is deleted, with its folder when empty, and the root's import
 * entry that named only it is dropped (a folder entry that matches no YAML
 * file is an import error). Returns whether the file was deleted.
 */
export function dropEmptiedOwnFile(rootFile: string, file: string): boolean {
  if (file === rootFile || !existsSync(file)) return false;
  insideFolder(dirname(rootFile), file);
  let raw: Record<string, unknown>;
  try {
    raw = parseManifestText(readFileSync(file, 'utf8'));
  } catch {
    return false;
  }
  const empty = (value: unknown) => (Array.isArray(value) ? value.length === 0 : value && typeof value === 'object' ? Object.keys(value).length === 0 : value == null);
  if (!Object.values(raw).every(empty)) return false;
  rmSync(file);
  const folder = dirname(file);
  if (folder !== dirname(rootFile) && readdirSync(folder).length === 0) rmSync(folder, { recursive: true });
  const rel = relative(dirname(rootFile), file).split(sep).join('/');
  const doc = parseDocument(readFileSync(rootFile, 'utf8'));
  const imports = doc.get('imports', true) as { items?: Array<{ value?: unknown } | unknown> } | undefined;
  const items = imports?.items ?? [];
  const remainsUnder = (entry: string) => {
    const at = resolve(dirname(rootFile), entry);
    if (!existsSync(at)) return false;
    const yaml = (dir: string): boolean => readdirSync(dir, { withFileTypes: true }).some((d) => (d.isDirectory() ? yaml(resolve(dir, d.name)) : /\.ya?ml$/i.test(d.name)));
    return statSync(at).isDirectory() ? yaml(at) : true;
  };
  const index = items.findIndex((item) => {
    const value = item && typeof item === 'object' && 'value' in item ? (item as { value: unknown }).value : item;
    const entry = normalizeImportPath(value);
    if (entry === null) return false;
    if (entry === rel) return true;
    return rel.startsWith(`${entry}/`) && !remainsUnder(entry);
  });
  if (index >= 0) {
    if (items.length === 1) doc.delete('imports');
    else doc.deleteIn(['imports', index]);
    writeManifest(rootFile, doc.toString(MANIFEST_DOCUMENT_OPTIONS));
  }
  return true;
}

/**
 * Append an entry built from `fields` (insertion order) to the `section` list.
 * In the one-file layout a new trigger or connector goes to its own file (AD91).
 * Answers the file written, relative to the root manifest's folder.
 */
export function appendArrayBlock(section: string, fields: Record<string, unknown>, cwd?: string): string {
  const slug = fields.slug;
  const rootFile = manifestFile(cwd);
  if ((section === 'triggers' || section === 'connectors') && typeof slug === 'string' && oneFileLayout(rootFile)) {
    return writeOwnEntryFile(rootFile, section, slug, Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined && v !== null)));
  }
  appendToRoot(section, fields, cwd);
  return basename(rootFile);
}

function appendToRoot(section: string, fields: Record<string, unknown>, cwd?: string): void {
  const doc = parseDocument(readManifestText(cwd));
  const path = section.split('.');
  const existing = doc.getIn(path, true) as
    | { items?: Array<{ range?: [number, number, number] }>; range?: [number, number, number] }
    | undefined;
  if (existing?.range && Array.isArray(existing.items) && existing.items.length > 0) {
    const text = readManifestText(cwd);
    const firstStart = existing.items[0]?.range?.[0];
    if (firstStart !== undefined) {
      const lineStart = text.lastIndexOf('\n', firstStart - 1) + 1;
      const marker = text.slice(lineStart, firstStart);
      const dash = marker.lastIndexOf('-');
      if (dash >= 0) {
        const indent = marker.slice(0, dash);
        const rendered = renderYamlSequenceItem(fields, indent);
        const insertAt = existing.range[2];
        writeManifestText(`${text.slice(0, insertAt)}${rendered}${text.slice(insertAt)}`, cwd);
        return;
      }
    }
  }
  if (!doc.has(path[0])) {
    // Append as text: re-serializing the document re-indents comments and re-flows lists.
    const text = readManifestText(cwd);
    const header = path.map((segment, index) => `${'  '.repeat(index)}${segment}:\n`).join('');
    const item = renderYamlSequenceItem(fields, '  '.repeat(path.length));
    const separator = text.length === 0 || text.endsWith('\n\n') ? '' : text.endsWith('\n') ? '\n' : '\n\n';
    writeManifestText(`${text}${separator}${header}${item}`, cwd);
    return;
  }
  ensureYamlSeqPath(doc, path);
  const entry: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null) continue;
    entry[k] = v;
  }
  doc.addIn(path, doc.createNode(entry));
  writeManifestText(doc.toString(MANIFEST_DOCUMENT_OPTIONS), cwd);
}

/** Remove the `section` list entry whose `field` equals `value`. Returns false if not found. */
export function removeArrayBlock(section: string, field: string, value: string, cwd?: string): boolean {
  const file = declaringFile(section, value, cwd);
  const doc = parseDocument(readFileSync(file, 'utf8'));
  const path = section.split('.');
  const idx = findYamlArrayIndex(doc, path, field, value);
  if (idx < 0) return false;
  const seq = doc.getIn(path, true) as { items?: Array<{ range?: [number, number, number] }> };
  const range = seq.items?.[idx]?.range;
  // AD91: a trigger's or a connector's own file goes with its last entry.
  const root = manifestFile(cwd);
  const tidy = () => {
    if (file !== root && oneFileLayout(root)) dropEmptiedOwnFile(root, file);
  };
  if (!range) {
    doc.deleteIn([...path, idx]);
    writeManifest(file, doc.toString(MANIFEST_DOCUMENT_OPTIONS));
    tidy();
    return true;
  }
  const text = readFileSync(file, 'utf8');
  let start = text.lastIndexOf('\n', range[0] - 1) + 1;
  // A comment immediately above a sequence item belongs to that item. Remove
  // it with the item, but do not consume a blank separator or prior content.
  for (;;) {
    if (start === 0) break;
    const previousEnd = start - 1;
    const previousStart = text.lastIndexOf('\n', previousEnd - 1) + 1;
    const previousLine = text.slice(previousStart, previousEnd);
    if (!previousLine.trimStart().startsWith('#')) break;
    start = previousStart;
  }
  let end = range[2];
  if (end < text.length && text[end] === '\n') end += 1;
  spliceRange(file, text, [start, end], '');
  tidy();
  return true;
}

/**
 * Set a scalar `key` inside the `section` list entry identified by
 * `field = idValue`, in place. Returns false if no entry matches.
 */
export function setScalarInArrayBlock(
  section: string,
  field: string,
  idValue: string,
  key: string,
  value: string | number | boolean,
  cwd?: string,
): boolean {
  const file = declaringFile(section, idValue, cwd);
  const doc = parseDocument(readFileSync(file, 'utf8'));
  const path = section.split('.');
  const idx = findYamlArrayIndex(doc, path, field, idValue);
  if (idx < 0) return false;
  const valueNode = doc.getIn([...path, idx, key], true) as
    | { range?: [number, number, number] }
    | undefined;
  if (valueNode?.range) {
    replaceScalarNode(file, readFileSync(file, 'utf8'), valueNode.range, value);
  } else {
    doc.setIn([...path, idx, key], value);
    writeManifest(file, doc.toString(MANIFEST_DOCUMENT_OPTIONS));
  }
  return true;
}

function renderYamlScalar(value: string | number | boolean): string {
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return stringifyYaml(value, MANIFEST_YAML_OPTIONS).trimEnd();
}

/** Write `file` with `text[start, end)` replaced by `replacement`. */
function spliceRange(file: string, text: string, [start, end]: [number, number], replacement: string): void {
  writeManifest(file, `${text.slice(0, start)}${replacement}${text.slice(end)}`);
}

/** Replace the scalar at `range` (a YAML node's range) with `value`. */
function replaceScalarNode(file: string, text: string, range: [number, number, number], value: string | number | boolean): void {
  spliceRange(file, text, [range[0], range[1]], renderYamlScalar(value));
}

/** Set `key: value` inside a top-level map (e.g. `policy`), in place. Creates the map if absent. */
export function setTableScalar(
  table: string,
  key: string,
  value: string | number | boolean,
  cwd?: string,
): void {
  const doc = parseDocument(readManifestText(cwd));
  const path = table.split('.');
  const text = readManifestText(cwd);
  const currentValue = doc.getIn([...path, key], true) as
    | { range?: [number, number, number] }
    | undefined;
  if (currentValue?.range) {
    replaceScalarNode(manifestFile(cwd), text, currentValue.range, value);
    return;
  }
  const currentMap = doc.getIn(path, true) as
    | {
        items?: Array<{
          key?: { range?: [number, number, number] };
          value?: { range?: [number, number, number] };
        }>;
        range?: [number, number, number];
      }
    | undefined;
  if (currentMap?.range && Array.isArray(currentMap.items) && currentMap.items.length > 0) {
    const firstKeyStart = currentMap.items[0]?.key?.range?.[0];
    if (firstKeyStart !== undefined) {
      const lineStart = text.lastIndexOf('\n', firstKeyStart - 1) + 1;
      const indent = text.slice(lineStart, firstKeyStart);
      const insertAt = currentMap.range[2];
      writeManifestText(
        `${text.slice(0, insertAt)}${indent}${key}: ${renderYamlScalar(value)}\n${text.slice(insertAt)}`,
        cwd,
      );
      return;
    }
  }
  if (!doc.hasIn(path)) {
    const rendered = renderYamlMapPath(path, key, value);
    const separator = text.length === 0 || text.endsWith('\n') ? '' : '\n';
    writeManifestText(`${text}${separator}${rendered}`, cwd);
    return;
  }
  ensureYamlMapPath(doc, path);
  doc.setIn([...path, key], value);
  writeManifestText(doc.toString(MANIFEST_DOCUMENT_OPTIONS), cwd);
}

function renderYamlSequenceItem(fields: Record<string, unknown>, indent: string): string {
  const lines = stringifyYaml(fields, MANIFEST_YAML_OPTIONS).trimEnd().split('\n');
  // A blank line is a blank line of a block scalar: it stays empty, no trailing spaces.
  return lines
    .map((line, index) => (line === '' ? '\n' : `${indent}${index === 0 ? '- ' : '  '}${line}\n`))
    .join('');
}

function renderYamlMapPath(
  path: string[],
  key: string,
  value: string | number | boolean,
): string {
  const lines = path.map((segment, index) => `${'  '.repeat(index)}${segment}:`);
  lines.push(`${'  '.repeat(path.length)}${key}: ${renderYamlScalar(value)}`);
  return `${lines.join('\n')}\n`;
}

/**
 * Set `<map>.<key>: <value>` in one YAML file and end that line with
 * `# <comment>`. Text surgery, so every other comment and the file's layout
 * stay. The value of an existing entry is replaced, and its trailing comment
 * with it: that comment described the old value. A new entry goes after the
 * map's last entry. A map the file lacks is appended at the end of the file.
 * Returns what changed.
 */
export function setYamlMapEntry(
  file: string,
  map: string,
  key: string,
  value: string,
  comment?: string,
): 'replaced' | 'added' | 'created' {
  const text = readFileSync(file, 'utf8');
  const doc = parseDocument(text);
  const suffix = comment ? `  # ${comment}` : '';
  const line = `${key}: ${renderYamlScalar(value)}${suffix}`;
  const current = doc.getIn([map, key], true) as { range?: [number, number, number] } | undefined;
  if (current?.range) {
    const [start, end] = current.range;
    const lineEnd = text.indexOf('\n', end) === -1 ? text.length : text.indexOf('\n', end);
    // Only a comment (or nothing) may follow the value on its line.
    const rest = /^[ \t]*(#.*)?$/.test(text.slice(end, lineEnd)) ? lineEnd : end;
    spliceRange(file, text, [start, rest], `${renderYamlScalar(value)}${suffix}`);
    return 'replaced';
  }
  const node = doc.get(map, true) as
    | { flow?: boolean; items?: Array<{ key?: { range?: [number, number, number] } }>; range?: [number, number, number] }
    | undefined;
  const firstKey = node?.items?.[0]?.key?.range?.[0];
  if (node?.range && !node.flow && firstKey !== undefined) {
    const indent = text.slice(text.lastIndexOf('\n', firstKey - 1) + 1, firstKey);
    // Right after the line of the last entry's value (`range[1]`), before any
    // comment lines that follow the map (`range[2]` would include them).
    const end = node.range[1];
    const lineEnd = text.indexOf('\n', end);
    const insertAt = text[end - 1] === '\n' ? end : lineEnd === -1 ? text.length : lineEnd + 1;
    const head = text.slice(0, insertAt);
    writeManifest(file, `${head}${head.endsWith('\n') ? '' : '\n'}${indent}${line}\n${text.slice(insertAt)}`);
    return 'added';
  }
  if (doc.has(map)) {
    // `map:` with no entries (null) or a flow map: rebuild it through the AST,
    // carrying the old node's comments over.
    const old = doc.get(map, true) as YamlComments & { toJSON?: () => unknown };
    const entries = old?.toJSON?.();
    const fresh = doc.createNode({ ...(entries && typeof entries === 'object' ? entries : {}), [key]: value }) as YamlComments & {
      get(key: string, keepScalar: true): YamlComments;
    };
    fresh.commentBefore = old?.commentBefore;
    fresh.comment = old?.comment;
    if (comment) fresh.get(key, true).comment = ` ${comment}`;
    doc.set(map, fresh);
    writeManifest(file, doc.toString(MANIFEST_DOCUMENT_OPTIONS));
    return 'added';
  }
  const separator = text.length === 0 || text.endsWith('\n\n') ? '' : text.endsWith('\n') ? '\n' : '\n\n';
  writeManifest(file, `${text}${separator}${map}:\n  ${line}\n`);
  return 'created';
}

/**
 * Add `path` to the root manifest's `imports:` list, comments kept. Returns
 * `present` when the list already names it.
 */
export function addManifestImport(file: string, path: string): 'added' | 'present' {
  const doc = parseDocument(readFileSync(file, 'utf8'));
  const current = doc.get('imports');
  const listed = current && typeof current === 'object' && 'items' in current
    ? (current as { items: Array<{ value?: unknown } | unknown> }).items.map((item) =>
        item && typeof item === 'object' && 'value' in item ? String((item as { value: unknown }).value) : String(item))
    : [];
  if (listed.some((entry) => entry.replace(/\/$/, '') === path.replace(/\/$/, ''))) return 'present';
  if (listed.length > 0) doc.addIn(['imports'], path);
  else doc.set('imports', [path]);
  writeManifest(file, doc.toString(MANIFEST_DOCUMENT_OPTIONS));
  return 'added';
}

/**
 * True when the manifest declares `environments.<name>` (an older
 * `sandbox.templates` file counts: it reads as environments). In the one-file
 * layout (AD91) the merged manifest is read, so an environment in
 * `environments/<name>.yaml` counts; otherwise the root alone, as before.
 */
export function environmentExists(name: string, cwd?: string): boolean {
  const environments = (oneFileLayout(manifestFile(cwd)) ? readParsedManifest(cwd) : parseManifestText(readManifestText(cwd))).environments;
  return Boolean(environments && typeof environments === 'object' && !Array.isArray(environments) && name in environments);
}

/** The file that declares `environments.<name>` in the one-file layout (AD91): its imported file, or null for the root. */
function environmentFile(name: string, cwd?: string): string | null {
  const root = manifestFile(cwd);
  if (!oneFileLayout(root)) return null;
  const origin = resolveLocalManifestImports(root).origins.environments[name];
  return origin && origin !== basename(root) ? insideFolder(dirname(root), resolve(dirname(root), origin)) : null;
}

/**
 * Create, change or delete `environments.<name>` in the root manifest, comments
 * kept. An older `sandbox.templates` file is rewritten to `environments` first
 * (the `environments` deprecation), so the edit lands on the current shape.
 * `fields`: a value of `undefined` deletes that key; `null` for the whole
 * argument deletes the environment. Returns what changed.
 */
export function editEnvironment(
  name: string,
  fields: Record<string, unknown> | null,
  cwd?: string,
): 'created' | 'updated' | 'removed' | 'absent' {
  const root = manifestFile(cwd);
  // AD91: an environment in its own file is edited there; a new one in the one-file layout gets its own file.
  const own = environmentFile(name, cwd);
  if (!own && fields !== null && oneFileLayout(root) && !environmentExists(name, cwd)) {
    writeOwnEntryFile(root, 'environments', name, Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)));
    return 'created';
  }
  const file = own ?? root;
  const doc = parseDocument(fixManifestText(own ? readFileSync(own, 'utf8') : readManifestText(cwd)).text);
  const current = doc.getIn(['environments', name], true);
  const exists = doc.hasIn(['environments', name]);
  if (fields === null) {
    if (!exists) return 'absent';
    doc.deleteIn(['environments', name]);
    writeManifest(file, doc.toString(MANIFEST_DOCUMENT_OPTIONS));
    if (own) dropEmptiedOwnFile(root, own);
    return 'removed';
  }
  if (!exists || !current || typeof current !== 'object' || !('set' in current)) {
    const values = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
    if (!doc.has('environments')) doc.set('environments', doc.createNode({}));
    doc.setIn(['environments', name], doc.createNode(values));
  } else {
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined) doc.deleteIn(['environments', name, key]);
      else doc.setIn(['environments', name, key], doc.createNode(value));
    }
  }
  writeManifest(file, doc.toString(MANIFEST_DOCUMENT_OPTIONS));
  return exists ? 'updated' : 'created';
}
