/**
 * Integration test (real local DB, real routes): a person's own sections and
 * pins of the Agents list (`GET` and `PUT /v1/workspaces/:id/bot-layout`).
 *
 * - Each person reads and replaces only their own; a non-member is refused.
 * - An agent session's token has none: a person's credential only.
 * - The row goes when the person leaves, when their login is erased, and with
 *   the workspace.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { BOT_LAYOUT_LIMITS, type BotLayout } from '@kortix/api-contract';
import { accountMembers, agentListLayouts, projectSessions, sessionSandboxes } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { offboardMember } from '../accounts/core/offboard-member';
import { SYSTEM_ACTOR } from '../iam/assignments';
import { app } from '../index';
import { deleteUserAgentListLayouts } from '../projects/surface';
import { createAccountToken } from '../repositories/account-tokens';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';
import { localTestDatabaseUrl, removeSeeded, seedProject, seedSession, type SeededProject } from './helpers/integration-fixtures';

const ANA = crypto.randomUUID();
const BEN = crypto.randomUUID();
const STRANGER = crypto.randomUUID();
const PEOPLE = [ANA, BEN, STRANGER];
const FLAG_ON = { metadata: { experimental: { kortix_v2_ux: true } } };

let team: SeededProject;
let elsewhere: SeededProject;
let flagOff: SeededProject;
const keys = { ana: '', ben: '', stranger: '', session: '', anaOff: '' };

const mint = async (project: SeededProject, userId: string, sessionId?: string) =>
  (await createAccountToken({
    accountId: project.account_id,
    userId,
    name: 'bot-layout-test',
    ...(sessionId ? { projectId: project.project_id, sessionId, onBehalfOfUserId: userId, agentGrant: { agent: 'mykortix', permissions: 'all', connectors: 'all' } } : {}),
  })).secretKey;

const send = (method: 'GET' | 'PUT', key: string, body?: unknown, project = team, mount = 'workspaces') =>
  app.request(`/v1/${mount}/${project.project_id}/bot-layout`, {
    method,
    headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const layoutOf = (name: string): BotLayout => ({
  sections: [
    { id: 'top', name: '', agents: ['kortix'] },
    { id: 's1', name, agents: ['ledger', 'an-agent-that-is-gone'] },
  ],
  pins: { top: ['ledger'], rail: ['scout'] },
});
const rowsOf = (userId: string, project = team) =>
  db.select().from(agentListLayouts).where(and(eq(agentListLayouts.userId, userId), eq(agentListLayouts.projectId, project.project_id)));

beforeAll(async () => {
  localTestDatabaseUrl();
  for (const id of PEOPLE) await db.execute(sql`insert into auth.users (id, email) values (${id}::uuid, ${`${id}@example.test`})`);
  team = await seedProject('bot-layout-team', FLAG_ON);
  elsewhere = await seedProject('bot-layout-elsewhere', FLAG_ON);
  flagOff = await seedProject('bot-layout-off', { metadata: { experimental: { kortix_v2_ux: false } } });
  for (const [project, userId] of [[team, ANA], [team, BEN], [elsewhere, STRANGER], [elsewhere, ANA], [flagOff, ANA]] as const) {
    await insertIntoView(db, accountMembers, { accountId: project.account_id, userId, accountRole: 'owner' });
  }
  keys.ana = await mint(team, ANA);
  keys.ben = await mint(team, BEN);
  keys.stranger = await mint(elsewhere, STRANGER);
  keys.anaOff = await mint(flagOff, ANA);
  // My Kortix acts as its person: the nearest a session's token comes to being Ana.
  const sessionId = await seedSession(team, ANA);
  await db.update(projectSessions).set({ status: 'running' }).where(eq(projectSessions.sessionId, sessionId));
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: team.account_id, projectId: team.project_id, status: 'active' });
  keys.session = await mint(team, ANA, sessionId);
});

afterAll(async () => {
  await removeSeeded([team, elsewhere, flagOff]);
  for (const id of PEOPLE) await db.execute(sql`delete from auth.users where id = ${id}::uuid`);
});

describe('a person’s arrangement of the Agents list', () => {
  test('none saved → nulls; a PUT is read back by the same person, on both mounts; the last write wins', async () => {
    const empty = await send('GET', keys.ana);
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ layout: null, updated_at: null });

    const saved = await send('PUT', keys.ana, layoutOf('Work'));
    expect(saved.status).toBe(200);
    const body = await saved.json();
    expect(body).toEqual({ layout: layoutOf('Work'), updated_at: expect.any(String) });
    expect(await (await send('GET', keys.ana)).json()).toEqual(body);
    expect(await (await send('GET', keys.ana, undefined, team, 'projects')).json()).toEqual(body);

    expect((await send('PUT', keys.ana, layoutOf('Finance'))).status).toBe(200);
    expect((await (await send('GET', keys.ana)).json()).layout).toEqual(layoutOf('Finance'));
    expect(await rowsOf(ANA)).toHaveLength(1);
  });

  test('another member of the workspace never sees it, and saves their own', async () => {
    expect(await (await send('GET', keys.ben)).json()).toEqual({ layout: null, updated_at: null });
    expect((await send('PUT', keys.ben, layoutOf('Ben only'))).status).toBe(200);
    expect((await (await send('GET', keys.ana)).json()).layout).toEqual(layoutOf('Finance'));
  });

  test('a non-member, an anonymous caller and an agent session are refused, and nothing is stored', async () => {
    for (const method of ['GET', 'PUT'] as const) {
      const body = method === 'PUT' ? layoutOf('Theirs') : undefined;
      expect([403, 404]).toContain((await send(method, keys.stranger, body)).status);
      expect((await send(method, '', body)).status).toBe(401);
      const session = await send(method, keys.session, body);
      expect(session.status).toBe(403);
      expect(await session.json()).toMatchObject({ code: 'operation_not_for_agents' });
    }
    expect(await rowsOf(STRANGER)).toEqual([]);
    expect((await rowsOf(ANA))[0]?.layout).toEqual(layoutOf('Finance'));
  });

  test('a body of another shape or size → 400 bot_invalid, and the saved one stays', async () => {
    const many = (count: number) => Array.from({ length: count }, (_, index) => `agent-${index}`);
    const bad: unknown[] = [
      {},
      { ...layoutOf('x'), owner: BEN },
      { ...layoutOf('x'), sections: [{ id: 's1', name: 7, agents: [] }] },
      { ...layoutOf('x'), sections: [{ id: 's1', name: 'a\u0000b', agents: [] }] },
      { ...layoutOf('x'), sections: [{ id: 's1', name: 'x'.repeat(BOT_LAYOUT_LIMITS.nameLength + 1), agents: [] }] },
      { ...layoutOf('x'), pins: { top: many(BOT_LAYOUT_LIMITS.agents + 1), rail: [] } },
      { ...layoutOf('x'), sections: Array.from({ length: 20 }, (_, index) => ({ id: `s${index}`, name: 'Big', agents: many(400) })) },
    ];
    for (const body of bad) {
      const response = await send('PUT', keys.ana, body);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: 'bot_invalid' });
    }
    expect((await rowsOf(ANA))[0]?.layout).toEqual(layoutOf('Finance'));
  });

  test('with the flag off → 403 feature_disabled', async () => {
    const response = await send('GET', keys.anaOff, undefined, flagOff);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'feature_disabled' });
  });

  test('leaving takes the arrangement of that workspace only; erasure takes the rest; deleting the workspace takes its rows', async () => {
    await db.insert(agentListLayouts).values({ projectId: elsewhere.project_id, userId: ANA, layout: layoutOf('Elsewhere') });
    await offboardMember(SYSTEM_ACTOR, team.account_id, ANA, 'left');
    expect(await rowsOf(ANA)).toEqual([]);
    expect(await rowsOf(ANA, elsewhere)).toHaveLength(1);
    expect(await rowsOf(BEN)).toHaveLength(1);

    await deleteUserAgentListLayouts(ANA);
    expect(await rowsOf(ANA, elsewhere)).toEqual([]);

    await removeSeeded([team]);
    expect(await rowsOf(BEN)).toEqual([]);
  });
});
