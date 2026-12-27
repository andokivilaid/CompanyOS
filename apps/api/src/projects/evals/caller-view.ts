/**
 * What a caller sees of the eval jobs of a workspace: a job and its trials are
 * rows everyone who reads the workspace can list, and they hold text of config
 * files (the suite a job ran, the folders of its tasks, the instruction and the
 * test output of a trial). Every route that answers a job or a trial takes it
 * from here, so it says no more than the caller reads in Files.
 */
import { EvalJobConfigSchema, type EvalJob, type EvalTaskSource, type EvalTrial } from '@kortix/api-contract';
import { MANIFEST_FILENAME } from '@kortix/manifest-schema';
import type { ProjectRow } from '../lib/serializers';
import { mapWithConcurrency } from '../../shared/map-with-concurrency';
import { readManifestEvals, sourceLabel } from './config';
import { serializeJob, serializeTrial } from './serialize';
import { startedByOf, type EvalJobRow, type EvalTrialRow } from './store';
import { projectAt, type EvalTaskRef } from './task-source';

/** Whether a path of the config is hidden. */
export type HidesPath = (path: string) => boolean;

/** What the caller of a route may run and read. The route builds it from the request. */
export interface CallerScope {
  /** Throws the session create's 403 when the caller may not run agent `name`. */
  mayRun(name: string): Promise<void>;
  /** Whether the caller may not read a path of the config at `commit`: the read rule of the repository file routes. */
  hides(commit: string): Promise<HidesPath>;
  /**
   * Whether its name is hidden too. As {@link hides}, but in a workspace
   * switched on later a person whose role never read files keeps the trials
   * they list today, without what the files say (AD11, `ReadScope.entry`).
   */
  unlists(commit: string): Promise<HidesPath>;
  /** Both, at each of many commits, for a page of jobs. A commit that cannot be judged hides every path. */
  readAt(commits: readonly string[]): Promise<(commit: string) => ReadAt>;
}

/** {@link CallerScope.hides} and {@link CallerScope.unlists} at one commit. `whole`: no path of the config is hidden there. */
export interface ReadAt {
  hides: HidesPath;
  unlists: HidesPath;
  whole: boolean;
}

/** Whether a task's folder is one `hidden` hides: only a folder of this workspace's config can be. */
export const taskHidden = (hidden: HidesPath, ref: EvalTaskRef): boolean => ref.kind === 'repo' && hidden(ref.path);

const refOf = (trial: EvalTrialRow): EvalTaskRef => trial.taskRef as unknown as EvalTaskRef;

/** The version a job's tasks were read at. */
export const versionOf = (project: ProjectRow, job: EvalJobRow): string => job.commitSha ?? project.defaultBranch;

/** The trials of `rows`, of one job, whose task the caller may know of. */
export async function trialsSeen<T extends EvalTrialRow>(project: ProjectRow, scope: CallerScope, job: EvalJobRow, rows: T[]): Promise<T[]> {
  if (rows.length === 0) return rows;
  const unlisted = await scope.unlists(versionOf(project, job));
  return rows.filter((trial) => !taskHidden(unlisted, refOf(trial)));
}

/** Whether what trial `row` holds of its task (the instruction, the session log, the test output) is hidden from the caller. */
export const trialTextHidden = async (project: ProjectRow, scope: CallerScope, job: EvalJobRow, row: EvalTrialRow): Promise<boolean> =>
  taskHidden(await scope.hides(versionOf(project, job)), refOf(row));

/** In place of an error's message, which quotes the task: the output of its `setup.sh`, its healthcheck command. */
const ERROR_WITHHELD = 'Not shown: the folder of this task is not shared with you.';

/** Trials of one job on the wire: those {@link trialsSeen} leaves, each without the text {@link trialTextHidden} hides. */
export async function trialsAsSeen(project: ProjectRow, scope: CallerScope, job: EvalJobRow, rows: EvalTrialRow[]): Promise<EvalTrial[]> {
  if (rows.length === 0) return [];
  const [seen, hidden] = await Promise.all([trialsSeen(project, scope, job, rows), scope.hides(versionOf(project, job))]);
  return seen.map((row) => {
    const trial = serializeTrial(job, row);
    return trial.exception && taskHidden(hidden, refOf(row)) ? { ...trial, exception: { ...trial.exception, exception_message: ERROR_WITHHELD } } : trial;
  });
}

