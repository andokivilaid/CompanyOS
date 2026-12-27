/**
 * `costLlmGroupedQuery` collapses each session's requests before its grouping
 * sets. Every figure must still be the one a scan of the raw requests gives:
 * a session that spans days, models and members counts once per set.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { accounts, gatewayRequestLogs, projects } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { costLlmGroupedQuery } from './cost-rollups';
import { db } from './db';

const accountId = crypto.randomUUID();
const [p1, p2, alice, bob] = Array.from({ length: 4 }, () => crypto.randomUUID()) as [string, string, string, string];
const window = { from: new Date('2026-11-01T00:00:00Z'), to: new Date('2026-11-03T00:00:00Z') };

// session, project, member, provider/model, at, kortix cost, own-key cost
const requests = [
  ['s1', p1, alice, 'a/x', '2026-11-01T10:00:00Z', '0.1', '0'],
  ['s1', p1, alice, 'a/x', '2026-11-01T10:01:00Z', '0.2', '0'],
  ['s1', p1, alice, 'a/y', '2026-11-01T23:59:59.999Z', '0.0000000001', '0'],
  ['s1', p1, bob, 'a/x', '2026-11-02T00:00:00Z', '0.4', '0'],
  ['s2', p2, bob, 'b/x', '2026-11-02T12:00:00Z', '0', '0.7'],
  [null, null, null, 'b/x', '2026-11-02T13:00:00Z', '0.3', '0'],
  // Outside [from, to): never counted.
  ['s3', p1, alice, 'a/x', '2026-11-03T00:00:00Z', '9', '0'],
] as const;

beforeAll(async () => {
  await db.insert(accounts).values({ accountId, name: 'Cost grouping test' });
  await db.insert(projects).values([p1, p2].map((projectId) => ({
    projectId, accountId, splitPending: true, name: 'Synthetic', repoUrl: `https://example.test/${projectId}.git`,
  })));
  await db.insert(gatewayRequestLogs).values(requests.map(([sessionId, projectId, actorUserId, model, at, finalCost, upstreamCost]) => ({
    accountId, projectId, sessionId, actorUserId, createdAt: new Date(at), finalCost, upstreamCost,
    provider: model.split('/')[0]!, resolvedModel: model.split('/')[1]!, requestedModel: model, requestId: crypto.randomUUID(),
    status: 200, ok: true, billingMode: Number(upstreamCost) > 0 ? 'none' : 'credits',
  })));
});
afterAll(async () => {
  await db.delete(accounts).where(eq(accounts.accountId, accountId));
});

test('every set reports the figures of the raw requests', async () => {
  const rows = await costLlmGroupedQuery({ accountId }, window, new Set([p1]));
  const set = (id: string, key: (row: (typeof rows)[number]) => unknown) => Object.fromEntries(rows
    .filter((row) => row.setId === id)
    .map((row) => [String(key(row)), [row.llmKortixCost, row.llmProviderCost, row.requestCount, row.sessionCount]]));
  expect(set('totals', () => 'all')).toEqual({ all: [1.0000000001, 0.7, 6, 2] });
  expect(set('day', (r) => r.day)).toEqual({ '2026-11-01': [0.3000000001, 0, 3, 1], '2026-11-02': [0.7, 0.7, 3, 2] });
  expect(set('model', (r) => `${r.provider}/${r.model}`)).toEqual({ 'a/x': [0.7, 0, 3, 1], 'a/y': [0.0000000001, 0, 1, 1], 'b/x': [0.3, 0.7, 2, 1] });
  expect(set('model_day', (r) => `${r.day} ${r.provider}/${r.model}`)).toEqual({
    '2026-11-01 a/x': [0.3, 0, 2, 1], '2026-11-01 a/y': [0.0000000001, 0, 1, 1], '2026-11-02 a/x': [0.4, 0, 1, 1], '2026-11-02 b/x': [0.3, 0.7, 2, 1],
  });
  expect(set('project', (r) => r.projectId)).toEqual({ [p1]: [0.7000000001, 0, 4, 1], [p2]: [0, 0.7, 1, 1], null: [0.3, 0, 1, 0] });
  expect(set('member_day', (r) => `${r.day} ${r.actorUserId}`)).toEqual({
    [`2026-11-01 ${alice}`]: [0.3000000001, 0, 3, 1], [`2026-11-02 ${bob}`]: [0.4, 0.7, 2, 2], '2026-11-02 null': [0.3, 0, 1, 0],
  });
  // Member spend counts the readable project and the spend with no project.
  expect(rows.find((row) => row.setId === 'totals')?.memberCost).toBe(1.0000000001);
});

test('an empty window is one zero total', async () => {
  const rows = await costLlmGroupedQuery({ accountId }, { from: new Date('2020-01-01T00:00:00Z'), to: new Date('2020-01-02T00:00:00Z') });
  expect(rows.map(({ setId, llmCost, llmProviderCost, requestCount, sessionCount }) => ({ setId, llmCost, llmProviderCost, requestCount, sessionCount })))
    .toEqual([{ setId: 'totals', llmCost: 0, llmProviderCost: 0, requestCount: 0, sessionCount: 0 }]);
});
