/**
 * Evals: what a person asks for. List the suites of kortix.yaml and their
 * tasks, start a job, cancel it, run trials again, delete it. The runner
 * (`runner.ts`) does the work of a job once it exists.
 */
import { createHash } from 'node:crypto';
import type {
  CreateEvalJobRequest,
  EvalCompareResponse,
  EvalJob,
  EvalJobConfig,
  EvalJobPlanResponse,
  EvalSuite,
  EvalTask,
  EvalTaskDetailResponse,
  EvalTaskResult,
  EvalTaskResultsResponse,
  EvalTrialDetailResponse,
  RerunEvalJobRequest,
} from '@kortix/api-contract';
import { isEvalBuiltinAgent } from '@kortix/api-contract';
import { HTTPException } from 'hono/http-exception';
import { isUuid } from '../../shared/validate';
import { resolveCommitSha, type GitBackedProject } from '../git';
import { MANIFEST_FILENAME } from '@kortix/manifest-schema';
import { ConfigVersionInvalidError, configReaderAt } from '../config-source';
import { withProjectGitAuth } from '../lib/git';
import { resolveHandlerAgent } from '../lib/handler-agent';
import type { ProjectRow } from '../lib/serializers';
import { EvalConfigError, bootedAgent, planTasks, planTrials, readManifestEvals, resolveSuite, sandboxAgents, unknownAgents, type PlannedTrial, type ResolvedSuite } from './config';
import { jobAsSeen, jobsSeen, taskHidden, trialAsSeen, trialsSeen, trialTextHidden, versionOf, type CallerScope } from './caller-view';
import { stopTrialSandbox } from './runner';
import { templateNeedsFor } from './template-plan';
import { listTemplatesForProject } from '../../snapshots/templates';
import { redactedConfig } from './serialize';
import { evalsDrive, jobFolder, json, listEvalFiles, removeEvalFolder, trialFolder, writeEvalFiles } from './storage';
import {
  cancelOpenTrials,
  cancelTrial,
  deleteJob,
  getJob,
  getTrial,
  insertJob,
  insertRetry,
  jobByIdempotencyKey,
  jobConfig,
  lastRunsOfTask,
  latestJobBySuite,
  listTrials,
  refreshJobStats,
  retryByIdempotencyKey,
  setJobStatus,
  keptAgentsOf,
  startedByOf,
  type JobAgents,
  type EvalJobRow,
  type EvalTrialRow,
  type StartedBy,
} from './store';
import { decodeTaskId, encodeTaskId } from './task-id';
import { isHubName, parseHubPackage, resolveHubDataset } from './hub';
import { builtinDatasetSource, gitTree, isBuiltinDataset, loadTask, projectAt, projectTree, rememberBuiltinTaskCount, resolveGitRef, treeFor, type EvalTaskRef, type TaskTree } from './task-source';
import type { HarborTask } from './harbor-task';
import type { PlannedTask } from './config';

export class EvalNotFoundError extends Error {}
/** The caller lacks a capability the job needs beyond starting sessions. */
export class EvalForbiddenError extends Error {}
export class EvalConflictError extends Error {
  constructor(
    message: string,
    /** The job the conflict is about, when there is one (an idempotency key reused with another body). */
    readonly jobId: string | null = null,
  ) {
    super(message);
  }
}

/**
 * The caller may run every agent of `names`: a trial starts a session with
 * that agent's connectors and secrets. `default` is the workspace's default
 * agent now, as a session resolves it, whatever the version of the job names.
 * Answers it, and the agent whose sandbox runs the scripts of `oracle`, `nop`
 * and a separate verifier, as its session holds an agent's secrets too: the
 * first one the caller may run, of the agents `declared` by the manifest, then
 * of `names`. The job keeps both, so the agent asked about is the agent that
 * runs. Throws the 403 otherwise.
 */
async function authorizeAgents(project: ProjectRow, scope: CallerScope, names: readonly string[], declared: readonly string[]): Promise<JobAgents> {
  let byDefault: Promise<string> | undefined;
  const mayRun = async (name: string): Promise<string> => {
    const agent = name === 'default' ? await (byDefault ??= resolveHandlerAgent(project, name, { fresh: true })) : name;
    await scope.mayRun(agent);
    return agent;
  };
  const named = [...new Set(names)].filter((name) => !isEvalBuiltinAgent(name));
  for (const name of named) await mayRun(name);
  const kept = named.includes('default') ? { default_agent: await byDefault! } : {};
  let refusal: unknown;
  for (const name of [...sandboxAgents(declared), ...named]) {
    try {
      return { ...kept, sandbox_agent: await mayRun(name) };
    } catch (error) {
      if (!(error instanceof HTTPException)) throw error;
      refusal ??= error;
    }
  }
  throw refusal;
}


/** A job or trial id that is no UUID names nothing: 404, never a database error. */
const checkedId = (id: string): string => {
  if (!isUuid(id)) throw new EvalNotFoundError();
  return id;
};

/** `commitOf`'s refusal of a ref that does not resolve: 422 `eval_invalid`. */
const refDoesNotResolve = (ref: string) => new EvalConfigError([`The ref ${ref} does not resolve to a commit of this project's repository.`]);

/**
 * A ref the caller may not open (a branch of a session they may not open,
 * `refsVisible`) gets the answer of a ref that does not resolve, where git
 * serves it. A workspace its config volume serves pins the volume head for
 * any branch, a missing one too, so there it changes nothing.
 */
export async function refuseHiddenRef(project: ProjectRow, ref: string | null | undefined, visible: (ref: string) => Promise<boolean>): Promise<void> {
  if (!ref || (await visible(ref))) return;
  const served = await configReaderAt(project, ref, { gitAuth: 'none' });
  if (served.store !== 'volume') throw refDoesNotResolve(ref);
}

