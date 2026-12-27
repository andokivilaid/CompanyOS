/**
 * Remove Bots from kortix.yaml (v1, flag `kortix_v2_ux`): the opposite of
 * `agent-write.ts`. One delete takes out everything the file says about the
 * agent, in one save: its block (and its own file), its prompt file when
 * nothing else names it, the triggers that start it, and the Apps' grouping
 * under it. A deleted default agent hands the default to My Kortix.
 *
 * Many deletes at once are one writer, not many. A person deletes agent after
 * agent, and each save reads kortix.yaml, edits it and writes it back on the
 * version it read. Side by side those saves refuse each other. So a delete
 * joins its workspace's queue: while one save runs, the deletes that arrive
 * wait, and the next save takes them all out together. Five quick deletes are
 * two saves and no conflict. A writer outside this process (another API
 * replica, an agent, a push) still moves the file: the save then reads it
 * again and removes the same agents from the new version
 * (`retryRevisionConflict`). One agent that cannot be removed is refused
 * alone; the others in its save go.
 */
import { MY_KORTIX_AGENT_NAME } from '@kortix/shared';
import type { Actor } from '../../../iam/actor';
import { assertCallerGivesOnlyWhatItHolds } from '../../../iam/agent-grant-ceiling';
import { logger } from '../../../lib/logger';
import { extractAgents, grantsByAgent } from '../../agents';
import { promptFileStillNeeded } from '../../agent-files';
import { configReaderAt, configReferences } from '../../config-source';
import { isRepoFileNotFoundError } from '../../git';
import { GitFileRevisionConflictError } from '../../git/branches';
import { ManifestWriteRefusedError, addedManifestErrors } from '../../manifest-io';
import { MANIFEST_FILENAME, extractTriggers, manifestWrites } from '../../triggers';
import type { ParsedManifest } from '../../trigger-types';
import { projectBuiltinAgents } from '../my-kortix-agent';
import { hiddenResourcesForWrite } from '../project-resources';
import { retryRevisionConflict } from '../revision-retry';
import type { ProjectRow } from '../serializers';
import { removeTriggerFromManifest } from '../trigger-manifest';
import { manifestForEdit, saveBotFiles } from './agent-write';
import { botPromptScope } from './roster';
import { AgentBotError, AgentBotPassthroughError, botForbidden, botInvalid, botNotFound, loggedError } from './types';

export interface BotRemoval {
  project: ProjectRow;
  actor: Actor;
  slug: string;
  /** The caller holds `project.agent.write`: may hand the workspace default to My Kortix. */
  mayWriteAgents: boolean;
  /** The caller owns this Personal Bot: they delete it whatever they may edit. */
  owner: boolean;
  /** The caller holds `project.trigger.delete`. Without it an agent with triggers is refused. */
  mayRemoveTriggers: boolean;
}

/** What a delete took out beside the agent. */
export interface BotRemoved {
  /** The slugs of the kortix.yaml triggers that started the agent. */
  triggers: string[];
  /** The agent was the workspace default; My Kortix is now. */
  wasDefault: boolean;
}

type Table = Record<string, unknown>;
const isTable = (value: unknown): value is Table => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** `apps` with no App grouped under the agent `slug`. */
function withoutAppGrouping(apps: unknown, slug: string): unknown {
  if (!isTable(apps)) return apps;
  return Object.fromEntries(
    Object.entries(apps).map(([name, block]) => {
      if (!isTable(block) || !isTable(block.display) || block.display.agent !== slug) return [name, block];
      const { agent: _agent, ...display } = block.display;
      return [name, { ...block, display }];
    }),
  );
}

/**
 * `manifest.raw` without the agent `slug`: null when it declares no such agent
 * (an earlier delete took it out). Throws the refusal of a delete that would
 * leave the file without a default agent, or invalid. Pure.
 */
