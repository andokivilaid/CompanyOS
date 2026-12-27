/**
 * The agents and skills a project's config declares, for the agent and skill
 * scope (`resourceDenierAtRef`): at the head, from the head config the scope
 * loads (`headDeclaredResources`), and at one version, for a read at that
 * version (`declaredResourcesAt`).
 *
 * The scope keys on agent names, prompt files and skill folders. It reads
 * every declaration of the merged manifest document (`scopeDeclarations`),
 * whatever the validator says of it, and never a SKILL.md. Every Kortix skill
 * the config does not name is listed too (`withKortixSkills`).
 *
 * The scope fails closed on a config it cannot read whole
 * (`UndecidedScopeError`): the manifest read failed, the ref it was read at
 * does not resolve, its imports do not resolve, a legacy file does not
 * convert, a declaration has a shape no reader takes, or the root is not YAML
 * and no earlier version whose root is was read whole. A root that is not
 * YAML reads as the newest earlier version whose root is, as the runtime
 * reads it (`readManifest`). A ref that resolves and holds no manifest
 * declares nothing.
 *
 * A legacy manifest reads as its conversion, and keeps the OpenCode folder
 * it names (`opencodeDir`): an agent also owns its prompt files in the legacy
 * OpenCode folders (`legacyAgentPromptFiles`), which the conversion may read
 * and `kortix validate --fix` may leave behind.
 */
import { isManifestSyntaxError, MANIFEST_IMPORTS_KEY, MANIFEST_SYNTAX_ISSUE_PATH, parseManifestText } from '@kortix/manifest-schema';
import type { GitBackedProject } from '../git';
import { resolveCommitSha } from '../git';
import { kortixSkillsBesides, LEGACY_SYNTAX_ISSUE_PATH } from '../git/config';
import { canonicalTreePath } from '../git/mirror';
import type { ProjectConfigSummary } from '../git/types';
import { configSourceFor, type ConfigManifestFile, type ConfigSource } from '../config-source';
import { VOLUME_VERSION_ID } from '../config-source/volume';
import { CONFIG_LIST_MAX_PAGES, findConfigVolume, listConfigVersions } from '../config-volume';
import { lastGoodManifestCommit, parsesAsYaml } from '../manifest-io';
import { sessionReadRef } from './session-read-ref';

/**
 * What the scope reads from a config: each agent's name and prompt file, each
 * skill's name and SKILL.md, and the OpenCode folder a legacy manifest names.
 */
export type DeclaredResources = {
  agents?: ReadonlyArray<{ name: string; path?: string | null }>;
  skills?: ReadonlyArray<{ name: string; path: string }>;
  opencodeDir?: string;
};

/**
 * How every manifest here is read: a version that does not exist throws, and
 * a compile a config volume read starts is a compile on a request path (a
 * scope read): it lists each folder in at most `CONFIG_LIST_MAX_PAGES` pages,
 * all its folders in at most `CONFIG_COMPILE_MAX_LIST_PAGES`, and reads at
 * most `CONFIG_COMPILE_MAX_READ_BYTES` of files; past one of them the read
 * throws, and the caller hides that version's paths.
 */
const AT_VERSION = { strictRef: true, maxListPages: CONFIG_LIST_MAX_PAGES } as const;

/** A config that cannot decide the agent and skill scope; the message says why. The scope then fails closed. */
export class UndecidedScopeError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'UndecidedScopeError';
  }
}

/** How many earlier config volume versions one walk reads at most: the git walk reads at most 20 versions of the file (`findLastGoodManifestCommit`). */
const LAST_GOOD_VOLUME_VERSIONS = 20;

/** The `manifest_health` states of a config whose manifest was read, or found absent. The others (`unreadable`, `restricted`, `repository_disconnected`) read nothing. */
const READ_STATES: ReadonlySet<string> = new Set(['ok', 'issues', 'missing']);

/**
 * The errors the config loader reports when it read less than the whole
 * manifest: imports that do not resolve (it reads the root file alone), a
 * legacy file that does not convert (it reads an empty manifest). The loader
 * lists them before every validation issue, so the issue limit never drops one.
 *
 * A function, not a module-level set: `git/config` and this module import each
 * other (through the config source and held changes), so a module-level read
 * of `LEGACY_SYNTAX_ISSUE_PATH` can run before `git/config` sets it.
 */
function isPartialRead(path: string): boolean {
  return path === MANIFEST_IMPORTS_KEY || path === LEGACY_SYNTAX_ISSUE_PATH;
}

