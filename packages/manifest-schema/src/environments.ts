/**
 * `environments`: the machines agents work on.
 *
 *   environments:
 *     research:
 *       image: ubuntu:24.04                  # or dockerfile: <path>, or dockerfile_inline: |
 *       cpu: 2
 *       memory: 4                            # GiB
 *       disk: 20                             # GiB
 *       network: { allow: [pypi.org] }       # omitted: open internet
 *       repos: [{ path: /workspace/app }]
 *       setup: [pnpm install]
 *   default_environment: research            # agents that name none
 *   agents:
 *     researcher: { environment: research }
 *
 * An environment that sets an image or machine key is built as an image (its
 * name is the template slug). One that sets only `network`, `repos` or `setup`
 * runs on the Kortix image and builds nothing. `network`, `repos` and `setup`
 * apply per session and never change the image.
 */

import { classifyNetworkEntry, ENVIRONMENT_IMAGE_KEYS, type EnvironmentNetwork, networkProblems } from '@kortix/shared/sandbox';
import { RESERVED_SANDBOX_SLUG, SANDBOX_CPU_BOUNDS, SANDBOX_DISK_BOUNDS, SANDBOX_MEMORY_BOUNDS, SLUG_RE } from './constants';
import {
  didYouMean,
  expectBoundedIntOrAbsent,
  expectRelativePathOrAbsent,
  expectStringOrAbsent,
  isTable,
  type ManifestIssue,
  validateResidentialProxy,
} from './index';

/** One repository a session clones when it starts. */
export interface EnvironmentRepoV3 {
  /** Where it goes: `/workspace` or a folder under it. Default `/workspace`. */
  path?: string;
  /** Monorepo subset: the folders a cone sparse-checkout keeps. */
  sparse?: string[];
}

/**
 * One setup step: a shell command, run in the first clone's folder (or `/workspace`), or
 * `{ run, cwd }` with `cwd` relative to that folder or absolute under `/workspace`.
 * Each step is its own shell: a `cd` in one does not carry to the next.
 */
export type EnvironmentStepV3 = string | { run: string; cwd?: string };

export interface EnvironmentV3 {
  /** Display name in the dashboard. Default: the environment's key. */
  name?: string;
  /** A public image with a tag or digest. At most one of image, dockerfile, dockerfile_inline. */
  image?: string;
  /** A Dockerfile path in the repository. */
  dockerfile?: string;
  /** The Dockerfile itself. */
  dockerfile_inline?: string;
  entrypoint?: string;
  cpu?: number;
  /** GiB. */
  memory?: number;
  /** GiB. */
  disk?: number;
  container_runtime?: boolean;
  /** Outbound network. Omitted: open internet. */
  network?: EnvironmentNetwork;
  /** Explicit clones of the workspace repository; a clone needs `workspace.gitops.read`. */
  repos?: EnvironmentRepoV3[];
  /** Steps after the clones. Both run in the background after start: they never hold the first turn. */
  setup?: EnvironmentStepV3[];
}

export const ENVIRONMENT_KEYS = ['name', ...ENVIRONMENT_IMAGE_KEYS, 'network', 'repos', 'setup'] as const;
/** The longest environment name: the runtime caps template slugs at 64. */
export const ENVIRONMENT_NAME_MAX = 64;
const REPO_KEYS = ['path', 'sparse'];
const WORKSPACE_ROOT = '/workspace';

/** A `repos[].path`: `/workspace` itself or a folder under it, with no `..`. */
export function workspaceRepoPathProblem(path: unknown): string | null {
  if (path === undefined) return null;
  if (typeof path !== 'string' || !path.trim()) return 'must be a path.';
  const value = path.trim().replace(/\/+$/, '') || '/';
  if (value !== WORKSPACE_ROOT && !value.startsWith(`${WORKSPACE_ROOT}/`)) return 'must be `/workspace` or a folder under it.';
  if (value.split('/').some((part) => part === '..' || part === '.')) return 'must not contain `.` or `..`.';
  return null;
}

/** A setup step's `cwd`: relative (no `..`), or absolute under `/workspace`. */
export function workspaceStepCwdProblem(cwd: unknown): string | null {
  if (cwd === undefined) return null;
  if (typeof cwd !== 'string' || !cwd.trim()) return 'must be a folder.';
  const value = cwd.trim();
  if (value.startsWith('/')) return workspaceRepoPathProblem(value);
  if (value.split('/').some((part) => part === '..')) return 'must not contain `..`.';
  return null;
}

