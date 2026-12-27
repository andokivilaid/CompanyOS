/**
 * "Run just this one" (trigger pause UX): the scheduling state a create or
 * read answers with, who may set a pause exemption, and that an exempt
 * schedule is not paused. The claim SQL is proven against PostgreSQL in
 * integration-account-automation-pause.test.ts.
 */
import { describe, expect, test } from 'bun:test';

import { automaticFirePauseReason, PROJECT_TRIGGERS_PAUSED_REASON } from '../projects/lib/trigger-scheduler-state';
import { pauseExemptRefusal, schedulingStateOf, workspaceSchedulingStateOf, type SchedulingFacts } from '../projects/lib/trigger-scheduling-state';
import { runtimePatchBody } from '../projects/routes/session-reminders';

const owner: SchedulingFacts = { accountPaused: true, projectPaused: true, agent: false, mayWriteAccount: true, mayUpdateProjectTriggers: true };
const schedule = { exempt: false, schedule: true, mayUpdateRow: true };

describe('automaticFirePauseReason with an exemption', () => {
  test('a paused project stops a fire unless the trigger is exempt', async () => {
    const project = { accountId: crypto.randomUUID(), metadata: { triggers_paused: true } };
    expect(await automaticFirePauseReason(project)).toBe(PROJECT_TRIGGERS_PAUSED_REASON);
    expect(await automaticFirePauseReason(project, { exempt: async () => false })).toBe(PROJECT_TRIGGERS_PAUSED_REASON);
    expect(await automaticFirePauseReason(project, { exempt: async () => true })).toBeNull();
  });
});

describe('schedulingStateOf', () => {
  test('a schedule under both switches is paused; the owner may resume both and exempt it', () => {
    expect(schedulingStateOf(owner, schedule)).toEqual({
      paused: true,
      account_paused: true,
      project_paused: true,
      exempt: false,
      can_resume_account: true,
      can_resume_project: true,
      can_exempt: true,
    });
  });

  test('an exempt schedule is not paused, and both switches still read on', () => {
    const state = schedulingStateOf(owner, { ...schedule, exempt: true });
    expect(state).toMatchObject({ paused: false, exempt: true, account_paused: true, project_paused: true });
  });

  test('nothing paused: not paused', () => {
    const state = schedulingStateOf({ ...owner, accountPaused: false, projectPaused: false }, schedule);
    expect(state).toMatchObject({ paused: false, account_paused: false, project_paused: false });
  });

  test("an agent's credential reads every right as false", () => {
    const state = schedulingStateOf({ ...owner, agent: true }, schedule);
    expect(state).toMatchObject({ paused: true, can_resume_account: false, can_resume_project: false, can_exempt: false });
  });

  test('exempting needs the right for each switch that is on', () => {
    const member = { ...owner, mayWriteAccount: false, mayUpdateProjectTriggers: false };
    expect(schedulingStateOf(member, schedule).can_exempt).toBe(false);
    // Only the project is paused: project.trigger.update alone is enough.
    expect(schedulingStateOf({ ...member, accountPaused: false, mayUpdateProjectTriggers: true }, schedule).can_exempt).toBe(true);
    // The account is paused too: account.write is also needed.
    expect(schedulingStateOf({ ...member, mayUpdateProjectTriggers: true }, schedule).can_exempt).toBe(false);
  });

  test('only a schedule, and only one the caller may update, can be exempted', () => {
    expect(schedulingStateOf(owner, { ...schedule, schedule: false }).can_exempt).toBe(false);
    expect(schedulingStateOf(owner, { ...schedule, mayUpdateRow: false }).can_exempt).toBe(false);
  });

  test('the workspace state has no `exempt`', () => {
    expect(workspaceSchedulingStateOf(owner)).not.toHaveProperty('exempt');
    expect(workspaceSchedulingStateOf({ ...owner, projectPaused: false }).paused).toBe(true);
  });
});

describe('pauseExemptRefusal', () => {
  test('names the missing right, account first', () => {
    expect(pauseExemptRefusal(owner)).toBeNull();
    expect(pauseExemptRefusal({ ...owner, mayWriteAccount: false })).toContain('account.write');
    expect(pauseExemptRefusal({ ...owner, mayUpdateProjectTriggers: false })).toContain('project.trigger.update');
    expect(pauseExemptRefusal({ ...owner, accountPaused: false, projectPaused: false, mayWriteAccount: false, mayUpdateProjectTriggers: false })).toBeNull();
  });
});

describe('runtimePatchBody', () => {
  test('exactly one of enabled and pause_exempt', () => {
    expect(runtimePatchBody({ enabled: true })).toEqual({ enabled: true });
    expect(runtimePatchBody({ pause_exempt: false })).toEqual({ pause_exempt: false });
    expect(runtimePatchBody({ enabled: true, pause_exempt: true })).toHaveProperty('error');
    expect(runtimePatchBody({})).toHaveProperty('error');
    expect(runtimePatchBody({ pause_exempt: 'yes' })).toHaveProperty('error');
  });
});