/**
 * The version `ref` (default: the default branch) pins, and the project its
 * readers take. The store is `configReaderAt`'s: a config volume version id
 * (`vc_…`) reads that version, and the default branch or a branch of a
 * workspace served from its config volume pins the volume head. Those read no
 * git, so no git credential is resolved. A commit sha, or a branch git serves,
 * resolves the credential and the commit.
 */
const commitOf = async (project: ProjectRow, ref?: string | null): Promise<{ gitProject: GitBackedProject; commit: string }> => {
  const served = await configReaderAt(project, ref ?? project.defaultBranch, { gitAuth: 'none' });
  if (served.store === 'volume') return { gitProject: project, commit: served.version! };
  const gitProject = await withProjectGitAuth(project);
  // A branch the person (or their session) just pushed is not in the mirror until its next refresh:
  // `kortix evals run --ref <branch>` right after `git push` answered 422. Ask the remote once before refusing.
  for (const freshness of [false, true] as const) {
    try {
      return { gitProject, commit: await resolveCommitSha(gitProject, ref ?? undefined, freshness) };
    } catch {
      /* try the remote, then refuse */
    }
  }
  throw refDoesNotResolve(ref ?? gitProject.defaultBranch);
};

/**
 * The `evals` section at `commit`. A config volume version that the volume does
 * not hold (or a volume version id on a workspace with no config volume) is a
 * ref that does not resolve, as an unknown git ref is (`commitOf`): 422.
 */
async function manifestEvalsAt(project: GitBackedProject, commit: string, ref: string | null | undefined) {
  try {
    return await readManifestEvals(project, commit);
  } catch (err) {
    if (err instanceof ConfigVersionInvalidError) throw new EvalConfigError([`The ref ${ref ?? commit} does not resolve to a version of this project's config.`]);
    throw err;
  }
}

const metaString = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);
const metaTags = (metadata: Record<string, unknown>): string[] => {
  const raw = metadata.tags ?? metadata.keywords;
  return Array.isArray(raw) ? raw.filter((tag): tag is string => typeof tag === 'string' && tag.trim().length > 0).slice(0, 20) : [];
};

export const toWireTask = (projectId: string, planned: { name: string; ref: EvalTaskRef; task: HarborTask }, projectCommit: string): EvalTask => ({
  task_id: encodeTaskId(projectId, planned.ref, projectCommit),
  name: planned.name,
  path:
    planned.ref.kind === 'repo'
      ? planned.ref.path
      : planned.ref.kind === 'package'
        ? `${planned.ref.org}/${planned.ref.name}@sha256:${planned.ref.content_hash}`
        : `${planned.ref.git_url}@${planned.ref.commit.slice(0, 7)}:${planned.ref.path}`,
  instruction: planned.task.instruction,
  agent_timeout_sec: planned.task.agentTimeoutSec,
  verifier_timeout_sec: planned.task.verifierTimeoutSec,
  has_solution: planned.task.hasSolution,
  environment: planned.task.dockerImage ?? (planned.task.hasDockerfile ? 'environment/Dockerfile' : null),
  metadata: planned.task.metadata,
  unsupported: planned.task.unsupported,
  category: metaString(planned.task.metadata.category),
  difficulty: metaString(planned.task.metadata.difficulty),
  tags: metaTags(planned.task.metadata),
});

const README_BYTES = 200_000;

async function readText(tree: TaskTree, path: string, maxBytes = README_BYTES): Promise<string | null> {
  try {
    const bytes = await tree.read(path);
    return new TextDecoder().decode(bytes.subarray(0, maxBytes));
  } catch {
    return null;
  }
}

/** README.md at the root of a config's single task source: a repo folder (null when `hidden` hides it), a git folder or a built-in dataset. */
async function sourceReadme(gitProject: GitBackedProject, commit: string, config: EvalJobConfig, hidden: (path: string) => boolean): Promise<string | null> {
  const sources = [...config.tasks, ...config.datasets];
  if (sources.length !== 1) return null;
  const source = sources[0]!;
  if (!source.git_url && !source.path && source.name && !isBuiltinDataset(source.name) && isHubName(source.name)) {
    if (config.tasks.length) return null;
    return (await resolveHubDataset(parseHubPackage(source.name, source.version))).readme;
  }
  const resolved = !source.git_url && source.name && isBuiltinDataset(source.name) ? { ...source, ...builtinDatasetSource(source.name, source.version) } : source;
  if (resolved.git_url) {
    const sha = await resolveGitRef(resolved.git_url, resolved.git_commit_id).catch(() => null);
    return sha ? readText(gitTree(resolved.git_url, sha), `${resolved.path ? `${resolved.path}/` : ''}README.md`) : null;
  }
  if (!resolved.path || hidden(`${resolved.path}/README.md`)) return null;
  return readText(projectTree(gitProject, commit), `${resolved.path}/README.md`);
}

const toWireSuite = (suite: ResolvedSuite, lastJob: EvalJob | null): EvalSuite => ({
  name: suite.name,
  source: suite.source,
  config_path: suite.configPath,
  config: suite.config,
  error: suite.error,
  warnings: suite.warnings,
  last_job: lastJob,
});