function validateRepos(repos: unknown, at: string, error: (path: string, message: string) => void): void {
  if (repos === undefined) return;
  if (!Array.isArray(repos)) return error(at, 'must be a list.');
  const paths = new Set<string>();
  repos.forEach((repo, index) => {
    const here = `${at}[${index}]`;
    if (!isTable(repo)) return error(here, 'must be a map: { path, sparse }.');
    for (const key of Object.keys(repo)) if (!REPO_KEYS.includes(key)) error(`${here}.${key}`, `is not a repos key (allowed: ${REPO_KEYS.join(', ')}).`);
    const problem = workspaceRepoPathProblem(repo.path);
    if (problem) error(`${here}.path`, problem);
    const path = (typeof repo.path === 'string' ? repo.path.trim().replace(/\/+$/, '') : '') || WORKSPACE_ROOT;
    if (paths.has(path)) error(`${here}.path`, `\`${path}\` is cloned twice.`);
    paths.add(path);
    const sparse = repo.sparse;
    if (sparse !== undefined && !(Array.isArray(sparse) && sparse.length > 0 && sparse.every((dir) => typeof dir === 'string' && dir.trim() && !dir.includes('..') && !dir.startsWith('/')))) {
      error(`${here}.sparse`, 'must be a list of repository folders, such as [apps/web].');
    }
  });
}

function validateSetup(setup: unknown, at: string, error: (path: string, message: string) => void): void {
  if (setup === undefined) return;
  if (!Array.isArray(setup)) return error(at, 'must be a list of shell commands or { run, cwd } steps.');
  setup.forEach((step, index) => {
    const here = `${at}[${index}]`;
    if (typeof step === 'string') {
      if (!step.trim()) error(here, 'must be a shell command.');
      return;
    }
    if (!isTable(step)) return error(here, 'must be a shell command or { run, cwd }.');
    for (const key of Object.keys(step)) if (key !== 'run' && key !== 'cwd') error(`${here}.${key}`, 'is not a setup step key (allowed: run, cwd).');
    if (typeof step.run !== 'string' || !step.run.trim()) error(`${here}.run`, 'must be a shell command.');
    const problem = workspaceStepCwdProblem(step.cwd);
    if (problem) error(`${here}.cwd`, problem);
  });
}

