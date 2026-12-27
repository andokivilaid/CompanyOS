/**
 * `POST .../restart` boots a box for the session's stored agent, so it applies
 * the agent grant that `POST .../start` applies (Strix CWE-863 on #13923).
 *
 * A session on a removed provider (Daytona) restarts on a fresh Platinum box
 * since #13923. Without this gate, a member whose grant on the session's agent
 * was withdrawn could restart an old session and get a live box running that
 * agent, with its secrets and a repository checkout, while `/start` refuses
 * them.
 */
import { describe, expect, test, beforeAll, afterAll } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import { accountMembers, accounts, projectMembers, projectSessions, projects, sessionSandboxes } from '@kortix/db';
import { db } from '../shared/db';
import { app } from '../index';
import { createAccountToken } from '../repositories/account-tokens';
import { upsertResourceGrant } from '../iam/resource-grants';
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
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'restart-agent-gate-test' });
  await db.insert(projects).values({
    projectId: PROJECT,
    accountId: ACCOUNT,
    name: 'restart-agent-gate-test-project',
    repoUrl: 'https://example.com/restart-agent-gate-test.git',
  });
  await insertIntoView(db, accountMembers, [
    { userId: MEMBER, accountId: ACCOUNT, accountRole: 'member', isSuperAdmin: false },
    { userId: MANAGER, accountId: ACCOUNT, accountRole: 'member', isSuperAdmin: false },
  ]);
  await insertIntoView(db, projectMembers, [
    { accountId: ACCOUNT, projectId: PROJECT, userId: MEMBER, projectRole: 'member' },
    { accountId: ACCOUNT, projectId: PROJECT, userId: MANAGER, projectRole: 'manager' },
  ]);
  // The member's own stopped session on a removed provider. The member holds no
  // grant on its agent (deny-by-default, or a grant withdrawn since).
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
    name: 'restart-agent-gate-test',
    agentGrant: null as any,
  });
  minted.push(t.tokenId);
  memberKey = t.secretKey;
});

afterAll(async () => {
  for (const tokenId of minted) {
    await db.execute(sql`delete from kortix.account_tokens where token_id = ${tokenId}`);
  }
  await db.delete(sessionSandboxes).where(eq(sessionSandboxes.projectId, PROJECT));
  await db.delete(projectSessions).where(eq(projectSessions.projectId, PROJECT));
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
});

const restart = () =>
  app.request(`/v1/projects/${PROJECT}/sessions/${SESSION}/restart`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${memberKey}` },
  });

describe('POST /restart applies the agent grant, as /start does', () => {
  test('a member without a grant on the session agent gets 403 and no box', async () => {
    const res = await restart();
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code?: string };
    // The agent gate's refusals: no grant on this agent, or on any agent.
    expect(body.code).toMatch(AGENT_GATE);

    const [row] = await db
      .select({ provider: projectSessions.sandboxProvider })
      .from(projectSessions)
      .where(eq(projectSessions.sessionId, SESSION));
    expect(row?.provider).toBe('daytona');
    const boxes = await db.select().from(sessionSandboxes).where(eq(sessionSandboxes.sessionId, SESSION));
    expect(boxes).toHaveLength(0);
  });

  test('with the grant, restart passes the agent gate', async () => {
    await upsertResourceGrant({
      accountId: ACCOUNT,
      projectId: PROJECT,
      resourceType: 'agent',
      resourceId: AGENT,
      principalType: 'member',
      principalId: MEMBER,
      grantedBy: MANAGER,
    });
    const res = await restart();
    const body = (await res.json().catch(() => ({}))) as { code?: string };
    expect(body.code ?? '').not.toMatch(AGENT_GATE);
    expect(res.status).not.toBe(403);
  });
});
