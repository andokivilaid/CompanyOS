/**
 * The request half of `trigger-scheduling-state.ts`: reads both pause
 * switches and the caller's rights, then builds the state a response carries.
 */
import type { Context } from 'hono';
import type { projectTriggerRuntime } from '@kortix/db';
import { readAccountAutomationPause } from '../../accounts/automation-pause';
import { PROJECT_ACTIONS } from '../../iam';
import { ACCOUNT_ACTIONS } from '../../iam/actions';
import { actorOf } from '../../iam/actor';
import { isProjectSessionPrincipal } from '../../iam/agent-scope';
import { authorize } from '../../iam/authorize';
import { projectCapabilityAllowed } from './http-project-access';
import { triggersPausedForProject } from './trigger-scheduler-state';
import {
  schedulingStateOf,
  workspaceSchedulingStateOf,
  type SchedulingFacts,
  type SchedulingState,
  type WorkspaceSchedulingState,
} from './trigger-scheduling-state';

type RuntimeRow = typeof projectTriggerRuntime.$inferSelect;

interface LoadedProject {
  userId: string;
  row: { accountId: string; projectId: string; metadata: unknown };
}

/** Both switches and the caller's rights. An agent's credential reads no rights: it is never asked. */
export async function readSchedulingFacts(c: Context, loaded: LoadedProject): Promise<SchedulingFacts> {
  const { accountId, projectId, metadata } = loaded.row;
  const agent = isProjectSessionPrincipal(c);
  const [accountPause, mayWriteAccount, mayUpdateProjectTriggers] = await Promise.all([
    readAccountAutomationPause(accountId),
    agent ? false : actorOf(c, accountId).then(async (actor) => (await authorize(actor, ACCOUNT_ACTIONS.ACCOUNT_WRITE)).allowed),
    agent ? false : projectCapabilityAllowed(c, loaded.userId, accountId, projectId, PROJECT_ACTIONS.PROJECT_TRIGGER_UPDATE),
  ]);
  return {
    accountPaused: accountPause !== null,
    projectPaused: triggersPausedForProject(metadata),
    agent,
    mayWriteAccount,
    mayUpdateProjectTriggers,
  };
}

export async function workspaceSchedulingState(c: Context, loaded: LoadedProject): Promise<WorkspaceSchedulingState> {
  return workspaceSchedulingStateOf(await readSchedulingFacts(c, loaded));
}

/**
 * The state of one runtime row. `target` says which gate the caller already
 * passed for it: a session-target row (a loop) takes the session's gate, which
 * the route ran; an agent-target row takes `project.trigger.update`.
 */
export function rowSchedulingState(facts: SchedulingFacts, row: RuntimeRow, target: 'session' | 'agent'): SchedulingState {
  return schedulingStateOf(facts, {
    exempt: row.pauseExemptAt != null,
    schedule: row.triggerType === 'cron',
    mayUpdateRow: target === 'session' || facts.mayUpdateProjectTriggers,
  });
}

export async function triggerSchedulingState(
  c: Context,
  loaded: LoadedProject,
  row: RuntimeRow,
  target: 'session' | 'agent',
): Promise<SchedulingState> {
  return rowSchedulingState(await readSchedulingFacts(c, loaded), row, target);
}