function validateImage(env: Record<string, unknown>, at: string, issues: ManifestIssue[]): void {
  const set = (key: string) => typeof env[key] === 'string' && (env[key] as string).trim() !== '';
  const sources = ['image', 'dockerfile', 'dockerfile_inline'].filter(set);
  if (sources.length > 1) issues.push({ path: at, message: `set at most one of \`image\`, \`dockerfile\` or \`dockerfile_inline\` (this sets ${sources.join(', ')}).`, severity: 'error' });
  if (typeof env.image === 'string' && env.image.trim()) {
    const image = env.image.trim();
    if (image.endsWith(':latest')) issues.push({ path: `${at}.image`, message: 'Pin a specific tag instead of "latest" (e.g. `python:3.12-slim`).', severity: 'warning' });
    else if (!image.includes(':') && !image.includes('@')) issues.push({ path: `${at}.image`, message: 'Image reference must include a tag (e.g. `:3.12-slim`) or digest (`@sha256:…`).', severity: 'error' });
  } else expectStringOrAbsent(env.image, `${at}.image`, issues);
  expectRelativePathOrAbsent(env.dockerfile, `${at}.dockerfile`, issues);
  if (env.dockerfile_inline !== undefined) {
    const text = env.dockerfile_inline;
    if (typeof text !== 'string' || !text.trim()) issues.push({ path: `${at}.dockerfile_inline`, message: 'must be the Dockerfile text: a block (`dockerfile_inline: |`) that starts with `FROM`.', severity: 'error' });
    else if (!/^\s*(#.*\n\s*)*(ARG\s.*\n\s*)*FROM\s/i.test(text)) issues.push({ path: `${at}.dockerfile_inline`, message: 'must start with a `FROM` line (comments and `ARG` may come before it).', severity: 'error' });
  }
  expectStringOrAbsent(env.entrypoint, `${at}.entrypoint`, issues);
  expectBoundedIntOrAbsent(env.cpu, `${at}.cpu`, SANDBOX_CPU_BOUNDS, issues);
  expectBoundedIntOrAbsent(env.memory, `${at}.memory`, SANDBOX_MEMORY_BOUNDS, issues);
  expectBoundedIntOrAbsent(env.disk, `${at}.disk`, SANDBOX_DISK_BOUNDS, issues);
  if (env.container_runtime !== undefined && typeof env.container_runtime !== 'boolean') issues.push({ path: `${at}.container_runtime`, message: 'must be true or false.', severity: 'error' });
}

function validateNetwork(network: unknown, at: string, issues: ManifestIssue[]): void {
  for (const problem of networkProblems(network)) {
    issues.push({ path: problem.path ? `${at}.${problem.path}` : at, message: problem.message, severity: 'error' });
  }
  if (isTable(network)) validateResidentialProxy(network.residential_proxy, `${at}.residential_proxy`, issues);
}

/** The names `environments` declares. */
export function declaredEnvironments(parsed: Record<string, unknown>): Set<string> {
  return new Set(isTable(parsed.environments) ? Object.keys(parsed.environments) : []);
}

/** `environments` and `default_environment`. Agent `environment` references are checked with the agent. */
export function validateEnvironments(parsed: Record<string, unknown>, issues: ManifestIssue[]): void {
  const environments = parsed.environments;
  if (environments !== undefined) {
    if (!isTable(environments)) {
      issues.push({ path: 'environments', message: 'must be a map: environment name → { image, cpu, memory, disk, network, repos, setup }.', severity: 'error' });
    } else {
      for (const [name, env] of Object.entries(environments)) {
        const at = `environments.${name}`;
        const error = (path: string, message: string): void => void issues.push({ path, message, severity: 'error' });
        if (name === RESERVED_SANDBOX_SLUG) error(at, `\`${RESERVED_SANDBOX_SLUG}\` is the Kortix image; name this environment something else.`);
        else if (!SLUG_RE.test(name) || name.length > ENVIRONMENT_NAME_MAX) error(at, `\`${name}\` is not an environment name: lowercase letters, digits, \`-\` and \`_\`, ${ENVIRONMENT_NAME_MAX} characters at most.`);
        if (env === null || env === undefined) continue; // `research: {}` written as `research:` is the Kortix image, open network.
        if (!isTable(env)) {
          error(at, 'must be a map: { image, cpu, memory, disk, network, repos, setup }.');
          continue;
        }
        for (const key of Object.keys(env)) {
          if (!(ENVIRONMENT_KEYS as readonly string[]).includes(key)) error(`${at}.${key}`, `is not an environment key.${didYouMean(key, ENVIRONMENT_KEYS)} Allowed: ${ENVIRONMENT_KEYS.join(', ')}.`);
        }
        expectStringOrAbsent(env.name, `${at}.name`, issues);
        validateImage(env, at, issues);
        validateNetwork(env.network, `${at}.network`, issues);
        validateRepos(env.repos, `${at}.repos`, error);
        validateSetup(env.setup, `${at}.setup`, error);
      }
    }
  }
  validateEnvironmentReference(parsed.default_environment, 'default_environment', declaredEnvironments(parsed), issues);
}

/**
 * An `environment` value: a declared environment, `default` (the Kortix image,
 * open network), or the slug of a sandbox template made in the dashboard (it is
 * not in this file, so the validator cannot see it: a warning, and a session
 * whose template does not exist fails to start with that name).
 */
export function validateEnvironmentReference(
  value: unknown,
  path: string,
  declared: Set<string>,
  issues: ManifestIssue[],
  options: { dashboardTemplate?: boolean } = {},
): void {
  if (value === undefined) return;
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || !SLUG_RE.test(name)) return void issues.push({ path, message: 'must be the name of an environment.', severity: 'error' });
  if (name === RESERVED_SANDBOX_SLUG || declared.has(name)) return;
  const known = [...declared];
  const head = `\`${name}\` is not declared under \`environments\`.${didYouMean(name, known)}${known.length ? ` Declared: ${known.join(', ')}.` : ''}`;
  issues.push(
    options.dashboardTemplate
      ? { path, message: `${head} It works only as the name of a sandbox template made in the dashboard, with open internet.`, severity: 'warning' }
      : { path, message: head, severity: 'error' },
  );
}

/** The environment block an agent runs in: its own `environment`, else `default_environment`, else none (the Kortix image, open network). */
export function resolveAgentEnvironment(parsed: Record<string, unknown>, agentName: string): { name: string; environment: EnvironmentV3 } | null {
  const agents = isTable(parsed.agents) ? parsed.agents : {};
  const block = isTable(agents[agentName]) ? (agents[agentName] as Record<string, unknown>) : {};
  const named = typeof block.environment === 'string' && block.environment.trim() ? block.environment.trim() : typeof parsed.default_environment === 'string' ? parsed.default_environment.trim() : '';
  if (!named || named === RESERVED_SANDBOX_SLUG) return null;
  const env = isTable(parsed.environments) ? parsed.environments[named] : undefined;
  if (env === undefined) return null;
  return { name: named, environment: (isTable(env) ? env : {}) as EnvironmentV3 };
}

export { classifyNetworkEntry };
