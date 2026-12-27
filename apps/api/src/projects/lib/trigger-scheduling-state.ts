/**
 * Scheduling state: whether a schedule will fire on its own right now, and
 * what the caller may do about it.
 *
 * Two switches stop every automatic fire. The account's Pause all triggers
 * (`accounts.automations_paused_at`, lifted with `account.write`) and the
 * project's own pause (`projects.metadata.triggers_paused`, lifted with
 * `project.trigger.update`). A schedule row with `pause_exempt_at` set ("Run
 * just this one") fires through both. The UI names both "this workspace"; the
 * state reports each switch so a client can resume the ones that are on.
 *
 * An exemption is a partial resume, so it never costs less than one: setting
 * it takes the row's own update right plus the right that lifts EACH pause in
 * effect. An agent's session credential never resumes and never exempts: a
 * prompt-injected agent must not defeat the kill-switch.
 */
import type { SchedulingState, WorkspaceSchedulingState } from '@kortix/api-contract';

export type { SchedulingState, WorkspaceSchedulingState };

/** What the state is computed from: the switches, the row, and the caller's rights. */
export interface SchedulingFacts {
  accountPaused: boolean;
  projectPaused: boolean;
  /** The caller is an agent's session credential. */
  agent: boolean;
  /** The caller holds `account.write` on the project's account. */
  mayWriteAccount: boolean;
  /** The caller holds `project.trigger.update` on the project. */
  mayUpdateProjectTriggers: boolean;
}

/** Why a person may not set an exemption now, or null when they may. Agents are refused before this. */
export function pauseExemptRefusal(facts: SchedulingFacts): string | null {
  if (facts.accountPaused && !facts.mayWriteAccount) {
    return 'Only someone who can resume all triggers in this workspace (account.write) can let this one run while they are paused.';
  }
  if (facts.projectPaused && !facts.mayUpdateProjectTriggers) {
    return 'Only someone who can resume this workspace\'s triggers (project.trigger.update) can let this one run while they are paused.';
  }
  return null;
}

/** The project-level state: no row, so no `exempt`. */
export function workspaceSchedulingStateOf(facts: SchedulingFacts): WorkspaceSchedulingState {
  const person = !facts.agent;
  return {
    paused: facts.accountPaused || facts.projectPaused,
    account_paused: facts.accountPaused,
    project_paused: facts.projectPaused,
    can_resume_account: person && facts.mayWriteAccount,
    can_resume_project: person && facts.mayUpdateProjectTriggers,
    can_exempt: person && pauseExemptRefusal(facts) === null,
  };
}

/**
 * One trigger's state. `paused` is true only when it will not fire on its own:
 * a switch is on and the row is not exempt. Only a schedule can be exempted
 * (v1: reminders and cron/once runtime triggers), so `can_exempt` is false for
 * any other source.
 */
export function schedulingStateOf(
  facts: SchedulingFacts,
  row: { exempt: boolean; schedule: boolean; mayUpdateRow: boolean },
): SchedulingState {
  const workspace = workspaceSchedulingStateOf(facts);
  return {
    ...workspace,
    paused: workspace.paused && !row.exempt,
    exempt: row.exempt,
    can_exempt: workspace.can_exempt && row.schedule && row.mayUpdateRow,
  };
}
