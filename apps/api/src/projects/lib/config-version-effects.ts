/**
 * What a new config volume version runs besides `notifyConfigVersionSaved`
 * (Config Volume Plan P4.5): the steps of a moved base branch
 * (`afterBaseBranchMoved`, change-request-merge.ts) that read the config.
 * Each reads the served config (`configReaderAt`), so on a workspace served
 * from its volume each reads the head the version made:
 * - the sandbox templates whose identity drifted are pre-built;
 * - each distinct pi package list of the manifest's agents is bundled, at
 *   most {@link MAX_PI_BUNDLES_PER_VERSION} lists;
 * - the connectors are reconciled from the manifest (the periodic sweep
 *   stays the backstop).
 * The project snapshot archive is git's only: a version is no commit.
 *
 * A save is a request anyone with the write right can repeat, so the two
 * builds are bounded: at most {@link VERSION_BUILDS_PER_PROJECT} versions of
 * one project start them per window, in each API process. A version past
 * that starts no build; the next session that needs an image or a bundle
 * builds it, as it does today for a version no step built. The connector
 * reconcile is never skipped: it writes rows only, under its own fence.
 *
 * A change whose every path is a prompt file (a folder of
 * {@link PROMPT_FOLDERS}, or a root file of {@link PROMPT_FILES}) runs none
 * of the steps: no step reads those files, and each step reads the volume.
 * One exception (Drive-style Access Plan A1.6): an agent file
 * (`agents/<name>.yaml`, any YAML under `agents/`) is part of the manifest,
 * and the connector reconcile reads its {@link AGENT_FILE_STEP_KEYS}. A
 * change that edits those keys runs the steps; a prompt-only edit still does
 * not ({@link agentFileFeedsSteps}).
 */
import { isTable, parseYamlText } from '@kortix/manifest-schema';
import { logger } from '../../lib/logger';
import { TokenBucketRateLimiter } from '../../shared/rate-limit';
import { loadProjectRow } from './project-access';

/** Config folders whose files no step reads: agent prompts, skills, workflows, tools, evals, commands, OpenCode files. */
export const PROMPT_FOLDERS = ['agents/', 'skills/', 'workflows/', 'tools/', 'evals/', 'prompts/', 'commands/', 'harnesses/opencode/', '.kortix/opencode/'] as const;
/** Root files no step reads. */
export const PROMPT_FILES: ReadonlySet<string> = new Set(['AGENTS.md', 'CLAUDE.md']);
/** The most pi package lists one version bundles: a session builds any other list it needs. */
export const MAX_PI_BUNDLES_PER_VERSION = 4;
/** The versions of one project that start builds, per window and API process. */
export const VERSION_BUILDS_PER_PROJECT = { limit: 6, windowMs: 60 * 60_000 } as const;

// replica-local: each API process bounds the builds it starts itself.
const buildStarts = new TokenBucketRateLimiter('config_version_builds');

/**
 * The keys of an agent block that a step reads: the connector reconcile
 * stores the agent's inline set (`policy_sets.<slug>: { policies }`) as the
 * set `@<agent>` (AD41), and `connectors` and `accounts` decide what the
 * access sync derives (A1.5, A7.4). An edit of any other key of an agent
 * file (the prompt, the model, the skills list) changes nothing a step reads.
 */
export const AGENT_FILE_STEP_KEYS = ['connectors', 'policy_sets', 'accounts'] as const;

/** A YAML file in the agent folder: every one may be imported into the manifest. */
const AGENT_FOLDER_YAML = /^agents\/.+\.ya?ml$/i;

/**
 * One changed file's text before and after the change: null for absent,
 * undefined for a text never read (over the read bound). Undefined for the
 * whole entry when the caller does not know it.
 */
export type ChangedFileText = (path: string) => { before: string | null | undefined; after: string | null } | undefined;

/**
 * Whether a change of `paths` can change what a step reads: a path that is
 * no prompt file, or an agent file whose {@link AGENT_FILE_STEP_KEYS} it
 * changes (`texts`). Without a text the agent file counts (fail toward the
 * steps: each one is idempotent).
 */