/** One trial on the wire. The caller may know of it: a service function that checks it (`jobAndTrial`) answered it. */
export async function trialAsSeen(project: ProjectRow, scope: CallerScope, job: EvalJobRow, row: EvalTrialRow): Promise<EvalTrial> {
  const [trial] = await trialsAsSeen(project, scope, job, [row]);
  if (!trial) throw new Error(`eval trial ${row.trialId} is hidden from its caller`);
  return trial;
}

/**
 * Jobs on the wire. Each is judged at the version it read ({@link versionOf}),
 * as its trials are: a skill closed there may be renamed at the head. The
 * config of a suite's job is the text of the file that declares the
 * suite, and goes with it: the root manifest, and the suite's `config:` file.
 * A job made before it kept that path has it looked up
 * ({@link suiteFiles}). A config a person sent is theirs; of it, and
 * of the scores, a task folder the caller may not know of is left out.
 */
export async function jobsSeen(project: ProjectRow, scope: CallerScope, rows: readonly EvalJobRow[]): Promise<EvalJob[]> {
  if (rows.length === 0) return [];
  const readAt = await scope.readAt(rows.map((row) => versionOf(project, row)));
  const root = project.manifestPath ?? MANIFEST_FILENAME;
  const suiteFile = await suiteFiles(project, rows, (row) => {
    const { hides, whole } = readAt(versionOf(project, row));
    return !whole && !hides(root);
  });
  return rows.map((row) => jobSeen(row, root, suiteFile(row), readAt(versionOf(project, row))));
}

/** The manifests {@link suiteFiles} reads at once. */
const MANIFEST_READS_AT_ONCE = 4;

/**
 * The file that declares the suite of a job: null for the manifest itself,
 * undefined when nobody can tell. A job made before it kept that path has it
 * read from the manifest at its commit, once per commit, where `needed`.
 */
async function suiteFiles(project: ProjectRow, rows: readonly EvalJobRow[], needed: (row: EvalJobRow) => boolean): Promise<(row: EvalJobRow) => string | null | undefined> {
  const kept = (row: EvalJobRow) => startedByOf(row)?.suite_file;
  const commits = [...new Set(rows.filter((row) => row.suite !== null && kept(row) === undefined && needed(row)).map((row) => versionOf(project, row)))];
  const declared = new Map(
    await mapWithConcurrency(commits, MANIFEST_READS_AT_ONCE, async (commit) => {
      const suites = await projectAt(project, commit).then((at) => readManifestEvals(at, commit)).then((manifest) => manifest.suites, () => []);
      return [commit, new Map(suites.map((suite) => [suite.name, suite.configPath]))] as const;
    }),
  );
  return (row) => kept(row) ?? (kept(row) === null ? null : declared.get(versionOf(project, row))?.get(row.suite ?? ''));
}

export const jobAsSeen = async (project: ProjectRow, scope: CallerScope, row: EvalJobRow): Promise<EvalJob> => (await jobsSeen(project, scope, [row]))[0]!;

function jobSeen(row: EvalJobRow, root: string, suiteFile: string | null | undefined, { hides, unlists, whole }: ReadAt): EvalJob {
  const job = serializeJob(row);
  const open = (source: EvalTaskSource) => !source.path || !!source.git_url || !unlists(source.path);
  const closedSources = new Set([...job.config.tasks, ...job.config.datasets].filter((source) => !open(source)).map(sourceLabel));
  const fileClosed = suiteFile === undefined ? !whole : suiteFile !== null && hides(suiteFile);
  const suiteClosed = row.suite !== null && (fileClosed || hides(root));
  if (!suiteClosed && closedSources.size === 0) return job;
  return {
    ...job,
    // The trials name the agents and models too.
    config: suiteClosed
      ? EvalJobConfigSchema.parse({ job_name: job.config.job_name, agents: job.config.agents.map(({ name, model_name }) => ({ name, model_name })) })
      : { ...job.config, tasks: job.config.tasks.filter(open), datasets: job.config.datasets.filter(open) },
    config_withheld: true,
    stats: { ...job.stats, agents: job.stats.agents.map((agent) => (agent.source !== null && closedSources.has(agent.source) ? { ...agent, source: null } : agent)) },
  };
}