/** The suites of `evals:` at the tip of the default branch (or `ref`), each resolved: none whose file the caller may not read. */
export async function listSuites(project: ProjectRow, scope: CallerScope, ref?: string | null): Promise<EvalSuite[]> {
  const { gitProject, commit } = await commitOf(project, ref);
  const hidden = await scope.hides(commit);
  if (hidden(project.manifestPath ?? MANIFEST_FILENAME)) return [];
  const manifest = await manifestEvalsAt(gitProject, commit, ref);
  const latest = await latestJobBySuite(project.projectId);
  const suites: EvalSuite[] = [];
  for (const declared of manifest.suites) {
    if (declared.configPath && hidden(declared.configPath)) continue;
    const resolved = await resolveSuite(gitProject, commit, declared);
    const unknown = resolved.config ? unknownAgents(resolved.config, manifest.agents) : [];
    if (unknown.length) resolved.warnings.push(`Not an agent of this project: ${unknown.join(', ')}.`);
    const lastJob = latest.get(declared.name);
    suites.push(toWireSuite(resolved, lastJob ? await jobAsSeen(project, scope, lastJob) : null));
  }
  return suites;
}

/** The config a request names: a suite of `evals:` (not found when {@link listSuites} leaves it out for the caller), an ad-hoc config, or both merged. */
async function resolveConfig(project: ProjectRow, scope: CallerScope, input: { suite?: string; config?: Record<string, unknown>; ref?: string | null }) {
  const { gitProject, commit } = await commitOf(project, input.ref);
  const hidden = await scope.hides(commit);
  if (input.suite && hidden(project.manifestPath ?? MANIFEST_FILENAME)) throw new EvalNotFoundError();
  const manifest = await manifestEvalsAt(gitProject, commit, input.ref);
  let declared = input.suite ? manifest.suites.find((suite) => suite.name === input.suite) : undefined;
  if (declared?.configPath && hidden(declared.configPath)) throw new EvalNotFoundError();
  if (input.suite && !declared) {
    const names = manifest.suites.map((suite) => suite.name);
    throw new EvalConfigError([`kortix.yaml has no eval suite named "${input.suite}" at ${commit.slice(0, 7)}.${names.length ? ` Suites: ${names.join(', ')}.` : ' It declares no `evals:` section.'}`]);
  }
  declared ??= { name: '', configPath: null, config: {}, issues: [] };
  const resolved = await resolveSuite(gitProject, commit, declared, input.config);
  if (!resolved.config) throw new EvalConfigError([resolved.error ?? 'The eval config is not valid.']);
  const unknown = unknownAgents(resolved.config, manifest.agents);
  if (unknown.length) throw new EvalConfigError([`Not an agent of this project: ${unknown.join(', ')}. Name an agent of kortix.yaml, \`oracle\` or \`nop\`.`]);
  return { gitProject, commit, hidden, config: resolved.config, manifest, warnings: resolved.warnings, suiteFile: input.suite ? declared.configPath : undefined };
}

/**
 * The tasks a suite selects, the tasks under a repository path, or the tasks
 * of a dataset by name (built-in `kortix/…` or Harbor registry), with the
 * dataset's README. A task whose folder the caller may not read is left out,
 * and a path that holds only such tasks answers as one that holds none.
 */
export async function listTasks(
  project: ProjectRow,
  scope: CallerScope,
  input: { suite?: string; path?: string; dataset?: string; version?: string | null; ref?: string | null },
): Promise<{ commit: string; tasks: EvalTask[]; readme: string | null }> {
  const override = input.path
    ? { tasks: [{ path: input.path }], datasets: [] }
    : input.dataset
      ? { tasks: [], datasets: [{ name: input.dataset, ...(input.version ? { version: input.version } : {}) }] }
      : null;
  const { gitProject, commit, hidden, config } = await resolveConfig(project, scope, { suite: input.suite, ...(override ? { config: override } : {}), ref: input.ref });
  const [{ tasks, partial }, readme] = await Promise.all([
    planTasks(gitProject, commit, config, (ref) => taskHidden(hidden, ref)),
    sourceReadme(gitProject, commit, config, hidden).catch(() => null),
  ]);
  if (input.dataset && isBuiltinDataset(input.dataset)) rememberBuiltinTaskCount(input.dataset, input.version, tasks.length);
  return { commit, tasks: tasks.map((task) => toWireTask(project.projectId, task, commit)), readme: partial.length ? null : readme };
}

/** The task an id names; one in a folder the caller may not read is not found. */
const taskOf = async (project: ProjectRow, scope: CallerScope, taskId: string) => {
  const decoded = decodeTaskId(project.projectId, taskId);
  if (!decoded) throw new EvalNotFoundError();
  if (decoded.ref.kind === 'repo' && taskHidden(await scope.hides(decoded.commit), decoded.ref)) throw new EvalNotFoundError();
  return decoded;
};

/** One task by its id: the parsed task, its README, task.toml and every file of its folder. */
export async function taskDetail(project: ProjectRow, scope: CallerScope, taskId: string): Promise<EvalTaskDetailResponse> {
  const decoded = await taskOf(project, scope, taskId);
  const gitProject = await projectAt(project, decoded.commit);
  const tree = treeFor(gitProject, decoded.commit, decoded.ref);
  const prefix = decoded.ref.path ? `${decoded.ref.path}/` : '';
  const [task, listed] = await Promise.all([
    loadTask(tree, decoded.ref).catch((err) => {
      throw err instanceof Error && err.name === 'TaskLoadError' ? new EvalNotFoundError() : err;
    }),
    tree.listSized(decoded.ref.path),
  ]);
  const files = listed
    .filter((entry) => entry.path.startsWith(prefix))
    .map((entry) => ({ path: entry.path.slice(prefix.length), size: entry.size }))
    .sort((a, b) => a.path.localeCompare(b.path));
  const [readme, taskToml] = await Promise.all([readText(tree, `${prefix}README.md`), readText(tree, `${prefix}task.toml`)]);
  return {
    task: toWireTask(project.projectId, { name: task.name, ref: decoded.ref, task }, decoded.commit),
    readme: files.some((f) => f.path === 'README.md') ? readme : null,
    task_toml: taskToml,
    files,
  };
}

