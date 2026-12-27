// Paused scheduling: whether a schedule fires on its own while the workspace
// pauses its triggers, and the three things a person can do about it.
//
// Two switches stop every automatic fire. The account's Pause all triggers
// (`account_paused`, lifted with `account.write`) and the project's own pause
// (`project_paused`, the Triggers page switch, lifted with
// `project.trigger.update`). Clients name both "this workspace". A schedule a
// person exempted ("Run just this one") fires through both, until it is
// removed or a pause is turned on again. An agent's session credential never
// resumes and never exempts.

import { backendApi } from '../../http/api-client';
import { unwrap } from './shared';

/**
 * One trigger's scheduling state, as `POST …/reminders`, `POST
 * …/triggers/runtime`, their single-row `GET` and their `PATCH` return it
 * under `scheduling`. The `can_*` fields are the caller's.
 */
export interface SchedulingState {
  /** True when the trigger will NOT fire on its own: a switch is on and it is not exempt. */
  paused: boolean;
  /** The account's Pause all triggers is on. */
  account_paused: boolean;
  /** The project's own pause (the Triggers page switch) is on. */
  project_paused: boolean;
  /** A person let this trigger run while paused. Kept until it is removed or a pause is turned on again. */
  exempt: boolean;
  /** The caller may turn the account switch off (`account.write`). */
  can_resume_account: boolean;
  /** The caller may turn the project switch off (`project.trigger.update`). */
  can_resume_project: boolean;
  /** The caller may let this trigger run while paused: a person with the right for each switch that is on; schedules only. */
  can_exempt: boolean;
}

/** The workspace's scheduling state (`getSchedulingState`): no trigger, so no `exempt`. */
export type WorkspaceSchedulingState = Omit<SchedulingState, 'exempt'>;

/**
 * A runtime row a tool call armed: a session reminder (`reminder.<hex>`) or a runtime
 * trigger (`trigger.<hex>`). `sessionId` is the session a reminder wakes, when known.
 */
export interface ScheduledTriggerRef {
  kind: 'reminder' | 'runtime';
  id: string;
  sessionId?: string;
}

/** What `setTriggerPauseExempt` answers: the row's id, its flag, and its state after the change. */
export interface PauseExemptResult {
  id: string;
  pause_exempt: boolean;
  scheduling: SchedulingState;
}

/** Both switches and the caller's rights: `GET /workspaces/:id/triggers/scheduling-state`. */
export async function getSchedulingState(projectId: string) {
  return unwrap(await backendApi.get<WorkspaceSchedulingState>(`/workspaces/${projectId}/triggers/scheduling-state`));
}

/**
 * Turn off the switches named `true` — the account's Pause all triggers
 * (`PATCH /workspaces/:id/automations`) and the project's pause (`PATCH
 * /workspaces/:id/triggers/activation`) — then read the state back. A slot
 * missed while paused fires once. Needs `account.write` and
 * `project.trigger.update` respectively.
 */
export async function resumeScheduling(projectId: string, switches: { account: boolean; project: boolean }) {
  if (switches.account) {
    unwrap(await backendApi.patch(`/workspaces/${projectId}/automations`, { paused: false }, { showErrors: false }));
  }
  if (switches.project) {
    unwrap(await backendApi.patch(`/workspaces/${projectId}/triggers/activation`, { paused: false }, { showErrors: false }));
  }
  return getSchedulingState(projectId);
}

/**
 * Let one schedule fire while the workspace pauses its triggers ("Run just
 * this one"), or take that back. A reminder with a known session goes through its
 * session's route; any other row through the runtime trigger route. A person
 * only: an agent's credential gets 403, and so does a person without the right
 * for each switch that is on.
 */
export async function setTriggerPauseExempt(projectId: string, ref: ScheduledTriggerRef, exempt: boolean) {
  const id = encodeURIComponent(ref.id);
  const path =
    ref.kind === 'reminder' && ref.sessionId
      ? `/workspaces/${projectId}/sessions/${encodeURIComponent(ref.sessionId)}/reminders/${id}`
      : `/workspaces/${projectId}/triggers/runtime/${id}`;
  return unwrap(await backendApi.patch<PauseExemptResult>(path, { pause_exempt: exempt }, { showErrors: false }));
}
