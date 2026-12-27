/**
 * Integration test (real local DB): scheduled and immediate account deletion
 * run ONE routine (data, then the auth user), claim each request atomically,
 * keep a failed run retryable, and the auth-user-delete trigger hands orphan
 * accounts to that routine instead of deleting them itself.
 *
 * Stripe and the Supabase auth admin API are the only fakes; everything else
 * (rows, FK cascade, trigger, claim SQL) is the real schema.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import { PgClient } from '../../__tests__/helpers/pg-client';
import {
  accountDeletionRequests,
  accountMembers,
  accounts,
  creditAccounts,
  gatewayRequestLogs,
  projectSessions,
  projects,
  sessionSandboxes,
} from '@kortix/db';
import { insertIntoView } from '../../__tests__/helpers/compat-views';

const stripeCancel = mock(async (_id: string) => ({}));
const deleteUser = mock(async (_id: string): Promise<{ error: null | { status: number } }> => ({ error: null }));

const realStripe = await import('../../shared/stripe');
const realSupabase = await import('../../shared/supabase');
mock.module('../../shared/stripe', () => ({ ...realStripe, getStripe: () => ({ subscriptions: { cancel: stripeCancel } }) }));
mock.module('../../shared/supabase', () => ({
  ...realSupabase,
  // Session files: an empty bucket (account erasure lists each project).
  getSupabase: () => ({ auth: { admin: { deleteUser } }, storage: { from: () => ({ list: async () => ({ data: [], error: null }), remove: async () => ({ error: null }) }) } }),
}));

const { db } = await import('../../shared/db');
const { processScheduledDeletions, deleteAccountImmediately, deleteLoginWithoutAccount } = await import('./account-deletion');
const { claimDeletionRequest } = await import('../repositories/account-deletion');
const { config } = await import('../../config');
const { SWEEP_BATCH_SIZE } = await import('./account-deletion');

const superuser = new PgClient({ connectionString: process.env.TEST_DATABASE_SUPERUSER_URL });
const past = () => new Date(Date.now() - 60_000).toISOString();

/**
 * A requester and the account they asked to delete. By default the account is
 * their legacy personal account, whose id is the user id (sign-up created one
 * until Workspaces D3).
 * `team` seeds an account with its own id; `requester` files the request as
 * someone who is not a member at all.
 */
async function seed(opts: { logs?: number; subscription?: boolean; team?: boolean; requester?: string; scheduledFor?: string; reason?: string } = {}) {
  const userId = crypto.randomUUID();
  const accountId = opts.team ? crypto.randomUUID() : userId;
  await db.insert(accounts).values({ accountId, name: 'deletion-test' });
  await db.insert(projects).values({
    projectId: crypto.randomUUID(),
    accountId,
    name: 'p1',
    repoUrl: 'https://example.com/p1.git',
  });
  await db.insert(creditAccounts).values({
    accountId,
    balance: '5',
    ...(opts.subscription === false ? {} : { stripeSubscriptionId: `sub_${accountId}` }),
  });
  await insertIntoView(db, accountMembers, [{ userId, accountId, accountRole: 'owner' }]);
  if (opts.logs) {
    await db.execute(sql`
      INSERT INTO kortix.gateway_request_logs
        (request_id, account_id, requested_model, resolved_model, provider, status, ok)
      SELECT 'r' || g, ${accountId}::uuid, 'm', 'm', 'p', 200, true FROM generate_series(1, ${opts.logs}) g`);
  }
  const [request] = await db
    .insert(accountDeletionRequests)
    .values({ accountId, userId: opts.requester ?? userId, scheduledFor: opts.scheduledFor ?? past(), status: 'pending', reason: opts.reason })
    .returning();
  return { accountId, userId, requestId: request!.id };
}

/** A user's personal account with one running session. */
async function seedRunningPersonalAccount() {
  const userId = crypto.randomUUID();
  const projectId = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  await db.insert(accounts).values({ accountId: userId, name: 'bystander' });
  await insertIntoView(db, accountMembers, [{ userId, accountId: userId, accountRole: 'owner' }]);
  await db.insert(projects).values({ projectId, accountId: userId, name: 'p1', repoUrl: 'https://example.com/b.git' });
  await db.insert(projectSessions).values({
    sessionId,
    projectId,
    accountId: userId,
    branchName: `session/${sessionId}`,
    createdBy: userId,
    status: 'running',
  });
  return { userId, sessionId };
}
const sessionStatus = async (id: string) =>
  (await db.select().from(projectSessions).where(eq(projectSessions.sessionId, id)))[0]?.status;

