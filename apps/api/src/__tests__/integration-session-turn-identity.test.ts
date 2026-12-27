/**
 * Integration test (real local DB): bindSessionTurnIdentity — the session token
 * acts as the person who started the current turn.
 *
 * One sandbox holds one Kortix credential for its whole life. When a second
 * member prompts a shared session, every call the agent makes in that turn
 * (authorization, LLM usage, git audit, personal resources) must act as that
 * member, not as whoever provisioned the sandbox.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { and, eq, sql } from 'drizzle-orm';
import { accountMemberships, accountTokens, accounts, projectSessions, projects } from '@kortix/db';
import { db } from '../shared/db';
import {
  bindSessionTurnIdentity,
  channelPrompterForOnBehalfOf,
  clearSessionOnBehalfOfForPrompt,
  ON_BEHALF_OF_CLEARED_KEY,
} from '../projects/lib/on-behalf-of';

const ACCOUNT = crypto.randomUUID();
const OTHER_ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const LAUNCHER = crypto.randomUUID();
const TAKER = crypto.randomUUID();
const SERVICE_ACCOUNT = crypto.randomUUID(); // not in auth.users, not a member

let n = 0;
/** A session LAUNCHER created. Shared (`project`) unless a test asks for a private one. */
async function seedSession(visibility: 'private' | 'project' = 'project'): Promise<string> {
  const sessionId = `turn-identity-${crypto.randomUUID()}`;
  await db.insert(projectSessions).values({
    sessionId,
    accountId: ACCOUNT,
    projectId: PROJECT,
    branchName: `kortix/${sessionId}`,
    createdBy: LAUNCHER,
    visibility,
  });
  return sessionId;
}

async function seedToken(
  sessionId: string,
  opts: { accountId?: string; revoked?: boolean } = {},
): Promise<string> {
  const tokenId = crypto.randomUUID();
  n += 1;
  await db.insert(accountTokens).values({
    tokenId,
    accountId: opts.accountId ?? ACCOUNT,
    userId: LAUNCHER,
    onBehalfOfUserId: LAUNCHER,
    name: `turn-${n}`,
    publicKey: `pk_turn_${n}_${tokenId.slice(0, 8)}`,
    secretKeyHash: `hash_turn_${n}_${tokenId.slice(0, 8)}`,
    projectId: opts.accountId ? null : PROJECT,
    sessionId,
    ...(opts.revoked ? { status: 'revoked' as const, revokedAt: new Date() } : {}),
  });
  return tokenId;
}

/** The service account of `agentName` in PROJECT (ensured). */
async function agentSa(agentName: string): Promise<string> {
  const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
  return ensureAgentServiceAccount({ accountId: ACCOUNT, projectId: PROJECT, agentName });
}

async function serviceAccountOf(tokenId: string): Promise<string | null> {
  const [row] = await db.select({ sa: accountTokens.serviceAccountId }).from(accountTokens).where(eq(accountTokens.tokenId, tokenId));
  return row?.sa ?? null;
}

async function identityOf(tokenId: string) {
  const [row] = await db
    .select({ userId: accountTokens.userId, onBehalfOf: accountTokens.onBehalfOfUserId })
    .from(accountTokens)
    .where(eq(accountTokens.tokenId, tokenId));
  return row;
}

async function clearedStampOf(sessionId: string): Promise<unknown> {
  const [row] = await db
    .select({ metadata: projectSessions.metadata })
    .from(projectSessions)
    .where(eq(projectSessions.sessionId, sessionId));
  return (row?.metadata as Record<string, unknown> | null)?.[ON_BEHALF_OF_CLEARED_KEY];
}

beforeAll(async () => {
  await db.execute(sql`
    insert into auth.users (id, email) values
      (${LAUNCHER}::uuid, ${`launcher-${LAUNCHER}@example.test`}),
      (${TAKER}::uuid, ${`taker-${TAKER}@example.test`})
  `);
  await db.insert(accounts).values([
    { accountId: ACCOUNT, name: 'turn-identity' },
    { accountId: OTHER_ACCOUNT, name: 'turn-identity-other' },
  ]);
  await db.insert(accountMemberships).values([
    { userId: LAUNCHER, accountId: ACCOUNT },
    { userId: TAKER, accountId: ACCOUNT },
  ]);
  await db.insert(projects).values({
    projectId: PROJECT,
    accountId: ACCOUNT,
    name: 'turn-identity',
    repoUrl: 'https://example.com/turn-identity.git',
  });
});

