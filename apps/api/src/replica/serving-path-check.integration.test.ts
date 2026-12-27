/**
 * Integration test (real local PostgreSQL): the readiness check's logged-in read
 * (`serving-path-check.ts`) runs the functions a request runs, against the real
 * tables, and writes nothing.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accountMembers, auditEvents } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { insertIntoView } from '../__tests__/helpers/compat-views';
import { removeSeeded, seedProject, seedSession, type SeededProject } from '../__tests__/helpers/integration-fixtures';
import { checkServingPathOnce, servingPathDeps } from './serving-path-check';
import { POOL_SIZE } from '../shared/db-holders';

const seeded: SeededProject[] = [];
let project: SeededProject;
const owner = crypto.randomUUID();
const stranger = crypto.randomUUID();
let ownerSession: string;
let strangerSession: string;

beforeAll(async () => {
  project = await seedProject('serving-path');
  seeded.push(project);
  await insertIntoView(db, accountMembers, [{ userId: owner, accountId: project.account_id, accountRole: 'owner', isSuperAdmin: false }]);
  ownerSession = await seedSession(project, owner);
  strangerSession = await seedSession(project, stranger);
});

// The account's delete cascades to its members, its project and the project's sessions.
afterAll(async () => {
  await removeSeeded(seeded);
});

const only = (sessionId: string, createdBy: string) => ({
  ...servingPathDeps,
  sampleSessions: async () => [{ sessionId, projectId: project.project_id, createdBy }],
});

describe('the readiness check against the real tables', () => {
  test("the owner's session is read through the permission check", async () => {
    expect(await servingPathDeps.readAsCreator({ sessionId: ownerSession, projectId: project.project_id, createdBy: owner })).toBe(true);
    expect(await checkServingPathOnce(only(ownerSession, owner))).toBe('session');
  });

  test('a refusal is an answer: the path works', async () => {
    expect(await checkServingPathOnce(only(strangerSession, stranger))).toBe('session');
  });

  test('a session of a workspace that does not exist is skipped', async () => {
    expect(await servingPathDeps.readAsCreator({ sessionId: ownerSession, projectId: crypto.randomUUID(), createdBy: owner })).toBe(false);
  });

  test('the pool opens every connection a request may need', async () => {
    await servingPathDeps.openPool(POOL_SIZE);
  });

  test('the token lookup answers an unknown secret', async () => {
    expect(['answered', 'skipped']).toContain(await servingPathDeps.tokenLookup());
  });

  test('the sample names sessions with their creator', async () => {
    const sample = await servingPathDeps.sampleSessions(5);
    expect(sample.length).toBeGreaterThan(0);
    for (const row of sample) expect(typeof row.createdBy).toBe('string');
  });

  test('the check writes no audit row', async () => {
    const before = await db.select({ n: sql<number>`count(*)::int` }).from(auditEvents).where(eq(auditEvents.accountId, project.account_id));
    await checkServingPathOnce(only(strangerSession, stranger));
    await checkServingPathOnce(only(ownerSession, owner));
    const after = await db.select({ n: sql<number>`count(*)::int` }).from(auditEvents).where(eq(auditEvents.accountId, project.account_id));
    expect(after[0]!.n).toBe(before[0]!.n);
  });
});
