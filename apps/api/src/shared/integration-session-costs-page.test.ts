/**
 * `listSessionCosts` picks a page by spend first and computes the full figures
 * of that page only. Every page must show the sessions, in the order and with
 * the figures, that one unpaged list gives.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { accounts, gatewayRequestLogs, projects, projectSessions, sandboxComputeSessions } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from './db';
import { listSessionCosts } from './session-costs';

const accountId = crypto.randomUUID();
const [here, before] = [crypto.randomUUID(), crypto.randomUUID()];
const owner = crypto.randomUUID();
const window = { from: new Date('2026-11-01T00:00:00Z'), to: new Date('2026-11-08T00:00:00Z') };
const id = (n: number) => `ses_page_${accountId.slice(0, 8)}_${n}`;

// Session n: its LLM spend, its compute spend. 3 and 4 tie on 0.5; 5 spent nothing.
const spend = [['0.2', '0.1'], ['1', '0'], ['0', '2'], ['0.5', '0'], ['0.25', '0.25'], ['0', '0'], ['0.0000000001', '0']] as const;

beforeAll(async () => {
  await db.insert(accounts).values({ accountId, name: 'Session cost page test' });
  await db.insert(projects).values([here, before].map((projectId) => ({ projectId, accountId, splitPending: true, name: 'Synthetic', repoUrl: `https://example.test/${projectId}.git` })));
  await db.insert(projectSessions).values(spend.map((_, n) => ({
    sessionId: id(n), accountId, projectId: here, branchName: id(n), createdBy: owner, updatedAt: new Date(Date.UTC(2026, 10, 2, n % 3)),
  })));
  const request = (n: number, finalCost: string, o: object = {}) => ({
    accountId, projectId: here, sessionId: id(n), requestId: crypto.randomUUID(), requestedModel: 'm', resolvedModel: `m${n}`, provider: 'p', status: 200, ok: true,
    billingMode: 'credits', finalCost, inputTokens: 10 + n, createdAt: new Date('2026-11-02T00:00:00Z'), ...o,
  });
  await db.insert(gatewayRequestLogs).values([
    ...spend.flatMap(([llm], n) => (Number(llm) > 0 ? [request(n, llm)] : [])),
    // Session 0 also spent while it belonged to another workspace, and on a second model.
    request(0, '0.3', { projectId: before, resolvedModel: 'other' }),
    // Outside the window: never ranks session 5.
    request(5, '9', { createdAt: new Date('2026-11-08T00:00:00Z') }),
  ]);
  await db.insert(sandboxComputeSessions).values(spend.flatMap(([, compute], n) => (Number(compute) > 0 ? [{
    sandboxId: crypto.randomUUID(), sessionId: id(n), accountId, provider: 'platinum' as const, cpuCores: 1, memoryGb: 1, diskGb: 1, costUsd: compute,
    startedAt: '2026-11-03T00:00:00Z', lastBilledAt: '2026-11-03T01:00:00Z',
  }] : [])));
});
afterAll(async () => {
  await db.delete(accounts).where(eq(accounts.accountId, accountId));
});

const list = (sort: 'total_desc' | 'total_asc' | 'recent', limit: number, offset: number, projectId?: string) =>
  listSessionCosts({ accountId, projectId, window, sort, limit, offset });

test('spend orders the list, ties go by id, and every page is a slice of it', async () => {
  const order = { total_desc: [2, 1, 0, 3, 4, 6, 5], total_asc: [5, 6, 3, 4, 0, 1, 2], recent: [2, 5, 1, 4, 0, 3, 6] };
  for (const sort of ['total_desc', 'total_asc', 'recent'] as const) {
    const all = await list(sort, 50, 0);
    expect(all.sessions.map((row) => row.session_id)).toEqual(order[sort].map(id));
    const pages = [];
    for (let offset = 0; offset < 8; offset += 2) pages.push(...(await list(sort, 2, offset)).sessions);
    expect(pages).toEqual(all.sessions);
  }
});

test('a session keeps what it spent in an earlier workspace; a workspace counts its own rows', async () => {
  const [row] = (await list('total_desc', 1, 2)).sessions;
  expect(row).toMatchObject({ session_id: id(0), llm_cost: 0.5, compute_cost: 0.1, total_cost: 0.6, request_count: 2, model_count: 2, input_tokens: 20, compute_seconds: 3600 });
  const own = (await list('total_desc', 50, 0, here)).sessions.find((session) => session.session_id === id(0));
  expect(own).toMatchObject({ llm_cost: 0.2, compute_cost: 0.1, request_count: 1, model_count: 1 });
});

test('a page past the end is empty and still counts every session', async () => {
  expect(await list('total_desc', 2, 100)).toMatchObject({ sessions: [], total: 7, next_offset: null });
});
