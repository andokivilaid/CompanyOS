/**
 * What a switch of a workspace to its config volume would do, read from git
 * and from the stores, with nothing written: no Drive row, no volume, no
 * service account. A dry run answers it; the switch (./switch.ts) makes the
 * same plan and stops at its first refusal, so what a dry run says is what
 * the switch does.
 */
import { refuseReservedDriveNames } from '../../drives/reserved-names';
import { projectFolderCopyOf } from '../../drives/project-folder';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { mapWithConcurrency } from '../../shared/map-with-concurrency';
import { templateDockerfilePaths } from '../../snapshots/templates';
import { type AgentSplitCheck, checkAgentSplit, noVolumeHead } from '../agent-split';
import { configReaderAt, gitConfigImportReader, type GitConfigImportReader, type GitConfigTip } from '../config-source';
import { lazyGitProject } from '../config-source/git';
import { memoryVersion, type MemoryFile, type MemoryVersion } from '../config-source/memory';
import { servableVolumeHead } from '../config-source/types';
import { configTreePages, findConfigVolume, readConfigFileBytes, type ConfigVolume } from '../config-volume';
import { versionReaderOf } from '../config-volume/compiled';
import { compileFromReader } from '../config-volume/record';
import { CONFIG_IMPORT_ROUTE_LIMITS, ConfigImportRefusedError, keptVolumeHead, tipRefusals } from '../config-volume/import';
import { PROJECT_FOLDER_IMPORT_ROUTE_LIMITS, PROJECT_FOLDER_IMPORT_SCRIPT_LIMITS } from '../config-volume/project-folder-import';
import { refreshMirror } from '../git/mirror';
import { withProjectGitAuth } from '../lib/git';
import { extractConnectors } from '../connectors';
import type { ProjectRow } from '../lib/serializers';
import { extractTriggers } from '../trigger-entry';
import { type ConfigConversion, planConversion, withWrites } from './convert';
import { type FolderCopyPlan, planFolderCopy } from './folder';
import { CONFIG_SWITCH_SCRIPT, ConfigSwitchRefusedError, switchRefusalOf } from './errors';
import { type OneTreeAhead, oneTreeAhead } from './one-tree-ahead';

export interface ConfigSwitchOptions {
  /** `route`: what one request may read and write. `script`: no bound but the storage's own. */
  limits: 'route' | 'script';
  /** Switch although Files cannot hold some of the repository's files: only git keeps them. */
  acceptLeftOut: boolean;
  /** Say what `config_one_tree` would answer right after, too. */
  oneTree?: boolean;
}

export interface ConfigSwitchPlan {
  /** The project as it reads now, and its metadata once the flag is written. */
  project: ProjectRow;
  after: Record<string, unknown>;
  /** Git's config; null when it is not read: the volume serves already, or the read refused. */
  tip: GitConfigTip | null;
  reader: GitConfigImportReader;
  /** The volume serves already, so Kortix is the truth: only what is missing is brought. */
  heal: boolean;
  /** The config: `import` git's tree, or keep the volume's head because it holds what git does not (`keep`), serves already (`served`), or is all there is (`no_repository`). */
  config: 'import' | 'keep' | 'served' | 'no_repository';
  /** The folder is made by this run, for a workspace the volume serves already: shares in it counted until now. */
  adopts: boolean;
  /** Null: the folder is complete already. */
  folder: FolderCopyPlan | null;
  /** Null: the manifest is in the current format, or a refusal above leaves nothing to look at. */
  conversion: ConfigConversion | null;
  /** The volume version `configFiles` come from; null for git's tree. */
  version: string | null;
  /** Null: `path_access` does not turn on with the write. */
  split: AgentSplitCheck | null;
  /** The config files the workspace has before the conversion and the split. */
  configFiles: MemoryFile[];
  /** Null: not asked for, or a refusal above leaves nothing to look at. */
  oneTree: OneTreeAhead | null;
  /** Every reason not to switch, in the order the switch meets them. */
  refusals: Error[];
}

const READ_CONCURRENCY = 8;

