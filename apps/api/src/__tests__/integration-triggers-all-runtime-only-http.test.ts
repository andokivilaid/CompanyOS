/**
 * Integration test (the app over HTTP, real PostgreSQL, a real local git
 * upstream): `GET /triggers/all?origin=runtime` (KRTX-5824).
 * - It never reads kortix.yaml: no `loadTriggersForResponse`, no config reader.
 * - Its rows are exactly the runtime rows of the query-absent list, for every
 *   caller: the trigger gate (agent-target rows), the session gate and session
 *   visibility (session-target rows: private and deleted sessions stay out) and
 *   the `reminders` flag apply the same way.
 * - It has no declared fields; the query-absent list keeps them.
 * - It stores no runtime row, runs no trigger and writes no commit.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { accountMembers, accounts, projectMembers, projectSessions, projectTriggerExecutions, projectTriggerRuntime, projects } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { app } from '../index';
import { createAccountToken } from '../repositories/account-tokens';
import { insertRuntimeAgentTrigger, newRuntimeTriggerId, parseRuntimeTriggerBody, runtimeTriggerSpec } from '../projects/lib/runtime-triggers';
import { insertSessionReminder } from '../projects/lib/session-reminders';
import { insertIntoView } from './helpers/compat-views';
import { createLocalGitUpstream, type LocalGitUpstream } from './helpers/local-git-upstream';

const triggerDraft = await import('../projects/lib/trigger-draft');
const configSource = await import('../projects/config-source');

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
/** A second workspace (one per account), `reminders` off: no session-target rows in either mode. */
const FLAG_OFF_ACCOUNT = crypto.randomUUID();
const FLAG_OFF_PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const MEMBER = crypto.randomUUID();
const SHARED_SESSION = crypto.randomUUID();
const PRIVATE_SESSION = crypto.randomUUID();
const DELETED_SESSION = crypto.randomUUID();
const MANIFEST = `triggers:
  - slug: nightly
    type: cron
    cron: "0 0 3 * * *"
    prompt: Nightly digest
`;

let upstream: LocalGitUpstream;
let flagOffUpstream: LocalGitUpstream;
const tokens: Record<string, string> = {};
const ids = { agent: '', shared: '', private: '', deleted: '', flagOffAgent: '' };
const restores: Array<() => void> = [];

type Row = { id: string; origin: string; target: { kind: string; session_id?: string } };
type Body = { triggers: Row[]; triggers_paused?: boolean; account_automations_paused?: boolean; errors?: unknown[] };

/** Store a runtime trigger the way `POST /triggers/runtime` does: a loop for a session target, else an agent target. */
async function seedRuntime(projectId: string, target: { session_id: string } | { agent: string }): Promise<string> {
  const now = new Date();
  const parsed = parseRuntimeTriggerBody({ prompt: 'Check', source: { type: 'change_request' }, target }, now);
  if ('error' in parsed) throw new Error(parsed.error);
  const spec = runtimeTriggerSpec({ id: newRuntimeTriggerId(), body: parsed, agent: 'kortix', now });
  if ('error' in spec) throw new Error(spec.error);
  const input = { projectId, spec, createdBy: OWNER, firstFireAt: null, now };
  await ('agent' in target ? insertRuntimeAgentTrigger(input) : insertSessionReminder(input));
  return spec.slug;
}

async function list(projectId: string, who: string | null, query = '') {
  const res = await app.request(`/v1/workspaces/${projectId}/triggers/all${query}`, {
    headers: who ? { Authorization: `Bearer ${tokens[who]}` } : {},
  });
  return { status: res.status, body: (await res.json()) as Body };
}

/** Counts the kortix.yaml reads of the requests `run` makes. */
async function manifestReads<T>(run: () => Promise<T>): Promise<{ result: T; loads: number; readers: number }> {
  const load = spyOn(triggerDraft, 'loadTriggersForResponse');
  const reader = spyOn(configSource, 'configReaderAt');
  restores.push(() => load.mockRestore(), () => reader.mockRestore());
  const result = await run();
  return { result, loads: load.mock.calls.length, readers: reader.mock.calls.length };
}