const TASK_FILE_BYTES = 1_000_000;

/** One file of a task folder, as text (the first 1 MB). */
export async function taskFile(project: ProjectRow, scope: CallerScope, taskId: string, path: string): Promise<string> {
  const decoded = await taskOf(project, scope, taskId);
  if (!path || path.startsWith('/') || path.split('/').includes('..')) throw new EvalNotFoundError();
  const gitProject = await projectAt(project, decoded.commit);
  const text = await readText(treeFor(gitProject, decoded.commit, decoded.ref), `${decoded.ref.path ? `${decoded.ref.path}/` : ''}${path}`, TASK_FILE_BYTES);
  if (text === null) throw new EvalNotFoundError();
  return text;
}

const exceptionTypeOf = (trial: Pick<EvalTrialRow, 'exception'>): string | null => {
  const type = (trial.exception as { exception_type?: unknown } | null)?.exception_type;
  return typeof type === 'string' ? type : null;
};

const ENDED: ReadonlySet<string> = new Set(['completed', 'errored', 'cancelled']);

/** Every reward at 1 or above. */
const passes = (rewards: Record<string, number> | null): boolean => {
  const values = Object.values(rewards ?? {});
  return values.length > 0 && values.every((value) => value >= 1);
};

/** The first reward key (Harbor's single reward), 0 for a counted trial with none. */
/** One attempt's score: the mean of its reward keys (`evalTrialScore` in the SDK reads it the same way). A trial without a key scores 0. */
const meanReward = (rewards: Record<string, number> | null): number => {
  const values = Object.values(rewards ?? {});
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
};

/**
 * One task across the project's jobs: the last run of each attempt, newest
 * first (up to 200), and per agent × model the ended attempts whose reward
 * counts, how many passed and their mean reward. A task is its location, so
 * runs at other commits of the same folder count.
 */
export async function taskResults(project: ProjectRow, scope: CallerScope, taskId: string, limit = 200): Promise<EvalTaskResultsResponse> {
  const { ref } = await taskOf(project, scope, taskId);
  // A Hub task counts across its versions, as a repository task across commits.
  const where =
    ref.kind === 'repo'
      ? { kind: 'repo', path: ref.path }
      : ref.kind === 'package'
        ? { kind: 'package', org: ref.org, name: ref.name }
        : { kind: 'git', path: ref.path, git_url: ref.git_url };
  const rows = await lastRunsOfTask(project.projectId, where, limit);
  const results: EvalTaskResult[] = rows.map(({ trial, jobName }) => ({
    job_id: trial.jobId,
    job_name: jobName,
    trial_id: trial.trialId,
    agent: trial.agent,
    model: trial.model,
    attempt: trial.attempt,
    status: trial.status,
    rewards: trial.rewards ?? null,
    reward_valid: trial.rewardValid,
    exception_type: exceptionTypeOf(trial),
    finished_at: trial.finishedAt ? trial.finishedAt.toISOString() : null,
  }));
  const groups = new Map<string, EvalTaskResult[]>();
  for (const result of results) {
    if (!ENDED.has(result.status) || !result.reward_valid) continue;
    const key = `${result.agent}\u0000${result.model ?? ''}`;
    groups.set(key, [...(groups.get(key) ?? []), result]);
  }
  const summary = [...groups.values()].map((group) => ({
    agent: group[0]!.agent,
    model: group[0]!.model,
    n: group.length,
    n_passed: group.filter((result) => passes(result.rewards)).length,
    mean_reward: group.reduce((sum, result) => sum + meanReward(result.rewards), 0) / group.length,
  }));
  return { results, summary: summary.sort((a, b) => b.n_passed / b.n - a.n_passed / a.n || a.agent.localeCompare(b.agent)) };
}

const stamp = (now: Date): string => now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const safeName = (value: string): string => value.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|-+$/g, '').slice(0, 100) || 'job';

/** Who sends a request and how, for the job row: the session create reads it back for every trial. */
export interface JobRequester {
  userId: string;
  startedBy: StartedBy;
  /** `Idempotency-Key` of the request, or null. */
  idempotencyKey: string | null;
}

/** `requester` with what the job row keeps for its later readers: the agents {@link authorizeAgents} answered, and the suite's file. */
const keeping = (requester: JobRequester, kept: JobAgents & Pick<StartedBy, 'suite_file'>): JobRequester => ({ ...requester, startedBy: { ...requester.startedBy, ...kept } });

/** A key replayed with another body is a conflict; with the same body it returns the first job. */
async function replayOf(project: ProjectRow, requester: JobRequester, requestHash: string): Promise<EvalJobRow | null> {
  if (!requester.idempotencyKey) return null;
  const existing = await jobByIdempotencyKey(project.projectId, requester.idempotencyKey);
  if (!existing) return null;
  if (existing.requestHash !== requestHash) throw new EvalConflictError('This Idempotency-Key was used for another request.', existing.jobId);
  return existing;
}

/** A stable hash of a request body: the same fields in any order hash the same. */
export function requestHash(scope: string, body: unknown): string {
  const stable = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(stable)
      : value && typeof value === 'object'
        ? Object.fromEntries(Object.keys(value as Record<string, unknown>).sort().filter((key) => (value as Record<string, unknown>)[key] !== undefined).map((key) => [key, stable((value as Record<string, unknown>)[key])]))
        : value;
  return createHash('sha256').update(`${scope}\n${JSON.stringify(stable(body))}`).digest('hex');
}