afterAll(async () => {
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT)); // cascades tokens, sessions, members
  await db.delete(accounts).where(eq(accounts.accountId, OTHER_ACCOUNT));
  await db.execute(sql`delete from auth.users where id in (${LAUNCHER}::uuid, ${TAKER}::uuid)`);
});

describe('bindSessionTurnIdentity', () => {
  test('a second member takes over: every live token of the session acts as them', async () => {
    const sessionId = await seedSession();
    const first = await seedToken(sessionId);
    const afterRestart = await seedToken(sessionId);

    expect(await bindSessionTurnIdentity({ accountId: ACCOUNT, sessionId, prompterUserId: TAKER })).toBe(true);

    expect(await identityOf(first)).toEqual({ userId: TAKER, onBehalfOf: TAKER });
    expect(await identityOf(afterRestart)).toEqual({ userId: TAKER, onBehalfOf: TAKER });
  });

  test('the launcher prompts again: the token acts as the launcher again', async () => {
    const sessionId = await seedSession();
    const token = await seedToken(sessionId);
    await bindSessionTurnIdentity({ accountId: ACCOUNT, sessionId, prompterUserId: TAKER });

    expect(await bindSessionTurnIdentity({ accountId: ACCOUNT, sessionId, prompterUserId: LAUNCHER })).toBe(true);
    expect(await identityOf(token)).toEqual({ userId: LAUNCHER, onBehalfOf: LAUNCHER });
  });

  test('the same member prompting again writes nothing', async () => {
    const sessionId = await seedSession();
    const token = await seedToken(sessionId);

    expect(await bindSessionTurnIdentity({ accountId: ACCOUNT, sessionId, prompterUserId: LAUNCHER })).toBe(false);
    expect(await identityOf(token)).toEqual({ userId: LAUNCHER, onBehalfOf: LAUNCHER });
  });

  test('a prompter who is not a member: the token names the agent itself, clears on_behalf_of, and stamps the session', async () => {
    const sessionId = await seedSession();
    const token = await seedToken(sessionId);

    expect(
      await bindSessionTurnIdentity({ accountId: ACCOUNT, sessionId, prompterUserId: SERVICE_ACCOUNT }),
    ).toBe(true);

    // The session's agent (`default`) gets its own service account; the launcher is gone.
    const sa = await agentSa('default');
    expect(await identityOf(token)).toEqual({ userId: sa, onBehalfOf: null });
    expect(await serviceAccountOf(token)).toBe(sa);
    expect(typeof (await clearedStampOf(sessionId))).toBe('string');
    // Already cleared: a second non-member turn writes nothing.
    expect(
      await bindSessionTurnIdentity({ accountId: ACCOUNT, sessionId, prompterUserId: SERVICE_ACCOUNT }),
    ).toBe(false);
  });

  test('a member turn after a clear restores on_behalf_of and removes the stamp', async () => {
    const sessionId = await seedSession();
    const token = await seedToken(sessionId);
    await bindSessionTurnIdentity({ accountId: ACCOUNT, sessionId, prompterUserId: SERVICE_ACCOUNT });

    expect(await bindSessionTurnIdentity({ accountId: ACCOUNT, sessionId, prompterUserId: TAKER })).toBe(true);

    expect(await identityOf(token)).toEqual({ userId: TAKER, onBehalfOf: TAKER });
    expect(await clearedStampOf(sessionId)).toBeUndefined();
  });

  test('revoked tokens, other sessions and other accounts are not touched', async () => {
    const sessionId = await seedSession();
    const neighbourSession = await seedSession();
    const revoked = await seedToken(sessionId, { revoked: true });
    const neighbour = await seedToken(neighbourSession);
    const foreign = await seedToken(sessionId, { accountId: OTHER_ACCOUNT });

    await bindSessionTurnIdentity({ accountId: ACCOUNT, sessionId, prompterUserId: TAKER });

    for (const tokenId of [revoked, neighbour, foreign]) {
      expect(await identityOf(tokenId)).toEqual({ userId: LAUNCHER, onBehalfOf: LAUNCHER });
    }
  });

  test('a member of ANOTHER account is not a member here: the token names the agent', async () => {
    const outsider = crypto.randomUUID();
    await db.execute(sql`insert into auth.users (id, email) values (${outsider}::uuid, ${`outsider-${outsider}@example.test`})`);
    await db.insert(accountMemberships).values({ userId: outsider, accountId: OTHER_ACCOUNT });
    try {
      const sessionId = await seedSession();
      const token = await seedToken(sessionId);

      await bindSessionTurnIdentity({ accountId: ACCOUNT, sessionId, prompterUserId: outsider });

      expect(await identityOf(token)).toEqual({ userId: await agentSa('default'), onBehalfOf: null });
    } finally {
      await db
        .delete(accountMemberships)
        .where(and(eq(accountMemberships.userId, outsider), eq(accountMemberships.accountId, OTHER_ACCOUNT)));
      await db.execute(sql`delete from auth.users where id = ${outsider}::uuid`);
    }
  });
});