const accountExists = async (id: string) =>
  (await db.select().from(accounts).where(eq(accounts.accountId, id))).length === 1;
const requestStatus = async (id: string) =>
  (await db.select().from(accountDeletionRequests).where(eq(accountDeletionRequests.id, id)))[0]?.status;
const logCount = async (id: string) =>
  (await db.select().from(gatewayRequestLogs).where(eq(gatewayRequestLogs.accountId, id))).length;

beforeAll(async () => {
  await superuser.connect();
});
afterAll(async () => {
  await superuser.end();
});
beforeEach(() => {
  stripeCancel.mockClear();
  deleteUser.mockClear();
  stripeCancel.mockImplementation(async () => ({}));
  deleteUser.mockImplementation(async () => ({ error: null }));
});

describe('scheduled deletion', () => {
  for (const reason of ['workspace_deleted', 'workspace_deleted:subscription_cancelled']) {
    test(`${reason}: a personal workspace is erased without deleting its login`, async () => {
      const { accountId, requestId } = await seed({ reason, subscription: false });
      const { getAccountDeletionStatus } = await import('./account-deletion');
      expect((await getAccountDeletionStatus(accountId)).has_pending_deletion).toBe(false);
      const result = await processScheduledDeletions();
      expect(result.errors).toEqual([]);
      expect(await accountExists(accountId)).toBe(false);
      expect(await requestStatus(requestId)).toBe('completed');
      expect(deleteUser).not.toHaveBeenCalled();
    });
  }

  test('deletes data across chunk boundaries, then the auth user, and keeps the receipt', async () => {
    const { accountId, userId, requestId } = await seed({ logs: 5_001 });
    expect(await logCount(accountId)).toBe(5_001);

    const result = await processScheduledDeletions();

    expect(result.errors).toEqual([]);
    expect(await accountExists(accountId)).toBe(false);
    expect(await logCount(accountId)).toBe(0);
    expect(stripeCancel).toHaveBeenCalledWith(`sub_${accountId}`);
    expect(deleteUser).toHaveBeenCalledWith(userId);
    expect(await requestStatus(requestId)).toBe('completed');
    const [credit] = await db.select().from(creditAccounts).where(eq(creditAccounts.accountId, accountId));
    expect(credit?.paymentStatus).toBe('deleted');
  });

  test('an account whose session box has an established identity is deleted', async () => {
    // kortix.guard_session_sandbox_identity() refuses to delete a session_sandboxes
    // row that has an external_id unless its session is soft-deleted. The parked
    // box is on the removed Daytona: no provider client can remove it, so the
    // erasure logs it and goes on without a provider call.
    const { accountId, requestId } = await seed();
    const [project] = await db.select().from(projects).where(eq(projects.accountId, accountId));
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({
      sessionId,
      projectId: project!.projectId,
      accountId,
      branchName: `session/${sessionId}`,
      createdBy: accountId,
      status: 'stopped',
    });
    await db.insert(sessionSandboxes).values({
      sandboxId: crypto.randomUUID(),
      sessionId,
      accountId,
      projectId: project!.projectId,
      provider: 'daytona',
      externalId: `ext-${sessionId}`,
      status: 'stopped',
    });

    const result = await processScheduledDeletions();

    expect(result.errors).toEqual([]);
    expect(await accountExists(accountId)).toBe(false);
    expect(await requestStatus(requestId)).toBe('completed');
  });

  test('a failed Stripe cancel leaves the account intact and the request retryable', async () => {
    const { accountId, requestId } = await seed();
    stripeCancel.mockImplementationOnce(async () => {
      throw new Error('stripe down');
    });

    const first = await processScheduledDeletions();
    expect(first.errors.length).toBe(1);
    expect(await accountExists(accountId)).toBe(true);
    expect(deleteUser).not.toHaveBeenCalled();
    expect(await requestStatus(requestId)).toBe('pending');

    const second = await processScheduledDeletions();
    expect(second.errors).toEqual([]);
    expect(await accountExists(accountId)).toBe(false);
    expect(await requestStatus(requestId)).toBe('completed');
  });

  test('a failed auth user delete leaves the request retryable; the retry completes it', async () => {
    const { accountId, requestId } = await seed();
    deleteUser.mockImplementationOnce(async () => ({ error: { status: 500 } }));

    await processScheduledDeletions();
    expect(await requestStatus(requestId)).toBe('pending');

    await processScheduledDeletions();
    expect(await accountExists(accountId)).toBe(false);
    expect(await requestStatus(requestId)).toBe('completed');
  });

  test('two concurrent workers run the irreversible steps once', async () => {
    const { accountId, requestId } = await seed();

    await Promise.all([processScheduledDeletions(), processScheduledDeletions()]);

    expect(stripeCancel).toHaveBeenCalledTimes(1);
    expect(deleteUser).toHaveBeenCalledTimes(1);
    expect(await accountExists(accountId)).toBe(false);
    expect(await requestStatus(requestId)).toBe('completed');
  });

  test('a request cancelled after the batch was loaded is not claimed', async () => {
    const { requestId } = await seed();
    await db.update(accountDeletionRequests).set({ status: 'cancelled' }).where(eq(accountDeletionRequests.id, requestId));

    expect(await claimDeletionRequest(requestId)).toBeNull();
  });

  test('a stale processing claim is reclaimed; a fresh one is not', async () => {
    const { requestId } = await seed();
    await db
      .update(accountDeletionRequests)
      .set({ status: 'processing', processingStartedAt: sql`now()` })
      .where(eq(accountDeletionRequests.id, requestId));
    expect(await claimDeletionRequest(requestId)).toBeNull();

    await db
      .update(accountDeletionRequests)
      .set({ processingStartedAt: sql`now() - interval '2 hours'` })
      .where(eq(accountDeletionRequests.id, requestId));
    expect((await claimDeletionRequest(requestId))?.status).toBe('processing');
  });
});