async function stateCounts() {
  const [runtime] = await db.select({ n: sql<number>`count(*)::int` }).from(projectTriggerRuntime).where(eq(projectTriggerRuntime.projectId, PROJECT));
  const [runs] = await db.select({ n: sql<number>`count(*)::int` }).from(projectTriggerExecutions).where(eq(projectTriggerExecutions.projectId, PROJECT));
  return { runtime: runtime!.n, runs: runs!.n, tip: upstream.tip() };
}

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-triggers-all-runtime-only-http');
  upstream = createLocalGitUpstream('triggers-all-runtime-only', { 'kortix.yaml': MANIFEST });
  flagOffUpstream = createLocalGitUpstream('triggers-all-runtime-only-flag-off', { 'kortix.yaml': MANIFEST });
  await db.insert(accounts).values([
    { accountId: ACCOUNT, name: 'triggers-all-runtime-only' },
    { accountId: FLAG_OFF_ACCOUNT, name: 'triggers-all-runtime-only-flag-off' },
  ]);
  await db.insert(projects).values([
    { projectId: PROJECT, accountId: ACCOUNT, name: 'runtime-only', repoUrl: upstream.repoUrl, metadata: { experimental: { reminders: true } } },
    { projectId: FLAG_OFF_PROJECT, accountId: FLAG_OFF_ACCOUNT, name: 'runtime-only-flag-off', repoUrl: flagOffUpstream.repoUrl, metadata: { experimental: { reminders: false } } },
  ]);
  await insertIntoView(db, accountMembers, [
    { accountId: ACCOUNT, userId: OWNER, accountRole: 'owner' },
    { accountId: ACCOUNT, userId: MEMBER, accountRole: 'member' },
    { accountId: FLAG_OFF_ACCOUNT, userId: OWNER, accountRole: 'owner' },
  ]);
  await insertIntoView(db, projectMembers, [
    { accountId: ACCOUNT, projectId: PROJECT, userId: MEMBER, projectRole: 'member' },
  ]);
  const session = (sessionId: string, projectId: string, visibility: 'project' | 'private', metadata: Record<string, unknown> = {}) => ({
    sessionId, projectId, accountId: projectId === PROJECT ? ACCOUNT : FLAG_OFF_ACCOUNT, branchName: `runtime-only-${sessionId.slice(0, 8)}`, createdBy: OWNER, visibility, status: 'stopped' as const, metadata,
  });
  const flagOffSession = crypto.randomUUID();
  await db.insert(projectSessions).values([
    session(SHARED_SESSION, PROJECT, 'project'),
    session(PRIVATE_SESSION, PROJECT, 'private'),
    session(DELETED_SESSION, PROJECT, 'project', { deletedAt: new Date().toISOString() }),
    session(flagOffSession, FLAG_OFF_PROJECT, 'project'),
  ]);
  ids.agent = await seedRuntime(PROJECT, { agent: 'kortix' });
  ids.shared = await seedRuntime(PROJECT, { session_id: SHARED_SESSION });
  ids.private = await seedRuntime(PROJECT, { session_id: PRIVATE_SESSION });
  ids.deleted = await seedRuntime(PROJECT, { session_id: DELETED_SESSION });
  ids.flagOffAgent = await seedRuntime(FLAG_OFF_PROJECT, { agent: 'kortix' });
  await seedRuntime(FLAG_OFF_PROJECT, { session_id: flagOffSession });
  const mint = async (userId: string, agentGrant: { agent: string; permissions: string[]; connectors: string[] } | null, accountId = ACCOUNT) =>
    (await createAccountToken({ accountId, userId, name: 'runtime-only', ...(agentGrant ? { projectId: PROJECT, agentGrant } : {}) })).secretKey;
  tokens.owner = await mint(OWNER, null);
  tokens.member = await mint(MEMBER, null);
  tokens.flagOffOwner = await mint(OWNER, null, FLAG_OFF_ACCOUNT);
  // An agent grant narrows the member to one read gate.
  tokens.sessionsOnly = await mint(MEMBER, { agent: 'scoped-bot', permissions: ['project.session.read'], connectors: [] });
  tokens.triggersOnly = await mint(MEMBER, { agent: 'scoped-bot', permissions: ['project.trigger.read'], connectors: [] });
});