export function rawWithoutAgent(manifest: ParsedManifest, slug: string): { raw: Table; removed: BotRemoved; promptFile: string | null } | null {
  const agents = manifest.raw.agents;
  if (!isTable(agents) || !Object.hasOwn(agents, slug)) return null;
  const triggers = extractTriggers(manifest).specs.filter((spec) => spec.agent === slug).map((spec) => spec.slug).sort();
  const { [slug]: block, ...rest } = agents;
  const raw: Table = { ...triggers.reduce(removeTriggerFromManifest, manifest).raw, agents: rest };
  if (raw.apps !== undefined) raw.apps = withoutAppGrouping(raw.apps, slug);
  const wasDefault = typeof raw.default_agent === 'string' && raw.default_agent.trim() === slug;
  if (wasDefault) {
    if (!projectBuiltinAgents(raw).my_kortix) {
      throw new AgentBotError(409, 'bot_is_default', 'This is the workspace default agent. Make another agent the default first.');
    }
    raw.default_agent = MY_KORTIX_AGENT_NAME;
  }
  const added = addedManifestErrors(manifest.raw, raw);
  if (added.length > 0) throw botInvalid(`The agent is still in use. ${added.map((issue) => `${issue.path}: ${issue.message}`).join('; ')}`);
  const promptFile = isTable(block) && typeof block.prompt_file === 'string' && block.prompt_file.trim() ? block.prompt_file : null;
  return { raw, removed: { triggers, wasDefault }, promptFile };
}

/** Handing the default to My Kortix runs every `default` session with its grant: the caller holds it, as `PUT default-agent` asks. */
async function assertMayMoveDefault(input: BotRemoval, before: ParsedManifest, after: ParsedManifest): Promise<void> {
  if (!input.mayWriteAgents) throw botForbidden('This is the workspace default agent. Only a person who may edit agents deletes it.');
  const grants = (manifest: ParsedManifest) => grantsByAgent({ ...extractAgents(manifest), builtinAgents: projectBuiltinAgents(manifest.raw) });
  await assertCallerGivesOnlyWhatItHolds(input.actor, input.project.projectId, grants(before), grants(after));
}

/** Take one agent out of `manifest`; null when it is gone already. Throws the refusal of this agent only. */
async function removeOne(input: BotRemoval, manifest: ParsedManifest): Promise<{ manifest: ParsedManifest; removed: BotRemoved; promptFile: string | null } | null> {
  const next = rawWithoutAgent(manifest, input.slug);
  if (!next) return null;
  if (next.removed.triggers.length > 0 && !input.mayRemoveTriggers) {
    throw new AgentBotError(
      403,
      'bot_triggers_need_delete',
      `Deleting this agent also deletes its triggers (${next.removed.triggers.join(', ')}). You need permission to delete triggers.`,
    );
  }
  const after = { ...manifest, raw: next.raw };
  if (next.removed.wasDefault) await assertMayMoveDefault(input, manifest, after);
  return { manifest: after, removed: next.removed, promptFile: next.promptFile };
}

/** Whether `path` is a file of the version `manifest` was read at. A file already gone is not removed again. */
async function fileExists(project: ProjectRow, manifest: ParsedManifest, path: string): Promise<boolean> {
  try {
    await (await configReaderAt(project, manifest.commit ?? project.defaultBranch, { gitAuth: 'eager' })).readFile(path);
    return true;
  } catch (error) {
    if (isRepoFileNotFoundError(error)) return false;
    throw error;
  }
}

type Outcome = { ok: true; removed: BotRemoved } | { ok: false; error: unknown };
const GONE: BotRemoved = { triggers: [], wasDefault: false };

