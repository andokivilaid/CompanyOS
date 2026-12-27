/**
 * A person's answer or approval that a session's agent hears as a new message
 * runs that agent, and can wake or provision its box. So the answer routes
 * apply the agent gate `POST /prompts` applies, before they claim the ask
 * (Strix CWE-863 on #13923). A refusal (dismiss, reject) is a safety action
 * and stays open to everyone who may decide the ask, but from a caller who may
 * not run the agent it is never queued for the session.
 *
 * The caller here is the session's launcher, a plain project member with no
 * grant on the session's agent: the person whose grant was withdrawn.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import { accountMembers, accounts, projectMembers, projectSessions, projects, sessionLifecycleCommands } from '@kortix/db';
import { db } from '../shared/db';
import { app } from '../index';
import { createAccountToken } from '../repositories/account-tokens';
import { upsertResourceGrant } from '../iam/resource-grants';
import { getOpenQuestion, recordPendingQuestion } from '../projects/lib/pending-questions';
import { getPendingPermission, recordPendingPermission } from '../projects/lib/pending-permissions';
import { askColleagueAccess, colleagueAccessHash, getColleagueAccessAsk } from '../projects/lib/colleague-access';
import { insertIntoView } from './helpers/compat-views';

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const SESSION = crypto.randomUUID();
const MEMBER = crypto.randomUUID();
const MANAGER = crypto.randomUUID();
const AGENT = 'kortix';
const AGENT_GATE = /^(agent_not_accessible|no_agent_access)$/;

const minted: string[] = [];
let memberKey = '';

beforeAll(async () => {
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'followup-agent-gate-test' });
  await db.insert(projects).values({
    projectId: PROJECT,
    accountId: ACCOUNT,
    name: 'followup-agent-gate-test-project',
    repoUrl: 'https://example.com/followup-agent-gate-test.git',
  });
  await insertIntoView(db, accountMembers, [
    { userId: MEMBER, accountId: ACCOUNT, accountRole: 'member', isSuperAdmin: false },
    { userId: MANAGER, accountId: ACCOUNT, accountRole: 'member', isSuperAdmin: false },
  ]);
  await insertIntoView(db, projectMembers, [
    { accountId: ACCOUNT, projectId: PROJECT, userId: MEMBER, projectRole: 'member' },
    { accountId: ACCOUNT, projectId: PROJECT, userId: MANAGER, projectRole: 'manager' },
  ]);
  // The member's own stopped session on a removed provider: an answer would
  // open it on a fresh box.
  await db.insert(projectSessions).values({
    sessionId: SESSION,
    accountId: ACCOUNT,
    projectId: PROJECT,
    branchName: SESSION,
    baseRef: 'main',
    agentName: AGENT,
    status: 'stopped',
    sandboxProvider: 'daytona',
    createdBy: MEMBER,
    visibility: 'private',
  });
  const t = await createAccountToken({
    accountId: ACCOUNT,
    userId: MEMBER,
    projectId: PROJECT,
    name: 'followup-agent-gate-test',
    agentGrant: null as any,
  });
  minted.push(t.tokenId);
  memberKey = t.secretKey;
});

afterAll(async () => {
  for (const tokenId of minted) {
    await db.execute(sql`delete from kortix.account_tokens where token_id = ${tokenId}`);
  }
  await db.delete(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.projectId, PROJECT));
  await db.delete(projectSessions).where(eq(projectSessions.projectId, PROJECT));
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
});

const post = (path: string, body: unknown) =>
  app.request(`/v1/projects/${PROJECT}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${memberKey}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

async function question(requestId: string) {
  const row = await recordPendingQuestion({
    accountId: ACCOUNT,
    projectId: PROJECT,
    sessionId: SESSION,
    requestId,
    questions: [{ question: 'Which report?', header: 'Report', options: [] }] as never,
    parkable: true,
  });
  return row!;
}

async function permission(requestId: string) {
  const row = await recordPendingPermission({
    accountId: ACCOUNT,
    projectId: PROJECT,
    sessionId: SESSION,
    surfaceSessionId: SESSION,
    requestId,
    runtimeSessionId: null,
    tool: 'bash',
    permission: 'bash',
    patterns: ['ls'],
    args: { command: 'ls' },
    argsHash: `hash-${requestId}`,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  return row!;
}

const queuedRows = async () =>
  (await db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.sessionId, SESSION))).length;

async function gateCode(res: Response): Promise<string> {
  const body = (await res.json().catch(() => ({}))) as { code?: string };
  return body.code ?? '';
}

describe('answer routes apply the agent gate before they claim the ask', () => {
  test('POST .../question: no grant → 403, the question stays open, nothing queued', async () => {
    await question('que_turn_route');
    const res = await post(`/sessions/${SESSION}/question`, { answers: [['the weekly one']] });
    expect(res.status).toBe(403);
    expect(await gateCode(res)).toMatch(AGENT_GATE);
    expect((await getOpenQuestion(SESSION))?.request_id).toBe('que_turn_route');
    expect(await queuedRows()).toBe(0);
  });

  test('POST /asks/question:<id>/answer: no grant → 403; a dismiss stays open', async () => {
    const open = await getOpenQuestion(SESSION);
    const res = await post(`/asks/question:${open!.id}/answer`, { answers: [['the weekly one']] });
    expect(res.status).toBe(403);
    expect(await gateCode(res)).toMatch(AGENT_GATE);
    expect((await getOpenQuestion(SESSION))?.id).toBe(open!.id);

    const dismissed = await post(`/asks/question:${open!.id}/answer`, { dismiss: true });
    expect(dismissed.status).toBe(200);
    expect(await getOpenQuestion(SESSION)).toBeNull();
    expect(await queuedRows()).toBe(0);
  });

  test('POST /asks/permission:<id>/answer: no grant → `once` 403; `reject` is recorded and wakes nothing', async () => {
    const ask = await permission('per_route');
    const allowed = await post(`/asks/permission:${ask.id}/answer`, { reply: 'once' });
    expect(allowed.status).toBe(403);
    expect(await gateCode(allowed)).toMatch(AGENT_GATE);
    expect((await getPendingPermission(PROJECT, ask.id))?.decision ?? null).toBeNull();

    const rejected = await post(`/asks/permission:${ask.id}/answer`, { reply: 'reject' });
    expect(rejected.status).toBe(200);
    expect(await rejected.json()).toEqual({ ok: true, delivery: 'recorded' });
    // The refusal stands, and nothing reaches the session: no queued message, no box.
    expect((await getPendingPermission(PROJECT, ask.id))?.decision).toBe('reject');
    expect(await queuedRows()).toBe(0);
  });

  test('POST /asks/access:<id>/answer: no grant → `allow` 403; `deny` is recorded and wakes nothing', async () => {
    const access = { connectors: ['gmail'], secrets: [] as string[] };
    const ask = await askColleagueAccess({
      accountId: ACCOUNT,
      projectId: PROJECT,
      sessionId: SESSION,
      surfaceSessionId: SESSION,
      title: 'Read the inbox',
      access,
      accessHash: colleagueAccessHash(access),
    });
    const allowed = await post(`/asks/access:${ask.id}/answer`, { decision: 'allow' });
    expect(allowed.status).toBe(403);
    expect(await gateCode(allowed)).toMatch(AGENT_GATE);
    expect((await getColleagueAccessAsk(PROJECT, ask.id))?.decision ?? null).toBeNull();

    const denied = await post(`/asks/access:${ask.id}/answer`, { decision: 'deny' });
    expect(denied.status).toBe(200);
    expect(await denied.json()).toEqual({ ok: true, delivery: 'recorded' });
    expect((await getColleagueAccessAsk(PROJECT, ask.id))?.decision).toBe('deny');
    expect(await queuedRows()).toBe(0);
  });

  test('with a grant on the session agent, the answer passes the gate', async () => {
    await upsertResourceGrant({
      accountId: ACCOUNT,
      projectId: PROJECT,
      resourceType: 'agent',
      resourceId: AGENT,
      principalType: 'member',
      principalId: MEMBER,
      grantedBy: MANAGER,
    });
    // A parked session refuses delivery at once, so the test proves the gate
    // and the claim without waiting on a box.
    await db.update(projectSessions).set({ status: 'failed' }).where(eq(projectSessions.sessionId, SESSION));
    await question('que_granted');
    const res = await post(`/sessions/${SESSION}/question`, { answers: [['the weekly one']] });
    expect(res.status).not.toBe(403);
    expect(await gateCode(res)).not.toMatch(AGENT_GATE);
    // Past the gate, the route claimed the question.
    expect(await getOpenQuestion(SESSION)).toBeNull();
  });
});