afterEach(() => {
  while (restores.length) restores.pop()!();
});

afterAll(async () => {
  for (const accountId of [ACCOUNT, FLAG_OFF_ACCOUNT]) {
    await db.delete(projects).where(eq(projects.accountId, accountId));
    await db.delete(accounts).where(eq(accounts.accountId, accountId));
  }
  upstream?.remove();
  flagOffUpstream?.remove();
});

describe('GET /triggers/all?origin=runtime', () => {
  test('query absent: the declared rows, the runtime rows and the declared fields, from one kortix.yaml read', async () => {
    const { result, loads } = await manifestReads(() => list(PROJECT, 'owner'));
    expect(result.status).toBe(200);
    expect(loads).toBe(1);
    expect(result.body.triggers.map((row) => row.id).sort()).toEqual(['nightly', ids.agent, ids.shared, ids.private].sort());
    expect(result.body.triggers.find((row) => row.id === 'nightly')?.origin).toBe('declared');
    expect(result.body).toMatchObject({ triggers_paused: false, account_automations_paused: false, errors: [] });
  });

  test('origin=runtime: the runtime rows only, no declared fields, and no kortix.yaml read', async () => {
    const { result, loads, readers } = await manifestReads(() => list(PROJECT, 'owner', '?origin=runtime'));
    expect(result.status).toBe(200);
    expect(loads).toBe(0);
    expect(readers).toBe(0);
    expect(Object.keys(result.body)).toEqual(['triggers']);
    // Same rows, same order as the runtime rows of the query-absent list.
    const full = await list(PROJECT, 'owner');
    expect(result.body.triggers).toEqual(full.body.triggers.filter((row) => row.origin === 'runtime'));
    // The owner sees its private session's loop; a deleted session's loop stays out.
    expect(result.body.triggers.map((row) => row.id).sort()).toEqual([ids.agent, ids.shared, ids.private].sort());
  });

  test('every caller gets exactly the runtime rows of its query-absent list: trigger gate, session gate, visibility, flag', async () => {
    // An agent without project.trigger.read is refused the route (403) in both modes; one with
    // it and no project.session.read sees no session-target row.
    const expected: Record<string, { project: string; status: number; ids: string[] }> = {
      member: { project: PROJECT, status: 200, ids: [ids.agent, ids.shared] },
      sessionsOnly: { project: PROJECT, status: 403, ids: [] },
      triggersOnly: { project: PROJECT, status: 200, ids: [ids.agent] },
      flagOffOwner: { project: FLAG_OFF_PROJECT, status: 200, ids: [ids.flagOffAgent] },
    };
    for (const [who, want] of Object.entries(expected)) {
      const full = await list(want.project, who);
      const runtime = await list(want.project, who, '?origin=runtime');
      expect({ who, full: full.status, runtime: runtime.status }).toEqual({ who, full: want.status, runtime: want.status });
      if (want.status !== 200) continue;
      expect({ who, rows: runtime.body.triggers }).toEqual({ who, rows: full.body.triggers.filter((row) => row.origin === 'runtime') });
      expect({ who, ids: runtime.body.triggers.map((row) => row.id).sort() }).toEqual({ who, ids: [...want.ids].sort() });
    }
  });

  test('an unauthenticated caller gets 401; an unknown origin gets 400', async () => {
    expect((await list(PROJECT, null, '?origin=runtime')).status).toBe(401);
    expect((await list(PROJECT, 'owner', '?origin=declared')).status).toBe(400);
  });

  test('stores no runtime row, runs no trigger and writes no commit', async () => {
    await list(PROJECT, 'owner');
    const before = await stateCounts();
    for (const who of ['owner', 'member', 'sessionsOnly', 'triggersOnly']) await list(PROJECT, who, '?origin=runtime');
    expect(await stateCounts()).toEqual(before);
  });
});
