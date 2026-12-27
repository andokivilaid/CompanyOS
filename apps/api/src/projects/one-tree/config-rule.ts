/**
 * Which files of `/Project` would become config, or code an agent runs, at
 * their new place. `/Project` is written with a files right alone, so the
 * switch never brings a new file there: nobody who may change config has saved
 * it. Two questions, both of the config that is served now:
 * - {@link servedConfigTest}, by path: what the manifest (a folder it imports
 *   whole, too), a legacy config folder and the sandbox templates name, and what those files read in turn (a tool's
 *   imports, an eval's tasks, an API index's files);
 * - {@link loadedByAgents}, by content: what the release builder itself would
 *   load once the files are there (a skill's links, a tool's folder, package
 *   files, and whatever it learns to follow later).
 */
import { templateDockerfilePaths } from '../../snapshots/templates';
import { configSourceFor } from '../config-source';
import type { ParsedManifest } from '../trigger-types';
import { type ConfigPathRules, isRuntimeConfigPath, manifestReferences, openedPath } from '../config-source/config-paths';
import { nestedReadsAt } from '../lib/agent-boundary-targets';
import { servedConfigWriteRule } from '../lib/config-volume-head';
import type { ProjectRow } from '../lib/serializers';

/** Throws when the served config cannot be read whole: nothing is known to be no config then. */
export async function servedConfigTest(project: ProjectRow): Promise<(path: string) => boolean> {
  const rules = (await servedConfigWriteRule(project))?.rules;
  const manifest = await configSourceFor(project, { gitAuth: 'none' }).readManifest({ rethrowReadErrors: true });
  if (!rules?.references || !manifest?.raw) throw new Error('the served manifest cannot be read');
  return configTestOf(manifest, rules, await nestedReadsAt(project, manifest.raw), await templateDockerfilePaths(project.projectId));
}

/** {@link servedConfigTest} of a manifest that no store may serve yet. `nested`: the paths the files it names read in turn. */
export function configTestOf(manifest: ParsedManifest, rules: ConfigPathRules, nested: (path: string) => boolean, templates: readonly string[]): (path: string) => boolean {
  // An import may name a folder: every YAML in it is manifest text, one that is not there yet too.
  const imported = [manifest.raw, ...(manifest.imports?.files ?? []).map((file) => file.raw)].flatMap((doc) => (Array.isArray(doc?.imports) ? doc.imports : []));
  const named = [
    ...imported.flatMap((path) => (typeof path === 'string' ? (openedPath(path) ?? []) : [])),
    ...manifestReferences(manifest.raw, manifest.imports?.files.map((file) => file.path) ?? [], manifest.legacy?.opencodeDir ?? null).map((ref) => ref.path),
    ...(manifest.legacy?.opencodeDir ? [openedPath(manifest.legacy.opencodeDir) ?? manifest.legacy.opencodeDir] : []),
    ...templates.map((path) => openedPath(path) ?? path),
  ];
  return (path) => isRuntimeConfigPath(path, rules) || nested(path) || named.some((at) => path === at || path.startsWith(`${at}/`));
}

/** The paths of `files` an agent's release would load if they were added to version `head`. Throws past the builder's bounds. */
export async function loadedByAgents(project: ProjectRow, head: string, files: ReadonlyArray<{ path: string; bytes: Uint8Array }>): Promise<Set<string>> {
  if (!files.length) return new Set();
  // Loaded here: the release builder loads the projects surface.
  const { volumeReleaseClosureWith } = await import('../../config-releases/builder');
  const loaded = await volumeReleaseClosureWith(project, head, new Map(files.map(({ path, bytes }) => [path, bytes])));
  return new Set(files.map(({ path }) => path).filter((path) => loaded.has(path)));
}