/**
 * The resources the head config declares (`loadConfigWithFiles`), with the
 * Kortix skills it does not name. Throws `UndecidedScopeError` when the config
 * cannot decide the scope:
 * - the manifest was not read (`manifest_health.state` is not `ok`, `issues`
 *   or `missing`);
 * - the ref it was read at does not resolve (`signals.refResolved` false):
 *   `missing` there is no answer;
 * - it was read in part ({@link isPartialRead});
 * - it does not parse, and the loader read no version that parses (repair mode);
 * - a declaration has a shape no reader takes ({@link scopeDeclarations}).
 * A manifest that does not parse decides by the last version that parses,
 * which the loader reads whole. A ref that resolves and holds no manifest
 * declares nothing.
 */
export function headDeclaredResources(
  config: Pick<ProjectConfigSummary, 'manifest' | 'manifest_health'> & Partial<Pick<ProjectConfigSummary, 'signals' | 'legacy_opencode_dir'>>,
): DeclaredResources {
  const health = config.manifest_health;
  if (!READ_STATES.has(health.state)) throw new UndecidedScopeError(`the manifest was not read (${health.state})`);
  if (config.signals?.refResolved === false) throw new UndecidedScopeError('the ref the manifest was read at does not resolve');
  const partial = health.issues.find((issue) => issue.severity === 'error' && isPartialRead(issue.path));
  if (partial) throw new UndecidedScopeError(`the manifest was read in part: ${partial.message}`);
  const syntaxError = health.issues.some((issue) => issue.path === MANIFEST_SYNTAX_ISSUE_PATH);
  if (syntaxError && Object.keys(config.manifest).length === 0) throw new UndecidedScopeError('the manifest does not parse, and no version that parses was read');
  return withKortixSkills(scopeDeclarations(config.manifest, config.legacy_opencode_dir));
}

/**
 * Every agent and skill the merged manifest document `raw` declares, with its
 * file: an agent's `prompt_file` (none without one), a skill's folder. The
 * validator's verdict is not read: an agent the runtime turns off or drops (an
 * invalid name, a block it rejects) still owns its prompt file. A legacy
 * conversion adds the OpenCode folder its manifest names (`opencodeDir`).
 * Throws `UndecidedScopeError` for a declaration whose file cannot be read: an
 * `agents` or `skills` that is not a map, an agent block that is not a map, a
 * `prompt_file` that is not text, or a skill folder that is not text or is the
 * repository root.
 */
export function scopeDeclarations(raw: Record<string, unknown>, opencodeDir?: string): DeclaredResources {
  return {
    agents: Object.entries(declarationMap(raw.agents, 'agents')).map(([name, block]) => ({ name, path: agentPromptFile(name, block) })),
    skills: Object.entries(declarationMap(raw.skills, 'skills')).map(([name, folder]) => ({ name, path: `${skillFolder(name, folder)}/SKILL.md` })),
    ...(opencodeDir ? { opencodeDir } : {}),
  };
}

/** A registry of declarations: absent or null declares nothing, and anything but a map cannot be read. */
function declarationMap(value: unknown, key: string): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new UndecidedScopeError(`\`${key}\` is not a map`);
  return value as Record<string, unknown>;
}

/** An agent block's prompt file, or null: a null block, or a block with no `prompt_file`, keeps the agent in the manifest. */
function agentPromptFile(name: string, block: unknown): string | null {
  if (block === null) return null;
  if (typeof block !== 'object' || Array.isArray(block)) throw new UndecidedScopeError(`\`agents.${name}\` is not a map`);
  const file = (block as Record<string, unknown>).prompt_file;
  if (file === undefined || file === null) return null;
  if (typeof file !== 'string') throw new UndecidedScopeError(`\`agents.${name}.prompt_file\` is not text`);
  return file.trim() ? file : null;
}

/** A skill's folder: text that names a folder below the repository root. */
function skillFolder(name: string, folder: unknown): string {
  if (typeof folder !== 'string' || !canonicalTreePath(folder)) throw new UndecidedScopeError(`\`skills.${name}\` names no repository folder`);
  return folder;
}

/** `declared`, and each Kortix skill it does not name, as the head config lists them. */
function withKortixSkills(declared: DeclaredResources): DeclaredResources {
  const skills = declared.skills ?? [];
  return { ...declared, agents: declared.agents ?? [], skills: [...skills, ...kortixSkillsBesides(skills)] };
}

