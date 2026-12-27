/**
 * The first step of the switch for a workspace whose manifest is in an old
 * format (`kortix.toml`, or `kortix_version` 1 or 2): the config goes to the
 * current format, in one config volume version of its own, before the agents
 * move into their own files. Until then every reader converts such a manifest
 * in memory, on each read.
 *
 * The files are what any config save of such a workspace writes
 * (`manifestWrites`, manifest-io.ts): the manifest as `kortix.yaml`, each
 * agent and command prompt without its frontmatter, and the replaced files
 * removed. Three things differ, so nothing changes for a session or a person:
 * - `evals` stays in the manifest. Its reader never reads the conversion.
 * - A prompt file that is also a skill's file or a root instruction file
 *   keeps its frontmatter: the agent compile leaves that out by itself.
 * - A copy of an agent's prompt that nothing reads, in the OpenCode folder
 *   the manifest names, goes. Once the manifest names no such folder, no rule
 *   hides that copy from the people the agent is closed to.
 *
 * Then the proof ({@link whatItSays}): the config as git, or the volume,
 * serves it now, and the config after the conversion, say the same. When they
 * do not, or the result does not validate, the switch refuses and nothing is
 * written.
 */
import { isTable, legacyAgentPromptFiles, ManifestSyntaxError, parseManifestText, safeAgentFile } from '@kortix/manifest-schema';
import { promptFileStillNeeded, sameData } from '../agent-files';
import { changedParts, compiledAgentSet, CONFIG_CONVERSION_MESSAGE } from '../agent-split-plan';
import { configReferences } from '../config-source';
import { checkConfigChange } from '../config-source/apply-change';
import { type MemoryFile, memoryVersion } from '../config-source/memory';
import type { ConfigRefReader } from '../config-source/types';
import { isRepoFileNotFoundError } from '../git/files';
import { saveConfigChange, systemConfigWriter } from '../lib/config-save';
import type { ProjectRow } from '../lib/serializers';
import { type ManifestWrites, manifestWrites, ManifestWriteRefusedError, parsedManifestFromFile } from '../manifest-io';
import { ConfigSwitchRefusedError } from './errors';

type Table = Record<string, unknown>;

export interface ConfigConversion {
  /** 1: `kortix.toml` or `kortix_version: 1`. */
  from: 1 | 2;
  files: ManifestWrites['files'];
  removes: string[];
  /** What the current format has no place for: it had no effect before either. */
  dropped: string[];
}

export interface ConversionInput {
  /** The project as it reads once the flag is written. */
  project: ProjectRow;
  /** The config, and the commit or version it comes from. */
  files: readonly MemoryFile[];
  version: string;
  /** What serves the workspace now, when it is not `files`: git, which reads a symlink as its target's name. */
  served?: ConfigRefReader;
}

/** `files` once `writes` are written and `removes` are gone. */
export function withWrites(files: readonly MemoryFile[], { files: writes, removes }: { files: ManifestWrites['files']; removes: readonly string[] }): MemoryFile[] {
  const out = new Map(files.map((file) => [file.path, file]));
  for (const path of removes) out.delete(path);
  for (const { path, content } of writes) out.set(path, { path, bytes: new Uint8Array(Buffer.from(content)), mode: out.get(path)?.mode ?? 0o644 });
  return [...out.values()];
}

/** What the conversion of the config writes; null when it is in the current format. Throws the refusal; writes nothing. */
export async function planConversion(input: ConversionInput): Promise<ConfigConversion | null> {
  const { project, files, version } = input;
  const conversion = await provenConversion(input);
  if (!conversion) return null;
  const writer = await systemConfigWriter(project.accountId)();
  if (!writer) throw new ConfigSwitchRefusedError('config_switch_conversion_refused', 'No one could be found to save the converted config as. Nothing was changed.');
  const before = memoryVersion(version, files, project.manifestPath ?? null);
  const refusal = await checkConfigChange(writer.actor, project, { files: conversion.files, removes: conversion.removes, message: CONFIG_CONVERSION_MESSAGE }, before.view, { system: true });
  if (refusal) throw refusedSave(refusal.code, refusal);
  return conversion;
}

/** The conversion, proven to say the same as what serves now. Reads `files` and `served` alone. */
export async function provenConversion({ project, files, version, served }: Omit<ConversionInput, 'project'> & { project: Pick<ProjectRow, 'manifestPath'> }): Promise<ConfigConversion | null> {
  const before = memoryVersion(version, files, project.manifestPath ?? null);
  const found = await before.reader.readManifestFile();
  if (!found?.legacy) return null;
  const { legacy } = found;
  if (legacy.error) throw invalid([found.path]);
  const manifest = parsedManifestFromFile(found);
  const evals = evalsOf(found);
  if (evals !== undefined) manifest.raw.evals = evals;
  let writes: ManifestWrites;
  try {
    writes = manifestWrites(manifest);
  } catch (err) {
    if (err instanceof ManifestWriteRefusedError) throw invalid(err.issues.map((issue) => issue.path));
    throw err;
  }
  const held = new Set(files.map((file) => file.path));
  const named = configReferences(manifest.raw, manifest.imports?.files.map((file) => file.path) ?? []);
  const shared = { files: new Set<string>(), folders: Object.values(isTable(manifest.raw.skills) ? manifest.raw.skills : {}).map(String) };
  const written = writes.files.filter(({ path }) => !(path in legacy.overlay && held.has(path) && promptFileStillNeeded(path, shared)));
  const unread = legacy.opencodeDir ? Object.keys(isTable(manifest.raw.agents) ? manifest.raw.agents : {}).flatMap((name) => legacyAgentPromptFiles(name, legacy.opencodeDir)).filter((path) => path.startsWith(`${legacy.opencodeDir}/`)) : [];
  const kept = new Set(written.map((file) => file.path));
  const removes = [...new Set([...writes.deletes, ...unread])].filter((path) => held.has(path) && !kept.has(path) && !promptFileStillNeeded(path, named)).sort();
  const conversion: ConfigConversion = {
    from: legacy.from,
    files: written.sort((a, b) => (a.path < b.path ? -1 : 1)),
    removes,
    dropped: legacy.dropped.filter((note) => evals === undefined || !note.startsWith('evals ')),
  };
  const after = memoryVersion(version, withWrites(files, conversion), project.manifestPath ?? null);
  const changed = differences(await whatItSays(served ?? before.reader), await whatItSays(after.reader));
  if (changed.length) {
    throw new ConfigSwitchRefusedError('config_switch_conversion_differs', `The manifest is in an old format, and its conversion would change ${changed.length} part(s) of the config: ${changed.slice(0, 5).join(', ')}. Nothing was changed.`, { paths: changed });
  }
  return conversion;
}