describe('whose login goes', () => {
  // Deleting a team account is not deleting the person: the owner keeps their
  // login and the sessions of their other accounts.
  test('a team account is deleted; its owner keeps their login and other accounts', async () => {
    const owner = await seedRunningPersonalAccount();
    const { accountId, requestId } = await seed({ team: true, requester: owner.userId });
    await insertIntoView(db, accountMembers, [{ userId: owner.userId, accountId, accountRole: 'owner' }]);

    const result = await processScheduledDeletions();

    expect(result.errors).toEqual([]);
    expect(await accountExists(accountId)).toBe(false);
    expect(deleteUser).not.toHaveBeenCalled();
    expect(await accountExists(owner.userId)).toBe(true);
    expect(await sessionStatus(owner.sessionId)).toBe('running');
    expect(await requestStatus(requestId)).toBe('completed');
  });

  // A request an operator filed while acting as the customer names the
  // operator as its requester. It deletes the customer's account and never
  // the operator's login or sessions.
  test("a request filed by a non-member never deletes the requester's login or sessions", async () => {
    const operator = await seedRunningPersonalAccount();
    const { accountId, requestId } = await seed({ requester: operator.userId });

    const result = await processScheduledDeletions();

    expect(result.errors).toEqual([]);
    expect(await accountExists(accountId)).toBe(false);
    expect(deleteUser).not.toHaveBeenCalled();
    expect(await accountExists(operator.userId)).toBe(true);
    expect(await sessionStatus(operator.sessionId)).toBe('running');
    expect(await requestStatus(requestId)).toBe('completed');
  });
});

describe('immediate deletion', () => {
  test('runs the same routine: data, then the auth user', async () => {
    const { accountId, userId, requestId } = await seed({ logs: 3 });

    await deleteAccountImmediately(accountId, userId);

    expect(await accountExists(accountId)).toBe(false);
    expect(deleteUser).toHaveBeenCalledWith(userId);
    expect(stripeCancel).toHaveBeenCalledTimes(1);
    expect(await requestStatus(requestId)).toBe('completed');
  });
});

