/**
 * DB suite: the member dimension of the cost summary, narrowed the way
 * GET /v1/usage/cost-summary narrows it for a caller who cannot read every
 * project. Member spend counts the projects the caller can read and the spend
 * that has no project (it belongs to no project the caller could be denied).
 * A Kortix App's compute row has no session: its project is the app's.
 * Every figure is a distinct power of two, so each sum names its rows.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accounts, appDeployments, appRuntimes, apps, gatewayRequestLogs, projectSessions, projects, sandboxComputeSessions } from '@kortix/db';
import { eq } from 'drizzle-orm';

import { getCostSummary } from './cost-rollups';
import { db } from './db';

const accountId = crypto.randomUUID();
const readable = crypto.randomUUID();
const unreadable = crypto.randomUUID();
const memberA = crypto.randomUUID();
const memberB = crypto.randomUUID();
const suffix = crypto.randomUUID().slice(0, 8);
const sessionReadable = `ses_readable_${suffix}`;
const sessionUnreadable = `ses_unreadable_${suffix}`;
// A compute session with no project_sessions row: compute with no project.
const sessionNoProject = `ses_no_project_${suffix}`;
const DAY = 86_400_000;
const window = { from: new Date(Date.now() - DAY), to: new Date(Date.now() + 60_000) };
// Inside the previous window, [from - span, from).
const previousAt = new Date(Date.now() - 1.5 * DAY);
const readableOnly = new Set([readable]);

/** One Kortix App in `projectId`, deployed by member A; returns its runtime id. */
async function appRuntime(projectId: string, slug: string): Promise<string> {
  const [app] = await db
    .insert(apps)
    .values({ accountId, projectId, slug: `${slug}-${suffix}`, name: slug, routeKey: `${slug.slice(0, 4)}${suffix}`.slice(0, 20) })
    .returning({ appId: apps.appId });
  const [deployment] = await db
    .insert(appDeployments)
    .values({ appId: app!.appId, version: 1, sourceKind: 'static', hostingType: 'static', runtimeVersion: 'synthetic', createdBy: memberA })
    .returning({ deploymentId: appDeployments.deploymentId });
  const [runtime] = await db
    .insert(appRuntimes)
    .values({ deploymentId: deployment!.deploymentId, accountId, provider: 'platinum', externalId: `synthetic-${slug}-${suffix}`, controlTokenHash: 'h'.repeat(64) })
    .returning({ runtimeId: appRuntimes.runtimeId });
  return runtime!.runtimeId;
}

beforeAll(async () => {
  await db.insert(accounts).values({ accountId, name: 'Member narrowing workspace' });
  // Two active projects in one account: a legacy multi-project account (split pending).
  await db.insert(projects).values([
    { projectId: readable, accountId, name: 'Readable', repoUrl: 'https://example.test/readable.git', splitPending: true },
    { projectId: unreadable, accountId, name: 'Unreadable', repoUrl: 'https://example.test/unreadable.git', splitPending: true },
  ]);
  await db.insert(projectSessions).values([
    { sessionId: sessionReadable, projectId: readable, accountId, branchName: 'main', status: 'stopped' },
    { sessionId: sessionUnreadable, projectId: unreadable, accountId, branchName: 'main', status: 'stopped' },
  ]);
  const readableApp = await appRuntime(readable, 'readable-app');
  const unreadableApp = await appRuntime(unreadable, 'unreadable-app');
  const llm = (actorUserId: string, projectId: string | null, finalCost: string, createdAt = new Date()) => ({
    requestId: crypto.randomUUID(), accountId, projectId, actorUserId, createdAt,
    requestedModel: 'test-model', resolvedModel: 'test-model', provider: 'test',
    status: 200, ok: true, billingMode: 'credits' as const, finalCost,
  });
  await db.insert(gatewayRequestLogs).values([
    llm(memberA, readable, '1'),
    llm(memberA, unreadable, '2'),
    llm(memberA, null, '4'),
    llm(memberB, readable, '64'),
    llm(memberB, unreadable, '128'),
    // The previous window.
    llm(memberA, readable, '2048', previousAt),
    llm(memberA, unreadable, '4096', previousAt),
    llm(memberA, null, '8192', previousAt),
  ]);
  const compute = (actorUserId: string, sessionId: string, costUsd: string, startedAt = new Date()) => ({
    accountId, sandboxId: crypto.randomUUID(), sessionId, actorUserId, startedAt: startedAt.toISOString(),
    cpuCores: 2, memoryGb: 4, diskGb: 10, state: 'finalized', costUsd,
  });
  // A Kortix App's compute: no session, the app runtime names the project.
  const appCompute = (appRuntimeId: string, costUsd: string, startedAt = new Date()) => ({
    accountId, sandboxId: crypto.randomUUID(), sessionId: null, appRuntimeId, workloadType: 'app', actorUserId: memberA,
    startedAt: startedAt.toISOString(), cpuCores: 1, memoryGb: 1, diskGb: 1, state: 'finalized', costUsd,
  });
  await db.insert(sandboxComputeSessions).values([
    compute(memberA, sessionReadable, '8'),
    compute(memberA, sessionUnreadable, '16'),
    compute(memberA, sessionNoProject, '32'),
    compute(memberB, sessionReadable, '256'),
    appCompute(readableApp, '512'),
    appCompute(unreadableApp, '1024'),
    // The previous window.
    compute(memberA, sessionReadable, '16384', previousAt),
    compute(memberA, sessionUnreadable, '32768', previousAt),
    compute(memberA, sessionNoProject, '65536', previousAt),
    appCompute(readableApp, '131072', previousAt),
    appCompute(unreadableApp, '262144', previousAt),
  ]);
});