/** One read, edit and save of kortix.yaml for every delete in `batch`. Throws `GitFileRevisionConflictError` when the file changed in between. */
async function removeBatchOnce(batch: readonly BotRemoval[]): Promise<Outcome[]> {
  const project = batch[batch.length - 1]!.project;
  const read = await manifestForEdit(project);
  let manifest = read;
  const outcomes: Outcome[] = [];
  const slugs: string[] = [];
  const prompts = new Set<string>();
  for (const input of batch) {
    try {
      // The agent scope of every write by name (`PUT /agents/:name/config`), on the manifest this save edits.
      const hidden = input.owner ? null : await hiddenResourcesForWrite({ actor: input.actor, projectId: project.projectId, row: project }, read);
      if (hidden?.agent(input.slug)) throw botNotFound();
      const next = await removeOne(input, manifest);
      outcomes.push({ ok: true, removed: next?.removed ?? GONE });
      if (!next) continue;
      manifest = next.manifest;
      slugs.push(input.slug);
      // A prompt file outside the caller's file scope stays: the caller may not remove it.
      if (next.promptFile && !(await botPromptScope(project, input.actor, read)())?.isDenied(next.promptFile)) prompts.add(next.promptFile);
    } catch (error) {
      outcomes.push({ ok: false, error });
    }
  }
  if (slugs.length === 0) return outcomes;

  const manifestPath = manifest.path || project.manifestPath || MANIFEST_FILENAME;
  const writes = manifestWrites(manifest, manifestPath);
  const named = configReferences(manifest.raw, manifest.imports?.files.map((file) => file.path) ?? []);
  const deletes = new Set(writes.deletes);
  for (const path of prompts) {
    if (!promptFileStillNeeded(path, named) && (await fileExists(project, read, path))) deletes.add(path);
  }
  await saveBotFiles(project, manifest, manifestPath, {
    ...writes,
    deletes: [...deletes],
    message: `chore: delete ${slugs.length === 1 ? 'agent' : 'agents'} ${slugs.join(', ')}`,
  });
  return outcomes;
}

interface Waiting {
  input: BotRemoval;
  resolve: (removed: BotRemoved) => void;
  reject: (error: unknown) => void;
}

// replica-local: the deletes this process has queued, per project. Another replica's saves are met by the revision retry.
const queues = new Map<string, Waiting[]>();

/** Save the queue of one project until it is empty: every delete that waits goes in the next save. */
async function drain(projectId: string, queue: Waiting[]): Promise<void> {
  while (queue.length > 0) {
    const batch = queue.splice(0);
    try {
      const outcomes = await retryRevisionConflict(() => removeBatchOnce(batch.map((entry) => entry.input)));
      batch.forEach((entry, i) => {
        const outcome = outcomes[i]!;
        if (outcome.ok) entry.resolve(outcome.removed);
        else entry.reject(outcome.error);
      });
    } catch (error) {
      const refused =
        error instanceof GitFileRevisionConflictError
          ? new AgentBotPassthroughError(409, { error: error.message })
          : error instanceof ManifestWriteRefusedError
            ? botInvalid(error.message)
            : error;
      if (refused === error) logger.warn('[agent-bots] agents not deleted', { project_id: projectId, count: batch.length, error: loggedError(error) });
      for (const entry of batch) entry.reject(refused);
    }
  }
  // Nothing awaits between the length check and this line, so no delete is left in a dropped queue.
  queues.delete(projectId);
}

/**
 * Remove the agent `slug` from kortix.yaml. The caller is authorized before.
 * An agent that is gone already resolves as removed, so a repeat is safe.
 * Throws {@link AgentBotError} (`bot_is_default`, `bot_triggers_need_delete`,
 * `bot_forbidden`, `bot_invalid`) or {@link AgentBotPassthroughError} for a
 * store refusal.
 */
export function removeBotBlock(input: BotRemoval): Promise<BotRemoved> {
  return new Promise((resolve, reject) => {
    const { projectId } = input.project;
    const waiting = { input, resolve, reject };
    const running = queues.get(projectId);
    if (running) {
      running.push(waiting);
      return;
    }
    const queue = [waiting];
    queues.set(projectId, queue);
    void drain(projectId, queue);
  });
}