async function insertNamedJob(
  project: ProjectRow,
  requester: JobRequester,
  input: { suite: string | null; baseName: string; commit: string; ref: string | null; config: EvalJobConfig; trials: PlannedTrial[]; rerunOf: string | null; requestHash: string },
): Promise<{ job: EvalJobRow; replayed: boolean }> {
  const drive = await evalsDrive(project.accountId, project.projectId);
  for (let n = 1; n <= 20; n += 1) {
    const jobName = n === 1 ? input.baseName : `${input.baseName}-${n}`;
    const inserted = await insertJob({
      projectId: project.projectId,
      accountId: project.accountId,
      suite: input.suite,
      jobName,
      commitSha: input.commit,
      ref: input.ref,
      config: { ...input.config, job_name: jobName },
      rerunOf: input.rerunOf,
      driveId: drive.driveId,
      folder: jobFolder(jobName),
      createdBy: requester.userId,
      startedBy: requester.startedBy,
      idempotencyKey: requester.idempotencyKey,
      requestHash: requester.idempotencyKey ? input.requestHash : null,
      trials: input.trials,
    });
    if (inserted.existing) {
      if (inserted.existing.requestHash !== input.requestHash) throw new EvalConflictError('This Idempotency-Key was used for another request.', inserted.existing.jobId);
      return { job: inserted.existing, replayed: true };
    }
    const job = inserted.job;
    if (!job) continue;
    await refreshJobStats(job);
    // The folder starts with the config, as a Harbor job directory does. A storage failure does not stop the job.
    await writeEvalFiles(drive, job.folder, [{ path: 'config.json', content: json({ ...redactedConfig(jobConfig(job)), commit: input.commit, suite: input.suite }) }]).catch(() => undefined);
    return { job: (await getJob(project.projectId, job.jobId)) ?? job, replayed: false };
  }
  throw new EvalConflictError('A job of this name exists. Set another `job_name`.');
}

/** What a request would run: the config at its commit, the tasks and the trials, all open to the caller. Creates nothing. */
async function planRequest(project: ProjectRow, scope: CallerScope, request: CreateEvalJobRequest) {
  const { gitProject, commit, hidden, config, manifest, warnings, suiteFile } = await resolveConfig(project, scope, { suite: request.suite, config: request.config as Record<string, unknown> | undefined, ref: request.ref });
  const { tasks, partial } = await planTasks(gitProject, commit, config, (ref) => taskHidden(hidden, ref));
  // A job never leaves a task out without a word. The answer does not depend on the names the request asks for.
  if (partial.length > 0) {
    throw new EvalForbiddenError(`${partial.join(', ')} also holds tasks in folders nobody shared with you. Name each task to run in full in \`task_names\`, or ask an admin to share the folders.`);
  }
  const agents = await authorizeAgents(project, scope, config.agents.map((agent) => agent.name), manifest.declared);
  return { commit, config, tasks, trials: planTrials(config, tasks), agents, warnings, kept: { ...agents, ...(suiteFile !== undefined ? { suite_file: suiteFile } : {}) } };
}

/** `dry_run`: the plan of a job, as the API answers it. */
export async function planJob(project: ProjectRow, scope: CallerScope, request: CreateEvalJobRequest): Promise<EvalJobPlanResponse> {
  const plan = await planRequest(project, scope, request);
  const agents = [...new Map(plan.trials.map((trial) => [`${trial.agent}\u0000${trial.model ?? ''}`, { name: trial.agent, model: trial.model }])).values()];
  return { commit: plan.commit, n_tasks: plan.tasks.length, n_trials: plan.trials.length, agents, tasks: plan.tasks.slice(0, 200).map((task) => task.name), warnings: plan.warnings };
}

/**
 * Plan and queue a job. The runner starts its trials on its next tick. A
 * replayed `Idempotency-Key` returns the job the first request created.
 */
export async function createJob(project: ProjectRow, scope: CallerScope, requester: JobRequester, request: CreateEvalJobRequest, now: Date = new Date()): Promise<{ job: EvalJobRow; replayed: boolean; warnings: string[] }> {
  const hash = requestHash('create', { ...request, dry_run: undefined });
  const replay = await replayOf(project, requester, hash);
  if (replay) return { job: replay, replayed: true, warnings: [] };
  const plan = await planRequest(project, scope, request);
  await assertTemplatesAllowed(project, requester, plan.config, plan.tasks, plan.commit);
  const baseName = safeName(plan.config.job_name ?? `${request.suite ?? 'eval'}-${stamp(now)}`);
  const inserted = await insertNamedJob(project, keeping(requester, plan.kept), { suite: request.suite ?? null, baseName, commit: plan.commit, ref: request.ref ?? null, config: plan.config, trials: plan.trials, rerunOf: null, requestHash: hash });
  return { ...inserted, warnings: inserted.replayed ? [] : plan.warnings };
}

/**
 * A task with its own environment runs on a project sandbox template; the
 * runner makes a missing one. Making one is project infrastructure
 * (`project.sandbox.write`), so a caller without it may start only jobs whose
 * templates the project already has.
 */