/**
 * The resources the manifest at `ref` declares, with their files, and the
 * Kortix skills it does not name. A config volume version (`vc_…`) reads that
 * version. Any other ref is a git ref, resolved to its commit first: a session
 * id reads its branch, or its base when the branch is not pushed yet. `git`
 * resolves the project's git access once for every ref of one request. Throws
 * `UndecidedScopeError`, or the read error, when the version cannot decide the scope.
 */
export async function declaredResourcesAt(
  row: Parameters<typeof configSourceFor>[0],
  ref: string,
  git: () => Promise<GitBackedProject>,
): Promise<DeclaredResources> {
  if (VOLUME_VERSION_ID.test(ref)) {
    const source = configSourceFor(row);
    return withKortixSkills(
      await resourcesAt(source, ref, (at) =>
        lastVolumeVersion(row.projectId, at, async (version) => {
          const root = await source.readManifestAt(version, { ...AT_VERSION, resolveImports: false });
          return root && parsesAsYaml(root.content);
        }),
      ),
    );
  }
  const authed = await git();
  const sha = await resolveCommitSha(authed, await sessionReadRef(authed, ref));
  return withKortixSkills(await resourcesAt(configSourceFor(authed), sha, (at, path) => lastGoodManifestCommit(authed, path, at)));
}

/**
 * The resources a compiled manifest file declares, as {@link declaredResourcesAt}
 * answers a version: for a config that is no version, such as a held change's
 * files compiled over the head (held-changes.ts). A null manifest declares the
 * Kortix skills alone. Null for a root that is not YAML. Throws
 * `UndecidedScopeError` when the file cannot decide the scope.
 */
export function declaredResourcesOf(found: ConfigManifestFile | null): DeclaredResources | null {
  if (!found) return withKortixSkills({});
  const raw = wholeDocument(found);
  return raw && withKortixSkills(scopeDeclarations(raw, found.legacy?.opencodeDir));
}

/**
 * The resources the manifest at version `at` declares, read whole: a read that
 * fails throws, and imports that do not resolve throw `ManifestImportError`.
 * A root that is not YAML reads as the newest earlier version whose root is
 * (`lastParsing`). With no such version, or one that is not YAML when read
 * whole, the version cannot decide the scope. No manifest declares nothing.
 */
async function resourcesAt(
  source: ConfigSource,
  at: string,
  lastParsing: (at: string, path: string) => Promise<string | null>,
): Promise<DeclaredResources> {
  const found = await source.readManifestAt(at, AT_VERSION);
  if (!found) return {};
  const raw = wholeDocument(found);
  if (raw) return scopeDeclarations(raw, found.legacy?.opencodeDir);
  const good = await lastParsing(at, found.path);
  const goodFound = good ? await source.readManifestAt(good, AT_VERSION) : null;
  const goodRaw = goodFound ? wholeDocument(goodFound) : null;
  if (!goodRaw) throw new UndecidedScopeError(`the manifest at ${at} does not parse, and no earlier version that parses was read`);
  return scopeDeclarations(goodRaw, goodFound?.legacy?.opencodeDir);
}

/**
 * The merged document of one manifest read, as the head config reads it, or
 * null for a root that is not YAML. A legacy file reads as its conversion
 * (`content`), as the runtime runs it: `imports.raw` is the merged document
 * before the conversion. Throws `UndecidedScopeError` for a legacy file that
 * does not convert: its read is an empty manifest.
 */
function wholeDocument(found: ConfigManifestFile): Record<string, unknown> | null {
  if (found.legacy?.error) throw new UndecidedScopeError(`the legacy manifest does not convert: ${found.legacy.error}`);
  if (found.imports && !found.legacy) return found.imports.raw;
  try {
    return parseManifestText(found.content);
  } catch (err) {
    if (!isManifestSyntaxError(err)) throw err;
    return null;
  }
}

/**
 * The newest config volume version before `at` that passes `isGood`, as the
 * git walk finds a commit (`findLastGoodManifestCommit`): it stops at a
 * version with no manifest (`isGood` answers null), and reads at most
 * {@link LAST_GOOD_VOLUME_VERSIONS} versions.
 */
async function lastVolumeVersion(
  projectId: string,
  at: string,
  isGood: (version: string) => Promise<boolean | null>,
): Promise<string | null> {
  const cv = await findConfigVolume(projectId);
  if (!cv) return null;
  for (const version of await listConfigVersions(cv, { before: at, limit: LAST_GOOD_VOLUME_VERSIONS })) {
    const good = await isGood(version.id);
    if (good === null) return null;
    if (good) return version.id;
  }
  return null;
}