/** The plan for `project`, whose metadata reads `after` once the flag is written. */
export async function planConfigSwitch(project: ProjectRow, after: Record<string, unknown>, opts: ConfigSwitchOptions): Promise<ConfigSwitchPlan> {
  const on = resolveFeatureFlag(project.metadata, 'config_volume');
  const cv = await findConfigVolume(project.projectId);
  const copy = projectFolderCopyOf(project.metadata);
  // On with no version to serve (the platform default turned it on): git serves, so this is a switch.
  const heal = on && Boolean(servableVolumeHead(cv?.head));
  const repository = Boolean(project.repoUrl);
  const kept = heal || !repository ? null : await keptVolumeHead(project.projectId, !!copy?.copying.length);
  const config = heal ? 'served' : !repository ? 'no_repository' : kept ? 'keep' : 'import';
  const splits = !resolveFeatureFlag(project.metadata, 'path_access') && resolveFeatureFlag(after, 'path_access');
  const folderDone = !repository || (heal && copyIsWhole(project.metadata));
  const reader = gitConfigImportReader(project, { templateDockerfiles: await templateDockerfilePaths(project.projectId) });
  const plan: ConfigSwitchPlan = { project, after, tip: null, reader, heal, config, adopts: heal && copy === null, folder: null, conversion: null, version: kept ?? (config === 'import' ? null : (cv?.head ?? null)), split: null, configFiles: [], oneTree: null, refusals: [] };
  // On already with a manifest nobody converted: one more read, of the served version.
  const old = heal && (await inOldFormat(cv!, cv!.head!, project.manifestPath ?? null));
  if (folderDone && !splits && !old && !opts.oneTree) return plan;
  /** Runs a step; its refusal goes on the list and the plan goes on. A failure that is no refusal throws. */
  const step = async (run: () => Promise<void>): Promise<void> => {
    try {
      await run();
    } catch (err) {
      if (!switchRefusalOf(err)) throw err;
      plan.refusals.push(err as Error);
    }
  };

  const versionId = () => plan.version ?? plan.tip?.sha ?? '';
  const planSplit = async (bounded: boolean): Promise<void> => {
    if (splits) await step(() => refuseReservedDriveNames(project.projectId));
    // Past the request's bound the files are not read here either: the script answers the rest.
    if (!bounded) {
      await step(async () => {
        const { tip } = plan;
        if (config === 'no_repository' && !plan.version && splits) throw noVolumeHead();
        const files = config === 'import' ? (tip?.manifestPath ? await reader.read(tip) : null) : plan.version ? await volumeFiles(cv!, plan.version) : null;
        if (!files) return;
        plan.configFiles = files;
        const row = { ...project, metadata: after } as ProjectRow;
        // A conversion that refuses ends this step: every check after it is of the converted config.
        plan.conversion = await planConversion({ project: row, files, version: versionId(), ...(config === 'import' ? { served: await configReaderAt(project, tip!.sha) } : {}) });
        if (!splits) return;
        const version = memoryVersion(versionId(), files, project.manifestPath ?? null);
        plan.split = await checkAgentSplit(row, memoryVersion(versionId(), convertedFiles(plan), project.manifestPath ?? null));
        plan.refusals.push(...plan.split.refusals);
        if (!plan.split.refusals.length) await refuseStoppedSyncing(version, memoryVersion(versionId(), splitFiles(plan), project.manifestPath ?? null));
      });
    }
  };

  let source: { sha: string; config: Set<string> } | null = null;
  if (heal && !folderDone) {
    await step(async () => {
      source = await reader.paths();
    });
  } else if (config === 'import' || config === 'keep') {
    await step(async () => {
      const tip = await reader.tip();
      plan.tip = tip;
      source = { sha: tip.sha, config: new Set(tip.files.map((file) => file.path)) };
    });
  }
  const { tip } = plan;
  if (config === 'import' && tip) {
    // An existing volume compares trees and saves the difference: only a first import is bounded.
    plan.refusals.push(...tipRefusals(project.projectId, tip, opts.limits === 'route' && !cv ? CONFIG_IMPORT_ROUTE_LIMITS : undefined, CONFIG_SWITCH_SCRIPT));
  }
  const bounded = plan.refusals.some((err) => err instanceof ConfigImportRefusedError && err.code === 'config_import_use_script');
  const from = source as { sha: string; config: Set<string> } | null;
  if (!folderDone && from) {
    await step(async () => {
      const repoPath = await refreshMirror(await lazyGitProject(project, withProjectGitAuth)(), false, { freshRef: from.sha });
      const { plan: folder, refusals } = await planFolderCopy({
        project,
        repoPath,
        ...from,
        limits: opts.limits === 'route' ? { ...PROJECT_FOLDER_IMPORT_ROUTE_LIMITS, script: CONFIG_SWITCH_SCRIPT } : PROJECT_FOLDER_IMPORT_SCRIPT_LIMITS,
        // What Files cannot hold is missing with or without this run, and the report names it.
        acceptLeftOut: opts.acceptLeftOut || heal,
        heal,
      });
      plan.folder = folder;
      plan.refusals.push(...refusals);
    });
  }
  if (splits || old || config === 'import' || config === 'keep' || opts.oneTree) await planSplit(bounded);
  // The files of both stores after the switch: known once git answered for each.
  if (opts.oneTree && plan.configFiles.length && (folderDone || plan.folder)) {
    plan.oneTree = await oneTreeAhead({ project, after, version: versionId(), config: splitFiles(plan), folder: plan.folder, acceptLeftOut: opts.acceptLeftOut });
  }
  return plan;
}

