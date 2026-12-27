/**
 * The busiest signed-in reads of the API: who gets which answer, which fields
 * it has, and how many database statements it may run.
 *
 * Why statements and not milliseconds: they are the same on every machine and
 * every run, and in prod each one is a round trip of about 5 ms, more when the
 * pool is busy (PERF.md). A time measured on a shared CI runner proves little.
 * The routes are the ones prod served most in the 24 h to 2026-12-23.
 *
 * A budget is what the route runs on this fixture under `bun test`, where
 * `ttlMemo` is off: every read a request can make, no cache credit. When one
 * fails, the test prints the new number. Raise it only for a statement the route
 * needs, and lower it when a change saves some.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { accountMembers, changeRequests, projects, sessionLogMessages, sessionLogThreads, sessionLogs } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { config } from '../config';
import { ensureProjectDrive } from '../drives/service';
import { app } from '../index';
import { createAccountToken } from '../repositories/account-tokens';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';
import { localTestDatabaseUrl, removeSeeded, seedProject, seedSession, type SeededProject } from './helpers/integration-fixtures';
import { createLocalGitUpstream, type LocalGitUpstream } from './helpers/local-git-upstream';

/** Route, its statement budget, and the fields its answer must have (`[]`: an array). More fields are no break. `:x` is filled from the fixture. */
const READS: Array<[path: string, statements: number | null, fields: string]> = [
  ['/v1/me', 6, 'user_id email token_context accounts'],
  ['/v1/notifications', 4, 'notifications unread_count next_before'],
  ['/v1/accounts/:a/members', 21, '[]'],
  ['/v1/workspaces/:w', 19, 'project_id workspace_id account_id name default_branch status metadata project_role experimental workspace created_at updated_at'],
  ['/v1/workspaces/:w/apps', 14, 'apps'],
  ['/v1/workspaces/:w/approvals/needs-input', 17, 'total sessions'],
  ['/v1/workspaces/:w/artifacts', 22, 'artifacts'],
  ['/v1/workspaces/:w/asks', 16, 'asks total'],
  ['/v1/workspaces/:w/bots', 40, 'bots'],
  ['/v1/workspaces/:w/change-requests', 18, 'change_requests next_cursor'],
  ['/v1/workspaces/:w/change-requests/:merged', 17, 'change_request'],
  ['/v1/workspaces/:w/change-requests/:closed', 21, 'change_request'],
  ['/v1/workspaces/:w/gateway/overview', 14, 'window_days valuation estimated_usage_value priced_requests unpriced_requests requests errors total_cost kortix_cost provider_cost input_tokens output_tokens'],
  ['/v1/workspaces/:w/gateway/sessions', 18, 'window_days sessions'],
  ['/v1/workspaces/:w/goals', 17, 'goals'],
  // No budget: it starts the risk rating of open requests, and counts what of that ends before the answer.
  ['/v1/workspaces/:w/review/items', null, 'review_items next_cursor low_risk_ready_total'],
  // 2 of them read whether the caller may decide: who may not is not waited on (#15071).
  ['/v1/workspaces/:w/review/summary', 33, 'needs_you_total needs_you_by_session segment_totals'],
  ['/v1/workspaces/:w/secrets', 24, 'items required optional can_manage manifest_status manifest_path agent_scope'],
  ['/v1/workspaces/:w/sessions', 33, '[]'],
  ['/v1/workspaces/:w/sessions?q=nothing&parent=root', 20, '[]'],
  ['/v1/workspaces/:w/sessions/:s', 33, 'session_id account_id project_id workspace_id branch_name base_ref runtime_session_id name labels agent_name status metadata created_by visibility origin sharing is_owner can_access runtime_status created_at updated_at'],
  ['/v1/workspaces/:w/sessions/:s/audit', 20, 'session_id agent audit_access count events next_cursor actions'],
  ['/v1/workspaces/:w/sessions/:s/drives', 19, 'drives personal skipped skippedMessage'],
  ['/v1/workspaces/:w/sessions/:s/log', 20, 'session generation thread_id threads messages has_more source'],
  ['/v1/workspaces/:w/sessions/:s/message-authors', 20, 'authors initial_author stops'],
  ['/v1/workspaces/:w/sessions/:s/model-usage', 22, 'latest billed_cost turns'],
  ['/v1/workspaces/:w/sessions/:s/participants', 22, 'participants total multi_user'],
  ['/v1/workspaces/:w/sessions/:s/peer-messages', 20, 'messages'],
  ['/v1/workspaces/:w/sessions/:s/prompts', 21, 'prompts sent paired observed_at'],
  ['/v1/workspaces/:w/sessions/:s/reminders', 19, 'reminders'],
  ['/v1/workspaces/:w/sessions/:s/turn', 21, 'turns can_stop'],
  ['/v1/workspaces/:w/spaces', 18, 'spaces private_channels_available'],
  ['/v1/workspaces/:w/triggers', 18, 'triggers triggers_paused webhook_base_url account_automations_paused errors'],
  ['/v1/connectors/workspaces/:w/connectors', 26, 'connectors'],
  ['/v1/usage/session-costs', 15, 'sessions total limit offset next_offset reconciliation'],
  ['/v1/usage/cost-by-project', 11, 'projects total limit offset next_offset'],
  ['/v1/usage/cost-summary', 17, 'totals previous series models model_series members member_series'],
  ['/v1/drives?projectId=:w', 31, 'drives'],
  ['/v1/drives/:d/files?path=/', 24, 'access entries'],
];
/** Answers about the caller, not about a workspace: a stranger gets their own. */
const OWN = new Set(['/v1/me', '/v1/notifications', '/v1/usage/session-costs', '/v1/usage/cost-by-project', '/v1/usage/cost-summary']);