async function assertTemplatesAllowed(project: ProjectRow, requester: JobRequester, config: EvalJobConfig, tasks: PlannedTask[], commit: string | null): Promise<void> {
  // `environment.sandbox` runs the agent and a separate verifier in that sandbox: no template is made.
  if (requester.startedBy.may_create_templates || config.environment.sandbox) return;
  const needed = new Map<string, string>();
  for (const planned of tasks) {
    // The agent's template and a separate verifier's.
    const needs = (() => {
      try {
        return templateNeedsFor(planned.task, planned.ref, commit);
      } catch {
        return [];
      }
    })();
    for (const need of needs) needed.set(need.slug, need.image ?? need.dockerfilePath ?? planned.name);
  }
  if (needed.size === 0) return;
  // The templates `kortix.yaml` declares, read from the store that serves it: a volume read needs no git credential.
  const have = new Set((await listTemplatesForProject(await projectAt(project, project.defaultBranch))).map((template) => template.slug));
  const missing = [...needed].filter(([slug]) => !have.has(slug)).map(([, what]) => what);
  if (missing.length) {
    throw new EvalForbiddenError(
      `These tasks need sandbox templates this workspace does not have yet (${missing.slice(0, 3).join(', ')}${missing.length > 3 ? ', …' : ''}). Making one needs project.sandbox.write: ask someone who has it to start the job once.`,
    );
  }
}

/** A reward below 1, or none. */
const failed = (trial: EvalTrialRow): boolean => {
  const values = Object.values(trial.rewards ?? {});
  return values.length === 0 || values.some((value) => value < 1);
};

/** The last run of each attempt stands for it. */
function lastRuns(trials: EvalTrialRow[]): EvalTrialRow[] {
  const last = new Map<string, EvalTrialRow>();
  for (const trial of trials) {
    const key = `${trial.taskName}\u0000${trial.agent}\u0000${trial.model ?? ''}\u0000${trial.attempt}`;
    if (!last.has(key) || last.get(key)!.retry < trial.retry) last.set(key, trial);
  }
  return [...last.values()];
}

/** A new job that runs trials of an ended job again, at the same commit and config. */
export async function rerunJob(project: ProjectRow, scope: CallerScope, requester: JobRequester, jobId: string, request: RerunEvalJobRequest, now: Date = new Date()): Promise<{ job: EvalJobRow; replayed: boolean }> {
  const job = await getJob(project.projectId, checkedId(jobId));
  if (!job) throw new EvalNotFoundError();
  const hash = requestHash(`rerun:${job.jobId}`, request);
  const replay = await replayOf(project, requester, hash);
  if (replay) return { job: replay, replayed: true };
  if (job.status === 'queued' || job.status === 'running') {
    throw new EvalConflictError('The job is still running. Retry one trial inside it, or cancel it before you run it again.', job.jobId);
  }
  const all = await listTrials(job.jobId);
  const ids = request.trial_ids ? new Set(request.trial_ids) : null;
  const which = request.scope ?? 'all';
  const baseName = (trial: EvalTrialRow) => trial.trialName.replace(/__r\d+$/, '');
  const picked = lastRuns(all).filter((trial) =>
    ids ? ids.has(trial.trialId) || all.some((other) => ids.has(other.trialId) && baseName(other) === baseName(trial)) : which === 'all' ? true : which === 'errored' ? trial.exception !== null : failed(trial),
  );
  if (picked.length === 0) throw new EvalConfigError(['No trial of this job matches. Nothing to run again.']);
  const trials: PlannedTrial[] = picked.map((trial) => ({
    trialName: baseName(trial),
    taskName: trial.taskName,
    taskRef: trial.taskRef as unknown as EvalTaskRef,
    agent: trial.agent,
    model: trial.model,
    attempt: trial.attempt,
  }));
  if (!job.commitSha) throw new EvalConfigError(['This job records no commit, so it cannot run again.']);
  const agents = await authorizeTrials(project, scope, job.commitSha, trials);
  const suiteFile = startedByOf(job)?.suite_file;
  return insertNamedJob(project, keeping(requester, { ...agents, ...(suiteFile !== undefined ? { suite_file: suiteFile } : {}) }), {
    suite: job.suite,
    baseName: safeName(`${job.jobName.replace(/-rerun-\d{8}-\d{6}(-\d+)?$/, '')}-rerun-${stamp(now)}`),
    commit: job.commitSha,
    ref: job.ref,
    config: jobConfig(job),
    trials,
    rerunOf: job.jobId,
    requestHash: hash,
  });
}

/** The check of {@link planRequest} for trials a job already planned at `commit`: their tasks are open to the caller, and so are their agents. Answers the agents the job keeps. */
async function authorizeTrials(project: ProjectRow, scope: CallerScope, commit: string, trials: ReadonlyArray<{ taskName: string; taskRef: unknown; agent: string }>): Promise<JobAgents> {
  const hidden = await scope.hides(commit);
  if (trials.some((trial) => taskHidden(hidden, trial.taskRef as EvalTaskRef))) throw new EvalForbiddenError('This job ran tasks in folders nobody shared with you. Ask an admin to share them.');
  return authorizeAgents(project, scope, trials.map((trial) => trial.agent), await declaredAt(project, commit));
}

/** The agents the manifest declares at `commit`; none when it cannot be read. */
const declaredAt = async (project: ProjectRow, commit: string): Promise<string[]> =>
  readManifestEvals(await projectAt(project, commit), commit).then((manifest) => manifest.declared, () => []);

/**
 * A retry runs inside its job, so `oracle`, `nop` and a separate verifier boot
 * the job's sandbox agent, not one picked for this caller: the caller must be
 * able to run it. It is the one the job stored, or, for a job queued before
 * that was stored, the first agent the manifest declares, as the runner picks
 * it (`sandboxAgentFor`, runner.ts). A task that does not load is taken to
 * have a separate verifier. Answers the agent asked about, or null when the
 * caller may not run it and the trial boots none.
 */