describe('a person with no workspace', () => {
  test('deletes only their login; no account exists to delete', async () => {
    const userId = crypto.randomUUID();
    const result = await deleteLoginWithoutAccount(userId);
    expect(result.success).toBe(true);
    expect(deleteUser).toHaveBeenCalledWith(userId);
    expect(stripeCancel).not.toHaveBeenCalled();
    expect(await accountExists(userId)).toBe(false);
  });

  test('a retry after the auth user is gone succeeds', async () => {
    deleteUser.mockImplementation(async () => ({ error: { status: 404 } }));
    expect((await deleteLoginWithoutAccount(crypto.randomUUID())).success).toBe(true);
  });
});

describe('auth-user-delete trigger', () => {
  test('reclaims a personal scaffold even when bootstrap never created its membership', async () => {
    const userId = crypto.randomUUID();
    await superuser.query('insert into auth.users (id) values ($1)', [userId]);
    await db.insert(accounts).values({ accountId: userId, name: 'incomplete-bootstrap' });
    await db.insert(creditAccounts).values({ accountId: userId, balance: '0' });
    await db.insert(projects).values({
      projectId: crypto.randomUUID(), accountId: userId, name: 'scaffold-project',
      repoUrl: 'https://example.test/scaffold.git',
    });

    await superuser.query('delete from auth.users where id = $1', [userId]);

    const [request] = await db.select().from(accountDeletionRequests)
      .where(eq(accountDeletionRequests.accountId, userId));
    expect(request?.status).toBe('pending');
    deleteUser.mockImplementation(async () => ({ error: { status: 404 } }));
    expect((await processScheduledDeletions()).errors).toEqual([]);
    expect(await accountExists(userId)).toBe(false);
    expect(await db.select().from(projects).where(eq(projects.accountId, userId))).toHaveLength(0);
    expect(await requestStatus(request.id)).toBe('completed');
    const [credit] = await db.select().from(creditAccounts).where(eq(creditAccounts.accountId, userId));
    expect(credit?.paymentStatus).toBe('deleted');
  });

  test('schedules the orphan account for the sweep instead of deleting it', async () => {
    const userId = crypto.randomUUID();
    const accountId = userId;
    await superuser.query(`insert into auth.users (id, email) values ($1, $2)`, [userId, `${userId}@example.test`]);
    await db.insert(accounts).values({ accountId, name: 'orphan' });
    await db.insert(creditAccounts).values({ accountId, balance: '0' });
    await insertIntoView(db, accountMembers, [{ userId, accountId, accountRole: 'owner' }]);

    await superuser.query(`delete from auth.users where id = $1`, [userId]);

    expect(await accountExists(accountId)).toBe(true);
    const [request] = await db.select().from(accountDeletionRequests).where(eq(accountDeletionRequests.accountId, accountId));
    expect(request?.status).toBe('pending');
    // Due now, not after a grace period. The trigger stamps the database's
    // now(), and the Docker VM clock can run tens of ms ahead of this process.
    const { rows: [clock] } = await superuser.query('select now() as now');
    expect(new Date(request!.scheduledFor).getTime()).toBeLessThanOrEqual(new Date(clock.now).getTime());

    // The auth user is already gone: the sweep treats "user not found" as done.
    deleteUser.mockImplementation(async () => ({ error: { status: 404 } }));
    const result = await processScheduledDeletions();
    expect(result.errors).toEqual([]);
    expect(await accountExists(accountId)).toBe(false);
    expect(await requestStatus(request!.id)).toBe('completed');
  });
});