const FLAGS = { artifacts: true, channels: true, drives: true, goals: true, kortix_v2_ux: true, reminders: true, shared_drives: true };
const MANIFEST = 'kortix_version: 3\n';
const tokens: Record<string, string> = { bad: 'kortix_pat_00000000000000000000000000000000' };
let upstream: LocalGitUpstream;
let mine: SeededProject;
let theirs: SeededProject;
let owner: string;
let ids: Record<string, string> = {};

const get = (path: string, who?: string) =>
  app.request(path.replace(/:([a-z]+)/g, (_, key: string) => ids[key]!), {
    headers: who ? { authorization: `Bearer ${tokens[who]}` } : {},
  });

/** `db;dur=…;desc="n=N"` of `Server-Timing`. */
const statementsOf = (res: Response) => Number(/\bdb;[^,]*desc="n=(\d+)/.exec(res.headers.get('server-timing') ?? '')?.[1] ?? 0);

async function person(project: SeededProject, name: string): Promise<string> {
  const userId = crypto.randomUUID();
  await insertIntoView(db, accountMembers, { accountId: project.account_id, userId, accountRole: 'owner' });
  tokens[name] = (await createAccountToken({ accountId: project.account_id, userId, name })).secretKey;
  return userId;
}

/** `count` more sessions and requests of each status. Returns the first merged and closed one. */
let numbered = 0;
async function addRows(count: number): Promise<{ session: string; merged: string; closed: string }> {
  const first: Record<string, string> = {};
  for (let i = 0; i < count; i++) {
    first.session ??= await seedSession(mine, owner);
    await seedSession(mine, owner);
    for (const status of ['open', 'merged', 'closed'] as const) {
      const [row] = await db
        .insert(changeRequests)
        .values({ accountId: mine.account_id, projectId: mine.project_id, number: ++numbered, title: `Change ${numbered}`, baseRef: 'main', headRef: `work-${numbered}`, status, createdBy: owner })
        .returning({ id: changeRequests.crId });
      first[status] ??= row!.id;
    }
  }
  return first as { session: string; merged: string; closed: string };
}

async function addMessages(session: string, from: number, to: number): Promise<void> {
  for (let seq = from; seq <= to; seq++) {
    await db.insert(sessionLogMessages).values({
      sessionId: session, messageId: `m${seq}`, threadId: 'root', seq, role: 'user', kind: 'turn', inContext: true, createdAt: new Date(),
      v: 2, producer: {}, generation: 0, rev: seq, contentHash: `h${seq}`, record: { message_id: `m${seq}`, seq, blocks: [] },
    });
  }
}

const platinumKey = config.PLATINUM_API_KEY;

beforeAll(async () => {
  upstream = createLocalGitUpstream('read-gate', { 'kortix.yaml': MANIFEST });
  localTestDatabaseUrl();
  // Artifacts and goals are available only where storage is configured. No read here reaches it.
  config.PLATINUM_API_KEY = 'read-gate';
  mine = await seedProject('read-gate', { metadata: { experimental: FLAGS } });
  await db.update(projects).set({ repoUrl: upstream.repoUrl, defaultBranch: 'main', manifestPath: 'kortix.yaml' }).where(eq(projects.projectId, mine.project_id));
  theirs = await seedProject('read-gate-other', { metadata: { experimental: FLAGS } });
  owner = await person(mine, 'owner');
  await person(theirs, 'stranger');
  const { session, merged, closed } = await addRows(3);
  await db.insert(sessionLogs).values({ sessionId: session, projectId: mine.project_id, accountId: mine.account_id, v: 2, harnessCurrent: 'pi', restoreGrade: 'native', record: { session_id: session } });
  await db.insert(sessionLogThreads).values({ sessionId: session, threadId: 'root', v: 2, record: { thread_id: 'root' } });
  await addMessages(session, 1, 5);
  const drive = await ensureProjectDrive(mine.account_id, mine.project_id);
  ids = { w: mine.project_id, a: mine.account_id, d: drive.driveId, s: session, merged, closed };
  // What a first visit creates (a personal folder, first settings) is not part of a read.
  for (const [path] of READS) await get(path, 'owner');
}, 60_000);

afterAll(async () => {
  config.PLATINUM_API_KEY = platinumKey;
  await removeSeeded([mine, theirs]);
  upstream.remove();
});

/** The statements of every read, as the owner. */
async function measure(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const [path] of READS) {
    const res = await get(path, 'owner');
    expect(res.status, path).toBe(200);
    await res.arrayBuffer();
    out[path] = statementsOf(res);
  }
  return out;
}