/** The config files in the current format. */
const convertedFiles = ({ configFiles, conversion }: ConfigSwitchPlan): MemoryFile[] => (conversion ? withWrites(configFiles, conversion) : configFiles);

/** {@link convertedFiles} once the agents are in their own files. */
const splitFiles = (plan: ConfigSwitchPlan): MemoryFile[] => (plan.split ? withWrites(convertedFiles(plan), plan.split) : convertedFiles(plan));

/** Whether the manifest of version `at` is in an old format; one that does not read is not (what reads it next says so). Reads only: the readers of a served version move its last-valid pointer. */
async function inOldFormat(cv: ConfigVolume, at: string, manifestPath: string | null): Promise<boolean> {
  const { reader } = await versionReaderOf(cv, at);
  return Boolean((await compileFromReader(reader, at, manifestPath)).manifest?.legacy);
}

/** Throws when a connector or a trigger that git's config defines would not be read from the split one: it would stop syncing. */
async function refuseStoppedSyncing(before: MemoryVersion, after: MemoryVersion): Promise<void> {
  const [was, is] = await Promise.all([syncedEntries(before), syncedEntries(after)]);
  const stopped = [...was].filter((entry) => !is.has(entry)).sort();
  if (!stopped.length) return;
  throw new ConfigSwitchRefusedError('config_switch_stops_syncing', `${stopped.length} connector(s) or trigger(s) would stop syncing once each has a file of its own: ${stopped.slice(0, 5).join(', ')}. Nothing was changed.`, { paths: stopped });
}

async function syncedEntries({ reader }: MemoryVersion): Promise<Set<string>> {
  const manifest = await reader.readServedManifest();
  if (!manifest) return new Set();
  return new Set([...extractConnectors(manifest).specs.map(({ slug }) => `connectors/${slug}`), ...extractTriggers(manifest).specs.map(({ slug }) => `triggers/${slug}`)]);
}

const copyIsWhole = (metadata: unknown): boolean => {
  if (resolveFeatureFlag(metadata, 'config_one_tree')) return true;
  const copy = projectFolderCopyOf(metadata);
  return copy !== null && copy.copying.length === 0;
};

async function volumeFiles(cv: ConfigVolume, at: string): Promise<MemoryFile[]> {
  const listed = [];
  for await (const page of configTreePages(cv, at)) listed.push(...page);
  return mapWithConcurrency(listed, READ_CONCURRENCY, async (entry) => ({
    path: entry.path,
    bytes: await readConfigFileBytes(cv, entry.path, { at }),
    mode: ((entry.mode ?? 0) & 0o111 ? 0o755 : 0o644) as MemoryFile['mode'],
  }));
}