async function authorizeRetrySandbox(project: ProjectRow, scope: CallerScope, kept: JobAgents, trial: EvalTrialRow, commit: string): Promise<string | null> {
  const runs = kept.sandbox_agent ?? sandboxAgents(await declaredAt(project, commit))[0]!;
  try {
    const agent = await resolveHandlerAgent(project, runs, { fresh: true });
    await scope.mayRun(agent);
    return agent;
  } catch (refusal) {
    const ref = trial.taskRef as unknown as EvalTaskRef;
    const shared =
      !isEvalBuiltinAgent(trial.agent) && (await loadTask(treeFor(await projectAt(project, commit), commit, ref), ref).then((task) => task.verifierMode === 'shared', () => false));
    if (!shared) throw refusal;
    return null;
  }
}

/** A job and one trial of it. A trial of a task the caller may not know of is not found, as the task is. */
async function jobAndTrial(project: ProjectRow, scope: CallerScope, jobId: string, trialId: string): Promise<{ job: EvalJobRow; trial: EvalTrialRow }> {
  const job = await getJob(project.projectId, checkedId(jobId));
  const row = job ? await getTrial(job.jobId, checkedId(trialId)) : null;
  if (!job || !row) throw new EvalNotFoundError();
  const [trial] = await trialsSeen(project, scope, job, [row]);
  if (!trial) throw new EvalNotFoundError();
  return { job, trial };
}

/**
 * Run one ended trial again inside its job: a new run of its attempt
 * (`retry` + 1) that supersedes it. An ended job runs again until the new run
 * ends. The trial must be the last run of its attempt.
 */
export async function retryTrial(project: ProjectRow, scope: CallerScope, jobId: string, trialId: string, idempotencyKey: string | null): Promise<{ trial: EvalTrialRow; replayed: boolean }> {
  const { job, trial } = await jobAndTrial(project, scope, jobId, trialId);
  if (idempotencyKey) {
    const replay = await retryByIdempotencyKey(job.jobId, idempotencyKey);
    if (replay) return { trial: replay, replayed: true };
  }
  if (!ENDED.has(trial.status)) throw new EvalConflictError('The trial is still running. Cancel it first, or wait for it to end.', job.jobId);
  const later = (await listTrials(job.jobId)).some(
    (other) => other.taskName === trial.taskName && other.agent === trial.agent && other.model === trial.model && other.attempt === trial.attempt && other.retry > trial.retry,
  );
  if (later) throw new EvalConflictError('A later run of this attempt exists. Retry that run instead.', job.jobId);
  const at = versionOf(project, job);
  // The agent the retry boots: for `default`, the one its job keeps. The run keeps each agent asked about here, so one
  // that its job never stored is not resolved again when the runner starts it.
  const kept = keptAgentsOf(job, trial);
  const { default_agent } = await authorizeTrials(project, scope, at, [{ ...trial, agent: bootedAgent(trial.agent, kept, true) }]);
  const sandbox_agent = await authorizeRetrySandbox(project, scope, kept, trial, at);
  const agents: JobAgents = { ...kept, ...(default_agent ? { default_agent } : {}), ...(sandbox_agent ? { sandbox_agent } : {}) };
  const run = await insertRetry(trial, { agents, ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}) });
  if (!run) throw new EvalConflictError('A later run of this attempt exists. Retry that run instead.', job.jobId);
  // The job is open again: the runner starts the new run on its next tick.
  await setJobStatus(job.jobId, ['completed', 'cancelled'], { status: 'running', finishedAt: null });
  await refreshJobStats(job);
  return { trial: run, replayed: false };
}

/** Cancel one queued or running trial; its sandbox stops. The rest of the job runs on. */
export async function cancelOneTrial(project: ProjectRow, scope: CallerScope, jobId: string, trialId: string): Promise<EvalTrialRow> {
  const { job, trial } = await jobAndTrial(project, scope, jobId, trialId);
  if (ENDED.has(trial.status)) return trial;
  const cancelled = await cancelTrial(trial);
  if (!cancelled) return (await getTrial(job.jobId, trial.trialId)) ?? trial;
  if (cancelled.sessionId) await stopTrialSandbox(job, cancelled.sessionId);
  await refreshJobStats(job);
  return cancelled;
}

/** Cancel a job: no queued trial starts, and every running trial's sandbox stops. */
export async function cancelJob(project: ProjectRow, jobId: string, now: Date = new Date()): Promise<EvalJobRow> {
  const job = await getJob(project.projectId, checkedId(jobId));
  if (!job) throw new EvalNotFoundError();
  if (job.status === 'completed' || job.status === 'cancelled') return job;
  const cancelled = await cancelOpenTrials(job.jobId);
  await setJobStatus(job.jobId, ['queued', 'running'], { status: 'cancelled', finishedAt: now });
  await Promise.all(cancelled.filter((trial) => trial.sessionId).map((trial) => stopTrialSandbox(job, trial.sessionId!)));
  await refreshJobStats(job);
  return (await getJob(project.projectId, jobId)) ?? job;
}

/** Delete an ended job: its rows and its folder in Files. The trial sessions stay. */
export async function removeJob(project: ProjectRow, jobId: string): Promise<void> {
  const job = await getJob(project.projectId, checkedId(jobId));
  if (!job) throw new EvalNotFoundError();
  if (job.status === 'queued' || job.status === 'running') throw new EvalConflictError('Cancel the job before you delete it.', job.jobId);
  await deleteJob(project.projectId, jobId);
  await removeEvalFolder(job.driveId, job.folder);
}

/**
 * A trial and its folder's files. `instruction` is the task's text, read from
 * the repository only when `canReadRepo`. The files hold that text too (the
 * session log) and the output of its tests: both need the task's folder open
 * to the caller.
 */
