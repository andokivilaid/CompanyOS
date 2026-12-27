/**
 * Pause all triggers (KRTX-1721): one switch per account stops every
 * automatic fire in every project of the account — schedules and reminders,
 * webhooks, app events and monitors. A manual fire still runs, as with a
 * project's own pause. A schedule slot missed while paused fires once on
 * resume, like downtime.
 *
 * `accounts.automations_paused_at` is the switch; `automations_paused_by` says
 * who flipped it. Pausing an already paused account keeps the first stamp.
 */
import { projectTriggerRuntime } from '@kortix/db';
import { type AnyColumn, and, eq, inArray, isNotNull, sql, type SQL } from 'drizzle-orm';
import { db, withDbTransaction } from '../shared/db';
import { accountsView, projectsView, updateAccountRowsReturning } from '../workspaces/rows';

export const ACCOUNT_AUTOMATIONS_PAUSED_REASON = 'account automations are paused';

/**
 * The 403 body an agent's session credential gets when it asks to resume
 * triggers (the account switch or a project's). Only a person lifts a pause:
 * a prompt-injected agent must not defeat the kill-switch. Pausing stays open
 * to an agent: it only stops fires.
 */
export const AGENT_RESUME_REFUSAL = {
  error: 'Only a person can resume triggers. Tell the person: they can resume them on the Triggers page or in workspace settings.',
  code: 'resume_person_only',
} as const;

/**
 * Take back every "Run just this one" in `scope`: an exemption never outlives
 * the pause it was granted under. Called in the transaction that turns a pause
 * on, so the next pause holds every trigger again. Returns the rows cleared.
 */
export async function clearTriggerPauseExemptions(scope: { accountId: string } | { projectId: string }): Promise<number> {
  const projectIds =
    'projectId' in scope
      ? [scope.projectId]
      : db.select({ projectId: projectsView.projectId }).from(projectsView).where(eq(projectsView.accountId, scope.accountId));
  const cleared = await db
    .update(projectTriggerRuntime)
    .set({ pauseExemptAt: null, pauseExemptBy: null })
    .where(and(isNotNull(projectTriggerRuntime.pauseExemptAt), inArray(projectTriggerRuntime.projectId, projectIds)))
    .returning({ slug: projectTriggerRuntime.slug });
  return cleared.length;
}

export interface AccountAutomationPause {
  pausedAt: Date;
  pausedBy: string | null;
}

export async function readAccountAutomationPause(accountId: string): Promise<AccountAutomationPause | null> {
  const [row] = await db
    .select({ pausedAt: accountsView.automationsPausedAt, pausedBy: accountsView.automationsPausedBy })
    .from(accountsView)
    .where(eq(accountsView.accountId, accountId))
    .limit(1);
  return row?.pausedAt ? { pausedAt: row.pausedAt, pausedBy: row.pausedBy } : null;
}

/**
 * Pause or resume; returns the pause now in effect (null = running). Turning
 * the pause on clears every exemption of the account's projects in the same
 * transaction; pausing an account that is already paused keeps them.
 */
export async function setAccountAutomationsPaused(input: {
  accountId: string;
  paused: boolean;
  userId: string;
}): Promise<AccountAutomationPause | null> {
  return withDbTransaction(async () => {
    const byId = eq(accountsView.accountId, input.accountId);
    const [before] = await db.select({ pausedAt: accountsView.automationsPausedAt }).from(accountsView).where(byId).for('update');
    const [row] = await updateAccountRowsReturning(
      byId,
      input.paused
        ? {
            automationsPausedAt: sql`coalesce(${accountsView.automationsPausedAt}, now())`,
            automationsPausedBy: sql`case when ${accountsView.automationsPausedAt} is null then ${input.userId}::uuid else ${accountsView.automationsPausedBy} end`,
          }
        : { automationsPausedAt: null, automationsPausedBy: null },
    );
    if (input.paused && before && before.pausedAt === null) await clearTriggerPauseExemptions({ accountId: input.accountId });
    return row?.automationsPausedAt ? { pausedAt: row.automationsPausedAt, pausedBy: row.automationsPausedBy } : null;
  });
}

/** For a claim query: true while the account behind `accountId` lets automations run. */
export function accountAutomationsRunSql(accountId: AnyColumn): SQL {
  return sql`not exists (select 1 from ${accountsView} where ${accountsView.accountId} = ${accountId} and ${accountsView.automationsPausedAt} is not null)`;
}