describe('sweep guard', () => {
  test('one tick takes at most SWEEP_BATCH_SIZE requests, oldest first', async () => {
    // Drain earlier tests' due rows so the batch below is the only one.
    await db.execute(sql`UPDATE kortix.account_deletion_requests SET status = 'cancelled' WHERE status = 'pending'`);
    const total = SWEEP_BATCH_SIZE + 2;
    const seeded = [];
    for (let i = 0; i < total; i++) {
      // i = 0 is the oldest; all stay inside the overdue window.
      seeded.push(await seed({ subscription: false, scheduledFor: new Date(Date.now() - (total - i) * 60_000 - 60_000).toISOString() }));
    }

    const result = await processScheduledDeletions();

    expect(result.processed).toBe(SWEEP_BATCH_SIZE);
    for (const [i, row] of seeded.entries()) {
      expect(await requestStatus(row.requestId)).toBe(i < SWEEP_BATCH_SIZE ? 'completed' : 'pending');
    }
    // The next tick takes the rest.
    expect((await processScheduledDeletions()).processed).toBe(2);
  }, 60_000);

  test('ACCOUNT_DELETION_SWEEP_PAUSED skips the scheduled sweep; immediate deletion still runs', async () => {
    const scheduled = await seed();
    const immediate = await seed();
    (config as { ACCOUNT_DELETION_SWEEP_PAUSED: boolean }).ACCOUNT_DELETION_SWEEP_PAUSED = true;
    try {
      expect(await processScheduledDeletions()).toEqual({ processed: 0, errors: [] });
      expect(await requestStatus(scheduled.requestId)).toBe('pending');
      expect(await accountExists(scheduled.accountId)).toBe(true);
      expect(stripeCancel).not.toHaveBeenCalled();

      await deleteAccountImmediately(immediate.accountId, immediate.userId);
      expect(await accountExists(immediate.accountId)).toBe(false);
    } finally {
      (config as { ACCOUNT_DELETION_SWEEP_PAUSED: boolean }).ACCOUNT_DELETION_SWEEP_PAUSED = false;
    }
    expect((await processScheduledDeletions()).processed).toBeGreaterThanOrEqual(1);
    expect(await requestStatus(scheduled.requestId)).toBe('completed');
  });
});

describe('foreign keys into the auth user', () => {
  // No environment has a NO ACTION foreign key into auth.users since
  // drop_legacy_suna_schemas, so this block builds two: a nullable reference and a
  // NOT NULL one (an audit actor), and drives the real deletion routine.
  beforeAll(async () => {
    await superuser.query(`
      create schema if not exists fk_fixture;
      create table if not exists fk_fixture.nullable_ref (
        id uuid primary key default gen_random_uuid(),
        user_id uuid references auth.users(id));
      create table if not exists fk_fixture.required_ref (
        id uuid primary key default gen_random_uuid(),
        actor_user_id uuid not null references auth.users(id));
      grant usage on schema fk_fixture to postgres;
      grant all on all tables in schema fk_fixture to postgres;`);
  });
  afterAll(async () => {
    await superuser.query(`drop schema if exists fk_fixture cascade`);
  });

  /** GoTrue's delete: a real DELETE on auth.users that FK violations can refuse. */
  function realAuthDelete() {
    deleteUser.mockImplementation(async (id: string) => {
      try {
        await superuser.query(`delete from auth.users where id = $1`, [id]);
        return { error: null };
      } catch {
        return { error: { status: 500 } };
      }
    });
  }
  const authUserCount = async (id: string) =>
    Number((await superuser.query(`select count(*)::int n from auth.users where id = $1`, [id])).rows[0].n);
  const authUser = (id: string) => superuser.query(`insert into auth.users (id, email) values ($1, $2)`, [id, `${id}@example.test`]);

  test('clears a nullable reference to the user and keeps the row, so the auth delete succeeds', async () => {
    realAuthDelete();
    const { userId, requestId } = await seed({ subscription: false });
    await authUser(userId);
    const row = (await superuser.query(`insert into fk_fixture.nullable_ref (user_id) values ($1) returning id`, [userId])).rows[0].id;

    const result = await processScheduledDeletions();

    expect(result.errors).toEqual([]);
    expect(await authUserCount(userId)).toBe(0);
    expect(await requestStatus(requestId)).toBe('completed');
    expect((await superuser.query(`select user_id from fk_fixture.nullable_ref where id = $1`, [row])).rows).toEqual([{ user_id: null }]);
  });

  test('refuses while a NOT NULL row names the user as its actor', async () => {
    realAuthDelete();
    const { userId, requestId } = await seed({ subscription: false });
    await authUser(userId);
    await superuser.query(`insert into fk_fixture.required_ref (actor_user_id) values ($1)`, [userId]);

    const result = await processScheduledDeletions();

    expect(result.errors.some((e) => e.includes(userId) && e.includes('required_ref'))).toBe(true);
    expect(await authUserCount(userId)).toBe(1);
    expect(await requestStatus(requestId)).toBe('pending');
    await superuser.query(`delete from fk_fixture.required_ref where actor_user_id = $1`, [userId]);
  });
});
