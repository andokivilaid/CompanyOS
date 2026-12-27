/**
 * createGrantRequest — one open access request per requester, resource and level.
 *
 * `access_grant_requests_open_uniq` is a partial unique index on open rows
 * (decided_at IS NULL) and does not exclude expired rows. A request whose
 * previous open row expired is skipped by the initial SELECT (it filters
 * `pendingAskNotExpired`), so the insert hits 23505 against that expired row.
 * postgres.js raises 23505 on the error, but Drizzle wraps it in a
 * DrizzleQueryError whose own `.code` is undefined and keeps the pg code on
 * `cause`; the old catch tested `.code !== '23505'` on the wrapper and always
 * rethrew. In production this paged as pattern f457fabc
 * ("duplicate key value violates unique constraint access_grant_requests_open_uniq").
 *
 * Runs against real PostgreSQL (TEST_DATABASE_URL) through the db-suites lane.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { accessGrantRequests } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../../shared/db';
import { createGrantRequest } from './grant-requests';

const confirmed = Boolean(
  process.env.TEST_DATABASE_URL &&
    process.env.KORTIX_TEST_DB_CONFIRM === 'I_UNDERSTAND_THIS_DELETES_TEST_DATA' &&
    process.env.INTERNAL_KORTIX_ENV !== 'prod',
);
const withDb = confirmed ? describe : describe.skip;

const projectIds: string[] = [];

function freshIds() {
  const projectId = crypto.randomUUID();
  projectIds.push(projectId);
  return { accountId: crypto.randomUUID(), projectId, userId: crypto.randomUUID() };
}

function input(accountId: string, projectId: string, userId: string) {
  return {
    accountId,
    projectId,
    requester: { type: 'user' as const, userId },
    resourceType: 'app' as const,
    resourceId: 'synthetic-app',
    level: 'use' as const,
    reason: null,
  };
}

function row<T>(rows: T[]): T {
  const [only] = rows;
  if (!only) throw new Error('expected a returned row');
  return only;
}

afterEach(async () => {
  for (const projectId of projectIds.splice(0)) {
    await db.delete(accessGrantRequests).where(eq(accessGrantRequests.projectId, projectId));
  }
});

withDb('createGrantRequest', () => {
  test('an expired open row is closed and a fresh request is created instead of throwing 23505', async () => {
    const { accountId, projectId, userId } = freshIds();
    const expired = row(
      await db
        .insert(accessGrantRequests)
        .values({
          accountId,
          projectId,
          requesterType: 'user',
          requesterUserId: userId,
          resourceType: 'app',
          resourceId: 'synthetic-app',
          level: 'use',
          expiresAt: new Date(Date.now() - 60_000).toISOString(),
        })
        .returning(),
    );

    const result = await createGrantRequest(input(accountId, projectId, userId));

    expect(result.created).toBe(true);
    expect(result.row.id).not.toBe(expired.id);
    const [closed] = await db
      .select()
      .from(accessGrantRequests)
      .where(eq(accessGrantRequests.id, expired.id));
    expect(closed?.decision).toBe('deny');
    expect(closed?.decidedAt).not.toBeNull();
  });

  test('a live open row is returned as the existing request, with no second row', async () => {
    const { accountId, projectId, userId } = freshIds();
    const live = row(
      await db
        .insert(accessGrantRequests)
        .values({
          accountId,
          projectId,
          requesterType: 'user',
          requesterUserId: userId,
          resourceType: 'app',
          resourceId: 'synthetic-app',
          level: 'use',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        })
        .returning(),
    );

    const result = await createGrantRequest(input(accountId, projectId, userId));

    expect(result.created).toBe(false);
    expect(result.row.id).toBe(live.id);
    const rows = await db
      .select()
      .from(accessGrantRequests)
      .where(eq(accessGrantRequests.projectId, projectId));
    expect(rows).toHaveLength(1);
  });

  test('two concurrent requests for the same thing settle on one open row without an error', async () => {
    const { accountId, projectId, userId } = freshIds();
    const request = input(accountId, projectId, userId);

    const [first, second] = await Promise.all([
      createGrantRequest(request),
      createGrantRequest(request),
    ]);
    if (!first || !second) throw new Error('expected two results');

    expect([first.created, second.created].sort()).toEqual([false, true]);
    expect(first.row.id).toBe(second.row.id);
    const rows = await db
      .select()
      .from(accessGrantRequests)
      .where(eq(accessGrantRequests.projectId, projectId));
    expect(rows).toHaveLength(1);
  });

  test('an agent request over its expired open row creates a fresh one (production shape)', async () => {
    const { accountId, projectId } = freshIds();
    const agentName = 'synthetic-agent';
    const expired = row(
      await db
        .insert(accessGrantRequests)
        .values({
          accountId,
          projectId,
          requesterType: 'agent',
          agentName,
          resourceType: 'connector',
          resourceId: 'google-sheets',
          level: 'use',
          expiresAt: new Date(Date.now() - 60_000).toISOString(),
        })
        .returning(),
    );

    const result = await createGrantRequest({
      accountId,
      projectId,
      requester: {
        type: 'agent',
        agentName,
        serviceAccountId: null,
        sessionId: null,
        surfaceSessionId: null,
        onBehalfOfUserId: null,
      },
      resourceType: 'connector',
      resourceId: 'google-sheets',
      level: 'use',
      reason: null,
    });

    expect(result.created).toBe(true);
    expect(result.row.id).not.toBe(expired.id);
    expect(result.row.requesterUserId).toBeNull();
  });

  test("closing this expired slot leaves another request tuple's expired row open", async () => {
    const { accountId, projectId, userId } = freshIds();
    const values = {
      accountId,
      projectId,
      requesterType: 'user',
      requesterUserId: userId,
      resourceType: 'app',
      resourceId: 'synthetic-app',
      level: 'use',
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    } as const;
    await db.insert(accessGrantRequests).values(values);
    const other = row(
      await db
        .insert(accessGrantRequests)
        .values({ ...values, resourceId: 'another-app' })
        .returning(),
    );

    const result = await createGrantRequest(input(accountId, projectId, userId));

    expect(result.created).toBe(true);
    const [untouched] = await db
      .select()
      .from(accessGrantRequests)
      .where(eq(accessGrantRequests.id, other.id));
    expect(untouched?.decidedAt).toBeNull();
  });
});
