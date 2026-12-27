/**
 * The agent and pinned-session checks of the triggers a config change adds or
 * changes, asked of every writer of the config as the trigger routes ask a
 * person who writes a trigger (`triggerAgentRefusal`): the writer must be able
 * to run each such trigger's agent, and to open a session it pins.
 *
 * - A save (`saveConfigChange`) asks them of its writer through
 *   `applyConfigChange`'s `check`. A person's save they refuse answers 403
 *   `agent_not_accessible`. An agent session's change they refuse is held
 *   for a person, even when its agent may automerge: the write path holds a
 *   change whose caller check refused it (`needs_person`).
 * - The merge of a held change asks them of the merging person
 *   (`held-changes.ts` `triggerAgentCheck`).
 */
import type { ConfigChangeRefused } from '@kortix/api-contract';
import { PROJECT_ACTIONS } from '../../iam/actions';
import type { Actor } from '../../iam/actor';
import { extractAgents } from '../agents/parse';
import type { CompiledVersion } from '../config-volume/record';
import { parsedManifestFromFile, runtimeManifest } from '../manifest-io';
import { extractTriggers } from '../trigger-entry';
import { triggerAgentRefusal, type ConfigTriggers, type TriggerAgentRefusal, type TriggerCheckCaller } from './handler-agent';
import type { ProjectRow } from './serializers';
import { viewHistoryHides } from './workspace-git-access';

/** The triggers of a side that does not compile: none, so every trigger of the other side is new. */
export const NO_TRIGGERS: ConfigTriggers = { specs: [], defaultAgent: null };

/**
 * The triggers of config `compiled` and its `default_agent`, as the trigger
 * runtime and the session start read them (`runtimeManifest`); null when it
 * does not compile.
 */
export function triggersOf(compiled: CompiledVersion): ConfigTriggers | null {
  if (!compiled.valid || !compiled.manifest) return null;
  const applied = runtimeManifest(parsedManifestFromFile(compiled.manifest));
  return { specs: extractTriggers(applied).specs, defaultAgent: extractAgents(applied).defaultAgent ?? null };
}

/**
 * Whether a refusal may name its trigger and agent: the trigger is declared in
 * the root manifest or in a file the change writes, files the writer reads.
 * `readsRoot` false: the reader may not read the root manifest at its level
 * (view mode: a merging person, held-changes.ts; a writer, {@link triggerSaveCheck}),
 * so only a written file names it.
 */
export function refusalNamesTrigger(refusal: TriggerAgentRefusal, after: CompiledVersion, written: ReadonlySet<string>, readsRoot = true): boolean {
  const { path } = refusal.trigger;
  const declaredIn = path.slice(0, path.lastIndexOf('#triggers.'));
  return (readsRoot && declaredIn === after.manifest?.path) || written.has(declaredIn);
}

/** The sentence of a save's refusal: what the change does to which trigger, and why the writer may not. Never a pinned session's agent. */
function saveRefusalMessage(refusal: TriggerAgentRefusal, named: boolean): string {
  const verb = refusal.action === PROJECT_ACTIONS.PROJECT_TRIGGER_CREATE ? 'adds' : 'changes';
  const trigger = named ? `trigger "${refusal.trigger.slug}"` : 'a trigger';
  if (refusal.refused === 'session') {
    return `This change ${verb} ${trigger}, pinned to a session you may not open, or to one that no longer exists. Nothing was saved.`;
  }
  const why =
    refusal.refused === 'session_agent'
      ? 'pinned to a session whose agent you may not run'
      : named
        ? `which starts the ${refusal.agent} agent, which you may not run`
        : 'which starts an agent you may not run';
  return `This change ${verb} ${trigger}, ${why}. Nothing was saved. A person who may run that agent can make the change.`;
}

/**
 * `applyConfigChange`'s `check` for a save by `actor`: the trigger checks,
 * with the config of the version it saves on and the config it makes, asked
 * as the trigger routes ask `caller` (an agent session's own binding and the
 * person it acts for). A config that does not compile asks nothing (check 6
 * refuses it). `row` reads the workspace only when a trigger is asked. In
 * view mode a refusal names a trigger of the root manifest only to a writer
 * whose level reads it (`viewHistoryHides` with `levelOnly`: an agent
 * session reads by its grants alone); else "a trigger" and "an agent".
 */
export function triggerSaveCheck(actor: Actor, caller: TriggerCheckCaller, row: () => Promise<ProjectRow | null>, written: ReadonlySet<string>) {
  return async (before: CompiledVersion, after: CompiledVersion): Promise<ConfigChangeRefused | null> => {
    const next = triggersOf(after);
    if (!next) return null;
    const project = await row();
    if (!project) throw new Error('The workspace of a config save could not be read for its trigger checks');
    const refusal = await triggerAgentRefusal(actor, { row: project, userId: actor.userId }, triggersOf(before) ?? NO_TRIGGERS, next, caller);
    if (!refusal) return null;
    // In view mode the root manifest names the trigger only to a writer who reads it at its level (M1, A4.7); a written file they read.
    const hides = await viewHistoryHides(actor, project, false, true);
    const named = refusalNamesTrigger(refusal, after, written, !hides?.(after.manifest?.path ?? ''));
    return { status: 'refused', http_status: 403, code: 'agent_not_accessible', error: saveRefusalMessage(refusal, named), action: refusal.action };
  };
}