export async function trialDetail(project: ProjectRow, scope: CallerScope, jobId: string, trialId: string, canReadRepo: boolean): Promise<EvalTrialDetailResponse> {
  const { job, trial } = await jobAndTrial(project, scope, jobId, trialId);
  const seen = await trialAsSeen(project, scope, job, trial);
  if (await trialTextHidden(project, scope, job, trial)) return { trial: seen, instruction: null, files: [] };
  const ref = trial.taskRef as unknown as EvalTaskRef;
  const at = versionOf(project, job);
  const gitProject = await projectAt(project, at);
  const [instruction, files] = await Promise.all([
    canReadRepo ? loadTask(treeFor(gitProject, at, ref), ref).then((task) => task.instruction, () => null) : Promise.resolve(null),
    listEvalFiles(job.driveId, trialFolder(job.folder, trial.trialName)).catch(() => []),
  ]);
  return { trial: seen, instruction, files };
}

/** The trial a file route names, checked; null when there is none whose files the caller may read ({@link trialDetail}). */
export async function trialOf(project: ProjectRow, scope: CallerScope, jobId: string, trialId: string): Promise<{ job: EvalJobRow; trial: EvalTrialRow } | null> {
  if (!isUuid(jobId) || !isUuid(trialId)) return null;
  const found = await jobAndTrial(project, scope, jobId, trialId).catch(() => null);
  return found && !(await trialTextHidden(project, scope, found.job, found.trial)) ? found : null;
}

// ── Compare ──────────────────────────────────────────────────────────────────

export const COMPARE_JOBS_MAX = 10;

type CompareCell = EvalCompareResponse['rows'][number]['cells'][number];

function cellOf(jobId: string, runs: EvalTrialRow[]): CompareCell {
  const counted = runs.filter((trial) => ENDED.has(trial.status) && trial.rewardValid);
  const types = new Map<string, number>();
  for (const trial of runs) {
    const type = exceptionTypeOf(trial);
    if (type) types.set(type, (types.get(type) ?? 0) + 1);
  }
  const nPassed = counted.filter((trial) => passes(trial.rewards ?? null)).length;
  return {
    job_id: jobId,
    n: counted.length,
    n_passed: nPassed,
    pass_rate: counted.length ? nPassed / counted.length : null,
    mean_reward: counted.length ? counted.reduce((sum, trial) => sum + meanReward(trial.rewards ?? null), 0) / counted.length : null,
    exception_type: [...types.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null,
  };
}

const EPSILON = 1e-9;

function changeOf(first: CompareCell, last: CompareCell): EvalCompareResponse['rows'][number]['change'] {
  if (first.pass_rate === null && last.pass_rate === null) return 'same';
  if (first.pass_rate === null || last.pass_rate === null) return 'only_one';
  const byPass = last.pass_rate - first.pass_rate;
  if (Math.abs(byPass) > EPSILON) return byPass > 0 ? 'better' : 'worse';
  const byReward = (last.mean_reward ?? 0) - (first.mean_reward ?? 0);
  if (Math.abs(byReward) > EPSILON) return byReward > 0 ? 'better' : 'worse';
  return 'same';
}

/**
 * Jobs side by side, task by task, from the last run of each attempt. `by`
 * defaults to `task` when every job ran one agent × model, else
 * `task_agent_model`. `change` compares the last job with the first. A task
 * the caller may not know of has no row.
 */
export async function compareJobs(project: ProjectRow, scope: CallerScope, jobIds: string[], by?: 'task' | 'task_agent_model'): Promise<EvalCompareResponse> {
  if (jobIds.length < 2 || jobIds.length > COMPARE_JOBS_MAX) throw new EvalConfigError([`Name 2 to ${COMPARE_JOBS_MAX} jobs in \`jobs\`.`]);
  const loaded = await Promise.all(
    jobIds.map(async (jobId) => {
      const job = await getJob(project.projectId, checkedId(jobId));
      if (!job) throw new EvalNotFoundError();
      return { job, runs: lastRuns(await trialsSeen(project, scope, job, await listTrials(job.jobId))) };
    }),
  );
  const mode = by ?? (loaded.every(({ runs }) => new Set(runs.map((trial) => `${trial.agent}\u0000${trial.model ?? ''}`)).size <= 1) ? 'task' : 'task_agent_model');
  const keyOf = (trial: EvalTrialRow) => (mode === 'task' ? trial.taskName : `${trial.taskName}\u0000${trial.agent}\u0000${trial.model ?? ''}`);
  const keys = new Map<string, EvalTrialRow>();
  for (const { runs } of loaded) for (const trial of runs) if (!keys.has(keyOf(trial))) keys.set(keyOf(trial), trial);
  const rows = [...keys.entries()]
    .map(([key, sample]) => {
      const cells = loaded.map(({ job, runs }) => cellOf(job.jobId, runs.filter((trial) => keyOf(trial) === key)));
      return {
        task_name: sample.taskName,
        agent: mode === 'task' ? null : sample.agent,
        model: mode === 'task' ? null : sample.model,
        cells,
        change: changeOf(cells[0]!, cells[cells.length - 1]!),
      };
    })
    .sort((a, b) => a.task_name.localeCompare(b.task_name) || (a.agent ?? '').localeCompare(b.agent ?? '') || (a.model ?? '').localeCompare(b.model ?? ''));
  const summary = { better: 0, worse: 0, same: 0, only_one: 0 };
  for (const row of rows) summary[row.change] += 1;
  return { jobs: await jobsSeen(project, scope, loaded.map(({ job }) => job)), by: mode, rows, summary };
}