// A private session is its creator's. Another member can still prompt it (an
// admin through oversight, a Slack thread participant): that turn runs and
// bills as them, but with NO personal accounts — neither theirs, which would
// land in a transcript the creator owns, nor the creator's, which they would
// then drive.
describe('bindSessionTurnIdentity on a private session', () => {
  test('a member who did not create it: user_id is theirs, on_behalf_of is cleared, the session is stamped and carries the reach mark', async () => {
    const sessionId = await seedSession('private');
    const token = await seedToken(sessionId);

    expect(await bindSessionTurnIdentity({ accountId: ACCOUNT, sessionId, prompterUserId: TAKER })).toBe(true);

    expect(await identityOf(token)).toEqual({ userId: TAKER, onBehalfOf: null });
    // One statement writes both to the session row: neither may be lost (drives/session-reach.ts).
    expect(typeof (await clearedStampOf(sessionId))).toBe('string');
    const [row] = await db.select({ at: projectSessions.reachedByOthersAt }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
    expect(row?.at).toBeInstanceOf(Date);
  });

  test('the creator prompts next: on_behalf_of is the creator again and the stamp is removed', async () => {
    const sessionId = await seedSession('private');
    const token = await seedToken(sessionId);
    await bindSessionTurnIdentity({ accountId: ACCOUNT, sessionId, prompterUserId: TAKER });

    expect(await bindSessionTurnIdentity({ accountId: ACCOUNT, sessionId, prompterUserId: LAUNCHER })).toBe(true);

    expect(await identityOf(token)).toEqual({ userId: LAUNCHER, onBehalfOf: LAUNCHER });
    expect(await clearedStampOf(sessionId)).toBeUndefined();
  });

  test('the same other member prompting again writes nothing', async () => {
    const sessionId = await seedSession('private');
    await seedToken(sessionId);
    await bindSessionTurnIdentity({ accountId: ACCOUNT, sessionId, prompterUserId: TAKER });

    expect(await bindSessionTurnIdentity({ accountId: ACCOUNT, sessionId, prompterUserId: TAKER })).toBe(false);
  });

  test('a private session with no recorded creator gives no member its personal accounts', async () => {
    const sessionId = await seedSession('private');
    await db.update(projectSessions).set({ createdBy: null }).where(eq(projectSessions.sessionId, sessionId));
    const token = await seedToken(sessionId);

    await bindSessionTurnIdentity({ accountId: ACCOUNT, sessionId, prompterUserId: LAUNCHER });

    expect(await identityOf(token)).toEqual({ userId: LAUNCHER, onBehalfOf: null });
  });
});

describe('automated turns', () => {
  test('a trigger fire clears on_behalf_of at delivery, names the agent, never the last prompter, and stamps the session', async () => {
    const sessionId = await seedSession();
    const token = await seedToken(sessionId);
    await bindSessionTurnIdentity({ accountId: ACCOUNT, sessionId, prompterUserId: TAKER });

    expect(
      channelPrompterForOnBehalfOf({
        source: 'trigger:cron',
        userId: null,
        slackRequiresUserIdentity: true,
        teamsRequiresUserIdentity: true,
      }),
    ).toBeNull();
    // continueSession's path for a `null` prompter.
    expect(await clearSessionOnBehalfOfForPrompt({ accountId: ACCOUNT, sessionId, prompterUserId: null })).toBe(true);

    expect(await identityOf(token)).toEqual({ userId: await agentSa('default'), onBehalfOf: null });
    expect(typeof (await clearedStampOf(sessionId))).toBe('string');
  });

  test('a second trigger fire on a session nobody drives writes nothing', async () => {
    const sessionId = await seedSession();
    await seedToken(sessionId);
    await clearSessionOnBehalfOfForPrompt({ accountId: ACCOUNT, sessionId, prompterUserId: null });
    expect(await clearSessionOnBehalfOfForPrompt({ accountId: ACCOUNT, sessionId, prompterUserId: null })).toBe(false);
  });
});

describe('an ungoverned agent token (no agents declared): nobody drives → the agent itself', () => {
  test('a trigger fire after a member prompted: user_id becomes the agent, never that member', async () => {
    const sessionId = await seedSession();
    const token = await seedToken(sessionId);
    const sa = await agentSa('default');
    await db.update(accountTokens).set({ serviceAccountId: sa }).where(eq(accountTokens.tokenId, token));
    await bindSessionTurnIdentity({ accountId: ACCOUNT, sessionId, prompterUserId: TAKER });

    expect(await clearSessionOnBehalfOfForPrompt({ accountId: ACCOUNT, sessionId, prompterUserId: null })).toBe(true);
    expect(await identityOf(token)).toEqual({ userId: sa, onBehalfOf: null });
  });
});

describe('a My Kortix token: it acts for its person only while that person drives it', () => {
  async function seedMyKortixToken(sessionId: string): Promise<string> {
    const token = await seedToken(sessionId);
    await db
      .update(accountTokens)
      .set({ agentGrant: { agent: 'mykortix', permissions: 'all', connectors: 'all' } })
      .where(eq(accountTokens.tokenId, token));
    return token;
  }

  test("a trigger fire: the token gets My Kortix's own service account and names it", async () => {
    const sessionId = await seedSession();
    const token = await seedMyKortixToken(sessionId);

    expect(await clearSessionOnBehalfOfForPrompt({ accountId: ACCOUNT, sessionId, prompterUserId: null })).toBe(true);

    const sa = await agentSa('mykortix');
    expect(await identityOf(token)).toEqual({ userId: sa, onBehalfOf: null });
    expect(await serviceAccountOf(token)).toBe(sa);
  });

  test('its person prompts next: the token names the person again and has no service account', async () => {
    const sessionId = await seedSession();
    const token = await seedMyKortixToken(sessionId);
    await clearSessionOnBehalfOfForPrompt({ accountId: ACCOUNT, sessionId, prompterUserId: null });

    expect(await bindSessionTurnIdentity({ accountId: ACCOUNT, sessionId, prompterUserId: LAUNCHER })).toBe(true);

    expect(await identityOf(token)).toEqual({ userId: LAUNCHER, onBehalfOf: LAUNCHER });
    expect(await serviceAccountOf(token)).toBeNull();
  });
});

describe("a governed agent's token: nobody asked → it names the agent itself, never a person", () => {
  async function seedAgentToken(sessionId: string): Promise<{ tokenId: string; agentSa: string }> {
    const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
    const agentSa = await ensureAgentServiceAccount({ accountId: ACCOUNT, projectId: PROJECT, agentName: 'outreach' });
    const tokenId = crypto.randomUUID();
    n += 1;
    await db.insert(accountTokens).values({
      tokenId,
      accountId: ACCOUNT,
      userId: LAUNCHER,
      onBehalfOfUserId: LAUNCHER,
      name: `turn-agent-${n}`,
      publicKey: `pk_turn_agent_${n}_${tokenId.slice(0, 8)}`,
      secretKeyHash: `hash_turn_agent_${n}_${tokenId.slice(0, 8)}`,
      projectId: PROJECT,
      sessionId,
      serviceAccountId: agentSa,
      agentGrant: { agent: 'outreach', permissions: ['project.read'], connectors: [] },
    });
    return { tokenId, agentSa };
  }

  test('a trigger fire: user_id becomes the agent, on_behalf_of is cleared', async () => {
    const sessionId = await seedSession();
    const { tokenId, agentSa } = await seedAgentToken(sessionId);
    expect(await clearSessionOnBehalfOfForPrompt({ accountId: ACCOUNT, sessionId, prompterUserId: null })).toBe(true);
    expect(await identityOf(tokenId)).toEqual({ userId: agentSa, onBehalfOf: null });
  });

  test('a prompter who is not a member: user_id becomes the agent, not the last member', async () => {
    const sessionId = await seedSession();
    const { tokenId, agentSa } = await seedAgentToken(sessionId);
    expect(await bindSessionTurnIdentity({ accountId: ACCOUNT, sessionId, prompterUserId: SERVICE_ACCOUNT })).toBe(true);
    expect(await identityOf(tokenId)).toEqual({ userId: agentSa, onBehalfOf: null });
  });

  test('a member prompts next: the token names that member again', async () => {
    const sessionId = await seedSession();
    const { tokenId } = await seedAgentToken(sessionId);
    await clearSessionOnBehalfOfForPrompt({ accountId: ACCOUNT, sessionId, prompterUserId: null });
    expect(await bindSessionTurnIdentity({ accountId: ACCOUNT, sessionId, prompterUserId: TAKER })).toBe(true);
    expect(await identityOf(tokenId)).toEqual({ userId: TAKER, onBehalfOf: TAKER });
  });
});