export function changeFeedsVersionSteps(paths: readonly string[], texts?: ChangedFileText): boolean {
  return paths.some((path) => {
    if (PROMPT_FILES.has(path)) return false;
    if (!PROMPT_FOLDERS.some((folder) => path.startsWith(folder))) return true;
    return AGENT_FOLDER_YAML.test(path) && agentFileFeedsSteps(texts?.(path));
  });
}

/**
 * Whether one agent-folder YAML file's change reaches a step: the part of
 * each side a step reads ({@link stepView}) differs. A side never read or
 * that does not parse counts as a change.
 */
function agentFileFeedsSteps(text: ReturnType<ChangedFileText>): boolean {
  if (!text || text.before === undefined) return true;
  const before = stepView(text.before);
  const after = stepView(text.after);
  return before === null || after === null || before !== after;
}

/**
 * What a step reads of one agent-folder file, as canonical JSON: every key
 * but `agents` whole (a collection in it is part of the manifest), and of
 * each agent only its {@link AGENT_FILE_STEP_KEYS} (an agent with none is
 * left out, and so is an `agents` map left empty). Null when the text does
 * not parse to a map.
 */
function stepView(text: string | null): string | null {
  if (text === null || !text.trim()) return '{}';
  let doc: unknown;
  try {
    doc = parseYamlText(text);
  } catch {
    return null;
  }
  if (doc === null || doc === undefined) return '{}';
  if (!isTable(doc)) return null;
  const { agents, ...rest } = doc;
  const view: Record<string, unknown> = { ...rest };
  if (agents !== undefined) {
    if (!isTable(agents)) return null;
    const read: Record<string, unknown> = {};
    for (const [name, block] of Object.entries(agents)) {
      if (!isTable(block)) {
        read[name] = block;
        continue;
      }
      const keys = AGENT_FILE_STEP_KEYS.filter((key) => block[key] !== undefined);
      if (keys.length) read[name] = Object.fromEntries(keys.map((key) => [key, block[key]]));
    }
    if (Object.keys(read).length) view.agents = read;
  }
  return canonicalJson(view);
}

/** JSON with every object's keys sorted: equal for equal YAML data. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => (isTable(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v));
}

/**
 * Run the steps for version `versionId` of project `projectId`, whose change
 * wrote and removed `paths` (`texts`: each one's text before and after, read
 * for agent files). Never throws, never waits: each failure is a log line
 * that names the step, never a path or a value.
 */
export function afterConfigVersionSaved(projectId: string, versionId: string, paths: readonly string[], texts?: ChangedFileText): void {
  if (!changeFeedsVersionSteps(paths, texts)) return;
  const warn = (step: string) => (error: unknown) =>
    logger.warn(`[config-change] ${step} after config version ${versionId} failed`, {
      projectId,
      error: error instanceof Error ? error.name : typeof error,
    });
  void (async () => {
    const project = await loadProjectRow(projectId);
    if (!project) return;
    // Loaded here, not at module load: the write path imports this module, and none of these is on its import graph.
    const [{ kickProjectTemplatePrebuilds }, { kickPiPackageBundle }, { resolveManifestPiPackageLists }, { syncProjectConnectors }] = await Promise.all([
      import('../../snapshots/builder'),
      import('../../pi-packages/bundle'),
      import('./compile-agent-config'),
      import('../../connectors/sync'),
    ]);
    if (buildStarts.check(projectId, VERSION_BUILDS_PER_PROJECT).allowed) {
      // A version lands as a merge does: `source` is a value of the public
      // `ProjectSnapshotBuild.source` union (@kortix/sdk), which has no config member.
      kickProjectTemplatePrebuilds(project, { accountId: project.accountId, source: 'cr-merge' });
      void resolveManifestPiPackageLists(project, project.defaultBranch)
        .then((lists) => {
          for (const packages of lists.slice(0, MAX_PI_BUNDLES_PER_VERSION)) kickPiPackageBundle(packages, { projectId, source: 'cr-merge' });
        })
        .catch(warn('pi package bundle'));
    } else {
      logger.info('[config-change] a config version starts no build: the project started builds for its limit of versions this hour', { projectId, versionId });
    }
    const synced = await syncProjectConnectors(projectId, project.accountId);
    if (synced.errors.length) logger.warn('[config-change] connector reconcile had errors', { projectId, versionId, count: synced.errors.length });
  })().catch(warn('a step'));
}
