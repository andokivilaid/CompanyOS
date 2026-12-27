import { dockerfileCopies, dockerfileSteps, renderDockerfile, type DockerfileStep, type HarborTask } from './harbor-task';
import { EvalTrialError } from './scoring';
import type { EvalTaskRef } from './task-source';

const gb = (mb: number | null): number | undefined => (mb ? Math.max(1, Math.ceil(mb / 1024)) : undefined);

/**
 * The `sandbox.templates` slug a trial boots, or null for the agent's own
 * sandbox. A task that names `docker_image` or ships a Dockerfile gets a
 * template of its own, made on first use and shared by every later trial of
 * the same image and size. A Dockerfile in the project repository that copies
 * nothing builds from its path. Any other Dockerfile builds from its text; one
 * that copies the task's files has them written in when the template is made
 * (`inlineDockerfile`): templates build without a build context.
 */
export interface TemplateNeed {
  slug: string;
  image: string | null;
  dockerfilePath: string | null;
  /** The Dockerfile itself, when it copies nothing from the task. */
  dockerfile: string | null;
  /** A Dockerfile that copies the task's files: its steps and the task folder its context is (`environment`, `tests`). */
  context: { folder: string; steps: DockerfileStep[] } | null;
  spec: { cpu?: number; memoryGb?: number; diskGb?: number };
}

/** What a task's files are at: the identity of a template built from them. */
function contentIdentity(ref: EvalTaskRef, commit: string | null): string {
  if (ref.kind === 'package') return `pkg:${ref.org}/${ref.name}@${ref.content_hash}`;
  if (ref.kind === 'git') return `git:${ref.git_url}@${ref.commit}/${ref.path}`;
  return `repo:${commit ?? ''}/${ref.path}`;
}

/** One environment definition as a template: a prebuilt image, a Dockerfile in the project repository, or a Dockerfile's text. */
function templateNeed(
  definition: { dockerImage: string | null; hasDockerfile: boolean; dockerfile: string | null; cpus: number | null; memoryMb: number | null; storageMb: number | null },
  file: string,
  ref: EvalTaskRef,
  commit: string | null,
): TemplateNeed | null {
  if (!definition.dockerImage && !definition.hasDockerfile) return null;
  let steps: DockerfileStep[] | null = null;
  if (!definition.dockerImage) {
    if (!definition.dockerfile?.trim()) throw new EvalTrialError('TaskUnsupportedError', `This task's ${file} is empty or could not be read.`);
    const read = dockerfileSteps(definition.dockerfile, file);
    if ('reason' in read) throw new EvalTrialError('TaskUnsupportedError', read.reason);
    steps = read;
  }
  const copies = steps !== null && dockerfileCopies(steps);
  const dockerfilePath = steps && !copies && ref.kind === 'repo' ? `${ref.path}/${file}` : null;
  const dockerfile = steps && !copies && !dockerfilePath ? renderDockerfile(steps) : null;
  const context = steps && copies ? { folder: file.slice(0, file.lastIndexOf('/')), steps } : null;
  const spec = { cpu: definition.cpus ? Math.ceil(definition.cpus) : undefined, memoryGb: gb(definition.memoryMb), diskGb: gb(definition.storageMb) };
  // A template that copies the task's files is the Dockerfile and those files: the task's content names it.
  const source = definition.dockerImage ?? dockerfilePath ?? (context ? `context:${definition.dockerfile}:${contentIdentity(ref, commit)}` : `dockerfile:${dockerfile}`);
  const identity = JSON.stringify([source, spec.cpu ?? 0, spec.memoryGb ?? 0, spec.diskGb ?? 0]);
  return { slug: `eval-${new Bun.CryptoHasher('sha256').update(identity).digest('hex').slice(0, 16)}`, image: definition.dockerImage ?? null, dockerfilePath, dockerfile, context, spec };
}

/** The project sandbox template a task's custom environment needs, or null for the default sandbox. Pure: the job start checks it too. */
export function templateNeedFor(task: HarborTask, ref: EvalTaskRef, commit: string | null = null): TemplateNeed | null {
  return templateNeed(task, 'environment/Dockerfile', ref, commit);
}

/**
 * The template a separate verifier boots, by Harbor's image precedence, or
 * null for a fresh default sandbox. `tests/Dockerfile` builds without the
 * tests folder as its context, so the runner uploads the tests into that
 * image too (to `/tests`, where the Dockerfile copies them).
 */
export function verifierTemplateNeedFor(task: HarborTask, ref: EvalTaskRef, commit: string | null = null): TemplateNeed | null {
  const env = task.verifierEnvironment;
  if (task.verifierMode !== 'separate' || !env) return null;
  return templateNeed(env, env.source === 'tests-dockerfile' ? 'tests/Dockerfile' : 'environment/Dockerfile', ref, commit);
}

/** Every template a task's trial may create: the agent's and a separate verifier's. */
export function templateNeedsFor(task: HarborTask, ref: EvalTaskRef, commit: string | null = null): TemplateNeed[] {
  return [templateNeedFor(task, ref, commit), verifierTemplateNeedFor(task, ref, commit)].filter((need): need is TemplateNeed => need !== null);
}
