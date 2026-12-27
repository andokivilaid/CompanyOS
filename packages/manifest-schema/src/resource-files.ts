/**
 * One file per resource (decision AD91; AD67 for agents): while the flag
 * `path_access` is on, every agent, connector, trigger, app, environment,
 * tool, command and extension is declared in its own file beside the root
 * manifest, and the root manifest holds only its root keys and `imports:`.
 * A share of a file then shares that resource alone.
 *
 *   kortix.yaml                           root keys and `imports:`
 *   agents/<name>.yaml                    `agents: { <name>: … }`
 *   connectors/<slug>/connector.yaml      `connectors: [ { slug: <slug>, … } ]`
 *   triggers/<slug>.yaml                  `triggers: [ { slug: <slug>, … } ]`
 *   app-configs/<slug>.yaml               `apps: { <slug>: … }`
 *   environments/<name>.yaml              `environments: { <name>: … }`
 *   tools/<name>.yaml                     `tools: { <name>: tools/<name>.ts }`
 *   commands/<name>.yaml                  `commands: { <name>: … }`
 *   extensions/<name>.yaml                `extensions: { <name>: … }`
 *
 * The root imports each folder (`triggers/`), and each connector file by its
 * path: a connector's folder may also hold its spec files (an OpenAPI
 * `spec.yaml`), which a folder import would read as manifest files.
 *
 * An App's definition is config, so it is never under `apps/`: `apps/<slug>/`
 * is the App's source, workspace content (config-source/config-paths.ts in
 * the API). It is in `app-configs/`.
 *
 * Skills stay where they are: a skill is a folder (`skills/<slug>/`), and its
 * one-line `skills:` entry stays in the root. Policies (`policies`, `policy`,
 * `approvals`) are root keys and stay in the root: they hold the workspace's
 * defaults for every connector, not one resource. Secrets are no file (AD92).
 *
 * Dependency-free but for the slug rule, and pure: the API (the split, the
 * writers, the save check) and the CLI (its writers) read the one layout.
 */
import { SLUG_RE } from './constants';

/** The collections that hold one file per entry while `path_access` is on. */
export const ONE_FILE_COLLECTIONS = ['agents', 'connectors', 'triggers', 'apps', 'environments', 'tools', 'commands', 'extensions'] as const;

export type OneFileCollection = (typeof ONE_FILE_COLLECTIONS)[number];

/** A one-file collection besides agents (AD91). */
export type ResourceCollection = Exclude<OneFileCollection, 'agents'>;

/** The one-file collections besides agents (AD91), in layout order. */
export const RESOURCE_COLLECTIONS: readonly ResourceCollection[] = ['connectors', 'triggers', 'apps', 'environments', 'tools', 'commands', 'extensions'];

/** The collections a manifest declares as lists, each entry keyed by its `slug`. */
export const ONE_FILE_LIST_COLLECTIONS: ReadonlySet<OneFileCollection> = new Set(['connectors', 'triggers']);

/** The folder of each collection's files, beside the root manifest. */
export const RESOURCE_FILE_FOLDERS: Readonly<Record<OneFileCollection, string>> = {
  agents: 'agents',
  connectors: 'connectors',
  triggers: 'triggers',
  apps: 'app-configs',
  environments: 'environments',
  tools: 'tools',
  commands: 'commands',
  extensions: 'extensions',
};

/** The file name of a connector in its own folder: `connectors/<slug>/connector.yaml`. */
export const CONNECTOR_FILE_NAME = 'connector.yaml';

/** The words a message uses for one entry of each collection. */
export const RESOURCE_NOUNS: Readonly<Record<OneFileCollection, string>> = {
  agents: 'Agent',
  connectors: 'Connector',
  triggers: 'Trigger',
  apps: 'App',
  environments: 'Environment',
  tools: 'Tool',
  commands: 'Command',
  extensions: 'Extension',
};

/** The folder of root manifest `rootPath`, with a trailing `/`: `''` for `kortix.yaml`, `config/` for `config/kortix.yaml`. */
export function manifestRootDir(rootPath: string): string {
  return rootPath.slice(0, rootPath.lastIndexOf('/') + 1);
}

/**
 * Whether `id` can be a file name: the manifest's slug rule (`SLUG_RE`:
 * lowercase letters, digits, `-` and `_`, first a letter or digit, at most
 * 128 characters). Every collection's own name rule is as strict or
 * stricter, so a valid entry always has a file; an invalid one stays where it
 * is, and the validator names it.
 */
export function isResourceFileStem(id: string): boolean {
  return SLUG_RE.test(id);
}

/** The folder of collection `key` beside the root manifest, with no trailing slash: `triggers`, or `config/triggers`. */
export function resourceFolderOf(rootPath: string, key: OneFileCollection): string {
  return `${manifestRootDir(rootPath)}${RESOURCE_FILE_FOLDERS[key]}`;
}

/** The own file of entry `id` of collection `key`: `triggers/<id>.yaml`, `connectors/<id>/connector.yaml`. */
export function resourceFilePath(rootPath: string, key: OneFileCollection, id: string): string {
  const folder = resourceFolderOf(rootPath, key);
  return key === 'connectors' ? `${folder}/${id}/${CONNECTOR_FILE_NAME}` : `${folder}/${id}.yaml`;
}

/**
 * The `imports:` entry of the root that takes in entry `id`'s file: the
 * folder (`triggers/`) for every collection but connectors, whose file is
 * named alone (`connectors/<id>/connector.yaml`).
 */
export function resourceImportEntry(rootPath: string, key: OneFileCollection, id: string): string {
  return key === 'connectors' ? resourceFilePath(rootPath, key, id) : `${resourceFolderOf(rootPath, key)}/`;
}

/**
 * Whether `path` is the own file of entry `id` of collection `key`: the path
 * {@link resourceFilePath} names, or its `.yml` spelling.
 */
export function isOwnResourceFile(rootPath: string, key: OneFileCollection, id: string, path: string): boolean {
  const own = resourceFilePath(rootPath, key, id);
  return path === own || path === own.replace(/\.yaml$/, '.yml');
}

/**
 * The entry whose own file `path` is in collection `key` (its stem), or
 * null: `triggers/<id>.yaml` → `<id>`; `connectors/<id>/connector.yaml` →
 * `<id>`.
 */
export function resourceFileEntry(rootPath: string, key: OneFileCollection, path: string): string | null {
  const folder = `${resourceFolderOf(rootPath, key)}/`;
  if (!path.startsWith(folder)) return null;
  const rest = path.slice(folder.length);
  const match = key === 'connectors' ? /^([^/]+)\/connector\.ya?ml$/.exec(rest) : /^([^/]+)\.ya?ml$/i.exec(rest);
  return match && isResourceFileStem(match[1]!) ? match[1]! : null;
}

/**
 * The import entries the one-file layout adds to the root, for `key`: the
 * folder entry, or for connectors any connector file. True when `entry`
 * (a root `imports:` value, normalized: no trailing `/`) is one of them.
 */
export function isResourceImportEntry(rootPath: string, key: OneFileCollection, entry: string): boolean {
  const folder = resourceFolderOf(rootPath, key);
  if (key !== 'connectors') return entry === folder;
  return resourceFileEntry(rootPath, key, entry) !== null;
}

/** The collection of a one-file import entry ({@link isResourceImportEntry}), or null. */
export function resourceImportCollection(rootPath: string, entry: string): OneFileCollection | null {
  return ONE_FILE_COLLECTIONS.find((key) => isResourceImportEntry(rootPath, key, entry)) ?? null;
}