afterAll(async () => {
  await db.delete(sandboxComputeSessions).where(eq(sandboxComputeSessions.accountId, accountId));
  await db.delete(gatewayRequestLogs).where(eq(gatewayRequestLogs.accountId, accountId));
  await db.delete(projectSessions).where(eq(projectSessions.accountId, accountId));
  // Cascades to the apps, their deployments and runtimes.
  await db.delete(projects).where(eq(projects.accountId, accountId));
  await db.delete(accounts).where(eq(accounts.accountId, accountId));
});

const costs = (members: Array<{ user_id: string | null; cost: number }>) =>
  Object.fromEntries(members.map((row) => [row.user_id, row.cost]));
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

// Member A on readable projects and with no project: LLM 1 + 4, compute 8 + 32, app 512.
const A_READABLE = 1 + 4 + 8 + 32 + 512;
// Previous window, the same rows: LLM 2048 + 8192, compute 16384 + 65536, app 131072.
const A_PREVIOUS_READABLE = 2048 + 8192 + 16384 + 65536 + 131072;

describe('cost summary member narrowing', () => {
  test('no narrowing (owner, admin): every member, all of their spend; totals whole', async () => {
    const summary = await getCostSummary({ accountId, window });
    expect(costs(summary.members)).toEqual({ [memberA]: 1 + 2 + 4 + 8 + 16 + 32 + 512 + 1024, [memberB]: 64 + 128 + 256 });
    expect(summary.totals.total_cost).toBe(2047);
    expect(summary.previous.total_cost).toBe(2048 + 4096 + 8192 + 16384 + 32768 + 65536 + 131072 + 262144);
  });

  test('a plain member: only their own row and series, counting readable projects, their apps there, and no project', async () => {
    const summary = await getCostSummary({ accountId, window, memberUserIds: new Set([memberA]), memberProjectIds: readableOnly });
    expect(costs(summary.members)).toEqual({ [memberA]: A_READABLE });
    expect(new Set(summary.member_series.map((point) => point.user_id))).toEqual(new Set([memberA]));
    expect(sum(summary.member_series.map((point) => point.cost))).toBe(A_READABLE);
    expect(summary.totals.total_cost).toBe(2047);
  });

  test('member.read with a restricted project.read: every member, each counting only readable and no-project spend', async () => {
    const summary = await getCostSummary({ accountId, window, memberProjectIds: readableOnly });
    expect(costs(summary.members)).toEqual({ [memberA]: A_READABLE, [memberB]: 64 + 256 });
    expect(summary.totals.total_cost).toBe(2047);
  });

  test('a member_id read narrows every figure, the series and the previous window', async () => {
    const summary = await getCostSummary({ accountId, window, memberId: memberA, memberProjectIds: readableOnly });
    expect(summary.totals.llm_cost).toBe(1 + 4);
    expect(summary.totals.compute_cost).toBe(8 + 32 + 512);
    expect(summary.totals.total_cost).toBe(A_READABLE);
    expect(sum(summary.series.map((point) => point.total_cost))).toBe(A_READABLE);
    expect(summary.previous.total_cost).toBe(A_PREVIOUS_READABLE);
  });
});