test('the owner gets 200 with these fields', async () => {
  for (const [path, , fields] of READS) {
    const res = await get(path, 'owner');
    const body: unknown = await res.json();
    expect(res.status, `${path} ${JSON.stringify(body).slice(0, 300)}`).toBe(200);
    if (fields === '[]') expect(Array.isArray(body), path).toBe(true);
    else expect(Object.keys(body as object), path).toEqual(expect.arrayContaining(fields.split(' ')));
  }
}, 60_000);

test('no credential and a wrong one get 401, another workspace gets 403 or 404 and none of the ids', async () => {
  for (const [path] of READS) {
    expect((await get(path)).status, path).toBe(401);
    expect((await get(path, 'bad')).status, path).toBe(401);
    const res = await get(path, 'stranger');
    expect(OWN.has(path) ? [200] : [403, 404], path).toContain(res.status);
    expect(await res.text(), path).not.toMatch(new RegExp([ids.s, ids.merged, ids.closed].join('|')));
  }
}, 60_000);

test('an absent resource is denied on at least 30 reads', async () => {
  // Caller-relative reads have no resource id. Every other read must reject an
  // absent id, including workspace and account paths (not just child resources).
  const reads = READS.filter(([path]) => !OWN.has(path));
  expect(reads.length).toBeGreaterThanOrEqual(30);
  const known = ids;
  ids = Object.fromEntries(Object.keys(known).map((key) => [key, crypto.randomUUID()]));
  try {
    for (const [path] of reads) {
      const res = await get(path, 'owner');
      // Account membership checks conceal whether an account exists with 403;
      // canonical workspace paths answer 404 for an unknown workspace.
      expect(path === '/v1/accounts/:a/members' ? [403] : [400, 404], path).toContain(res.status);
      expect(await res.text(), path).not.toMatch(new RegExp([known.s, known.merged, known.closed].join('|')));
    }
    // Keep the existing child-resource checks inside a real, accessible workspace:
    // replacing its parent too would let the parent guard hide a missing check.
    ids = { ...ids, w: known.w!, a: known.a! };
    for (const [path] of reads.filter(([p]) => /:(s|d|merged|closed)\b/.test(p))) {
      expect([400, 404], path).toContain((await get(path, 'owner')).status);
    }
  } finally {
    ids = known;
  }
}, 60_000);

test('every read stays inside its statement budget, also with four times the rows', async () => {
  const few = await measure();
  await addRows(9);
  await addMessages(ids.s!, 6, 20);
  const many = await measure();
  const over = READS.flatMap(([path, budget]) => {
    const statements = Math.max(few[path]!, many[path]!);
    return budget !== null && statements > budget ? [`${path}: ${few[path]} statements, ${many[path]} with more rows, budget ${budget}`] : [];
  });
  expect(over).toEqual([]);
  // A header that lost its count would pass every budget.
  expect(Object.entries(many).filter(([, n]) => n === 0)).toEqual([]);
}, 120_000);