/** Saves the conversion on `base`, the version it was planned on. */
export async function saveConversion(project: ProjectRow, conversion: ConfigConversion, base: string): Promise<void> {
  const { files, removes } = conversion;
  const saved = await saveConfigChange(systemConfigWriter(project.accountId), project, { files, removes, base, message: CONFIG_CONVERSION_MESSAGE }, 'kortix.yaml');
  if (saved.ok) return;
  if (saved.conflict) throw new ConfigSwitchRefusedError('config_switch_config_changed', 'Somebody saved the config while the switch converted it. Nothing of theirs was changed. Turn config_volume on again.');
  throw refusedSave(saved.code ?? 'unknown', saved.body);
}

const invalid = (paths: readonly string[]) =>
  new ConfigSwitchRefusedError('config_switch_manifest_invalid', `The manifest is in an old format, and its conversion holds ${paths.length} error(s): ${paths.slice(0, 5).join(', ')}. Fix them in the repository, then turn config_volume on again. Nothing was changed.`, { paths });

const refusedSave = (code: string, body: object) => {
  const { paths, issues } = body as { paths?: string[]; issues?: Array<{ path: string }> };
  if (code === 'MANIFEST_INVALID') return invalid((issues ?? []).map((issue) => issue.path));
  return new ConfigSwitchRefusedError('config_switch_conversion_refused', `The manifest is in an old format, and its conversion cannot be saved (${code}). Nothing was changed.`, paths ? { paths } : {});
};

/** The `evals` of a YAML manifest, which their reader takes from the file's own text (evals/config.ts). */
function evalsOf({ path, rootContent }: { path: string; rootContent: string }): unknown {
  if (path.endsWith('.toml')) return undefined;
  const root = parseManifestText(rootContent);
  return isTable(root) ? root.evals : undefined;
}

interface Said {
  raw: Table;
  prompts: Map<string, string>;
}

/** What every reader of the config acts on: the merged manifest, and the text of each prompt as the agent compile reads it. */
async function whatItSays(reader: ConfigRefReader): Promise<Said> {
  const found = await reader.readManifestFile();
  if (!found) throw new ManifestSyntaxError('The config has no manifest');
  const { kortix_version: _version, imports: _imports, evals: _evals, ...raw } = parsedManifestFromFile(found).raw as Table;
  const evals = evalsOf(found);
  const prompts = new Map<string, string>();
  for (const entry of [raw.agents, raw.commands].flatMap((entries) => Object.values(isTable(entries) ? entries : {}))) {
    const path = isTable(entry) && typeof entry.prompt_file === 'string' && safeAgentFile(entry.prompt_file) ? entry.prompt_file : null;
    if (!path || prompts.has(path)) continue;
    try {
      prompts.set(path, found.legacy?.overlay[path] ?? (await reader.readFile(path)));
    } catch (err) {
      if (!isRepoFileNotFoundError(err)) throw err;
    }
  }
  return { raw: evals === undefined ? raw : { ...raw, evals }, prompts };
}

/** The parts that differ: `agents.<name>` and the other keys, or a named entry of one. */
function differences(was: Said, is: Said): string[] {
  const out = new Set<string>();
  for (const key of new Set([...Object.keys(was.raw), ...Object.keys(is.raw)])) {
    const [a, b] = [was.raw[key], is.raw[key]];
    if (sameData(a, b)) continue;
    if (!isTable(a) || !isTable(b)) out.add(key);
    else for (const name of new Set([...Object.keys(a), ...Object.keys(b)])) if (!sameData(a[name], b[name])) out.add(`${key}.${name}`);
  }
  // Without a `default_agent` the first agent is the default.
  const order = ({ raw }: Said) => Object.keys(isTable(raw.agents) ? raw.agents : {})[0];
  if (was.raw.default_agent === undefined && order(was) !== order(is)) out.add('default_agent');
  const compiled = changedParts(compiledAgentSet(was.raw, was.prompts), compiledAgentSet(is.raw, is.prompts));
  for (const name of compiled.agents) out.add(`agents.${name}`);
  // The issues follow from the parts above.
  for (const key of compiled.keys) if (key !== 'manifest_issues' || !out.size) out.add(key);
  return [...out].sort();
}
