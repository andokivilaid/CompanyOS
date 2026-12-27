/**
 * A person's queued prompt re-checks, at delivery, that its sender may still
 * run the agent the delivery will run (Strix CWE-863 on #13923).
 *
 * `POST /prompts` checks the agent when it queues a row. A row that waits
 * behind a turn, or comes back through "send now" or a retry, can outlive the
 * sender's grant. Since #13923 a session on a removed provider (Daytona) opens
 * on a fresh Platinum box, so an unchecked delivery would provision a box for
 * an agent the sender may no longer run.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { accountMembers, accounts, projectMembers, projectSessions, projects, sessionLifecycleCommands, sessionSandboxes } from '@kortix/db';
import { db } from '../shared/db';
import { upsertResourceGrant } from '../iam/resource-grants';
import { drainSessionLifecycleQueue } from '../projects/session-lifecycle/drain';
import { assertSenderMayRunAgent, deliveredAgent, pinnedSenderOverrides } from '../projects/session-lifecycle/delivery-agent-grant';
import { continuationOverrides } from '../projects/session-lifecycle/queued-continue-delivery';
import { PromptDeliveryRefused } from '../projects/session-lifecycle/prompt-delivery-refusal';
import { enqueueContinueSessionCommand } from '../projects/session-lifecycle/store';
import { deadLetterCause } from '../projects/session-lifecycle/dead-letter-cause';
import { insertIntoView } from './helpers/compat-views';

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const REVOKED_SESSION = crypto.randomUUID();
const SHARED_SESSION = crypto.randomUUID();
const FOLLOWUP_SESSION = crypto.randomUUID();
const PINNED_SESSION = crypto.randomUUID();
const MEMBER = crypto.randomUUID();
const OTHER_MEMBER = crypto.randomUUID();
const MANAGER = crypto.randomUUID();
const AGENT = 'kortix';
const OTHER_AGENT = 'reviewer';

let wire = 0;
/** A wire message id: `msg_` + 26 characters, unique per call. */
const nextWireId = () => `msg_0198f3a1b2c4AbCdEfGhIj${String(++wire).padStart(4, '0')}`;

/** A prompt `POST /prompts` queues: a person's (`bindTurnIdentity`), else an agent principal's. */
async function personPrompt(sessionId: string, actorUserId: string, overrides: Record<string, unknown>, byPerson = true) {
  const clientMessageId = `q_${crypto.randomUUID()}`;
  const { row } = await enqueueContinueSessionCommand({
    source: 'ui',
    projectId: PROJECT,
    accountId: ACCOUNT,
    sessionId,
    actorUserId,
    bindTurnIdentity: byPerson,
    text: 'say hi',
    idempotencyKey: `prompt:${sessionId}:${clientMessageId}`,
    clientMessageId,
    wireMessageId: nextWireId(),
    parts: [{ type: 'text', text: 'say hi' }],
    overrides: overrides as never,
  });
  return row;
}

async function session(sessionId: string, createdBy: string) {
  await db.insert(projectSessions).values({
    sessionId,
    accountId: ACCOUNT,
    projectId: PROJECT,
    branchName: sessionId,
    baseRef: 'main',
    agentName: AGENT,
    status: 'stopped',
    sandboxProvider: 'daytona',
    createdBy,
    visibility: 'project',
  });
}

const grant = (resourceId: string, principalId: string) =>
  upsertResourceGrant({
    accountId: ACCOUNT,
    projectId: PROJECT,
    resourceType: 'agent',
    resourceId,
    principalType: 'member',
    principalId,
    grantedBy: MANAGER,
  });

beforeAll(async () => {
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'queued-agent-grant-test' });
  await db.insert(projects).values({
    projectId: PROJECT,
    accountId: ACCOUNT,
    name: 'queued-agent-grant-test-project',
    repoUrl: 'https://example.com/queued-agent-grant-test.git',
  });
  await insertIntoView(db, accountMembers, [
    { userId: MEMBER, accountId: ACCOUNT, accountRole: 'member', isSuperAdmin: false },
    { userId: OTHER_MEMBER, accountId: ACCOUNT, accountRole: 'member', isSuperAdmin: false },
    { userId: MANAGER, accountId: ACCOUNT, accountRole: 'member', isSuperAdmin: false },
  ]);
  await insertIntoView(db, projectMembers, [
    { accountId: ACCOUNT, projectId: PROJECT, userId: MEMBER, projectRole: 'member' },
    { accountId: ACCOUNT, projectId: PROJECT, userId: OTHER_MEMBER, projectRole: 'member' },
    { accountId: ACCOUNT, projectId: PROJECT, userId: MANAGER, projectRole: 'manager' },
  ]);
  await session(REVOKED_SESSION, MEMBER);
  await session(SHARED_SESSION, MEMBER);
  await session(FOLLOWUP_SESSION, MEMBER);
  await session(PINNED_SESSION, MEMBER);
});

/** The session's saved agent moves, as `session-agent-switch.ts` moves it. */
async function switchedTo(sessionId: string, agentName: string) {
  await db.update(projectSessions).set({ agentName }).where(eq(projectSessions.sessionId, sessionId));
}

/** A person's answer queued as a follow-up, as `deliverThroughQueue` writes it for an app route. */
async function personFollowUp(sessionId: string, actorUserId: string, checkSenderAgent = true) {
  const { row } = await enqueueContinueSessionCommand({
    source: 'ui',
    projectId: PROJECT,
    accountId: ACCOUNT,
    sessionId,
    actorUserId,
    text: 'The person answered: the weekly one',
    idempotencyKey: `question:${sessionId}:${crypto.randomUUID()}`,
    parts: [{ type: 'text', text: 'The person answered: the weekly one', synthetic: true }] as never,
    checkSenderAgent,
    directFollowUp: true,
  });
  return row;
}

afterAll(async () => {
  await db.delete(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.projectId, PROJECT));
  await db.delete(sessionSandboxes).where(eq(sessionSandboxes.projectId, PROJECT));
  await db.delete(projectSessions).where(eq(projectSessions.projectId, PROJECT));
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
});

describe('a queued prompt re-checks its sender agent grant at delivery', () => {
  test('a sender without a grant on the session agent: the drain fails the row, no box', async () => {
    // Queued while allowed; the grant is gone (never given here) at delivery.
    const row = await personPrompt(REVOKED_SESSION, MEMBER, { model: { providerID: 'kortix', modelID: 'test' } });
    await drainSessionLifecycleQueue({ idempotencyKey: row.idempotencyKey! });

    const [after] = await db
      .select({ status: sessionLifecycleCommands.status, lastError: sessionLifecycleCommands.lastError })
      .from(sessionLifecycleCommands)
      .where(eq(sessionLifecycleCommands.commandId, row.commandId));
    expect(after?.status).toBe('dead_lettered');
    expect(after?.lastError).toMatch(/You don't have access to (the kortix agent|any agent)/);
    // A refused grant is the customer's state, not a platform fault: no error-level page.
    expect(deadLetterCause(after?.lastError)).toBe('customer_state');

    const [stored] = await db
      .select({ provider: projectSessions.sandboxProvider })
      .from(projectSessions)
      .where(eq(projectSessions.sessionId, REVOKED_SESSION));
    expect(stored?.provider).toBe('daytona');
    const boxes = await db.select().from(sessionSandboxes).where(eq(sessionSandboxes.sessionId, REVOKED_SESSION));
    expect(boxes).toHaveLength(0);
  });

  test('with a grant on the session agent, the sender passes', async () => {
    await grant(AGENT, MEMBER);
    const row = await personPrompt(SHARED_SESSION, MEMBER, { model: { providerID: 'kortix', modelID: 'test' } });
    await expect(
      assertSenderMayRunAgent(row, () => deliveredAgent(SHARED_SESSION, row.payload.overrides ?? undefined)),
    ).resolves.toBe(AGENT);
  });

  test("a prompt that names no agent is checked against the session's agent: a colleague switched it", async () => {
    // Another member switched the session to `reviewer` (KRTX-5912: a prompt
    // naming it moves the saved agent). A prompt that names no agent runs the
    // session's agent, so the gate asks about `reviewer`, which MEMBER may not run.
    await grant(OTHER_AGENT, OTHER_MEMBER);
    const own = await personPrompt(SHARED_SESSION, MEMBER, {});
    await personPrompt(SHARED_SESSION, OTHER_MEMBER, { agent: OTHER_AGENT, model: { providerID: 'kortix', modelID: 'test' } });
    await switchedTo(SHARED_SESSION, OTHER_AGENT);

    // No agent of its own, and none inherited from the colleague's row: the session's runs.
    expect(await deliveredAgent(SHARED_SESSION, own.payload.overrides ?? undefined)).toBeUndefined();
    const refused = await assertSenderMayRunAgent(own, () => deliveredAgent(SHARED_SESSION, own.payload.overrides ?? undefined))
      .then(() => null, (error: unknown) => error);
    expect(refused).toBeInstanceOf(PromptDeliveryRefused);
    expect((refused as PromptDeliveryRefused).status).toBe(403);
    expect((refused as PromptDeliveryRefused).code).toBe('agent_not_accessible');
  });

  test("a person's follow-up re-checks the agent at delivery: a colleague's newer prompt switched it, the drain refuses, no box", async () => {
    // MEMBER may run `kortix` (granted above): the answer route let the answer through.
    const answer = await personFollowUp(FOLLOWUP_SESSION, MEMBER);
    await expect(
      assertSenderMayRunAgent(answer, () => deliveredAgent(FOLLOWUP_SESSION, answer.payload.overrides ?? undefined)),
    ).resolves.toBe(AGENT);

    // Before delivery, a colleague's prompt names `reviewer` and switches the
    // session to it. The follow-up runs the session's agent, which MEMBER may not run.
    await personPrompt(FOLLOWUP_SESSION, OTHER_MEMBER, { agent: OTHER_AGENT, model: { providerID: 'kortix', modelID: 'test' } });
    await switchedTo(FOLLOWUP_SESSION, OTHER_AGENT);

    // The kick `deliverThroughQueue` sends: this row only, no sibling sweep.
    await drainSessionLifecycleQueue({ idempotencyKey: answer.idempotencyKey!, burst: false, coalesce: false });
    const [after] = await db
      .select({ status: sessionLifecycleCommands.status, lastError: sessionLifecycleCommands.lastError })
      .from(sessionLifecycleCommands)
      .where(eq(sessionLifecycleCommands.commandId, answer.commandId));
    expect(after?.status).toBe('dead_lettered');
    expect(after?.lastError).toMatch(/You don't have access to the reviewer agent/);
    const boxes = await db.select().from(sessionSandboxes).where(eq(sessionSandboxes.sessionId, FOLLOWUP_SESSION));
    expect(boxes).toHaveLength(0);
  });

  test('delivery runs the agent the check approved: a colleague prompt that lands after the check does not switch it', async () => {
    const answer = await personFollowUp(PINNED_SESSION, MEMBER);
    // The drain checks MEMBER against `kortix` and pins it on the row it delivers.
    const pinned = await pinnedSenderOverrides(answer, answer.payload.overrides ?? undefined);
    expect(pinned?.agent).toBe(AGENT);

    // Then, before delivery resolves its overrides, a colleague's prompt names `reviewer` and switches the session.
    await personPrompt(PINNED_SESSION, OTHER_MEMBER, { agent: OTHER_AGENT, model: { providerID: 'kortix', modelID: 'colleague' } });
    await switchedTo(PINNED_SESSION, OTHER_AGENT);
    // Delivery reads the overrides again (`deliverQueuedContinue`): the approved
    // agent stays; only the model follows the session's newest pick.
    const delivered = await continuationOverrides(PINNED_SESSION, pinned);
    expect(delivered?.agent).toBe(AGENT);
    expect(delivered?.model).toEqual({ providerID: 'kortix', modelID: 'colleague' });
    // Without the pin, the same read names no agent: delivery would run the session's, now `reviewer`.
    expect(await deliveredAgent(PINNED_SESSION, answer.payload.overrides ?? undefined)).toBeUndefined();
  });

  test('a row nobody is asked about keeps its own overrides', async () => {
    const row = await personFollowUp(PINNED_SESSION, MEMBER, false);
    const own = row.payload.overrides ?? undefined;
    expect(await pinnedSenderOverrides(row, own)).toBe(own);
  });

  test('a follow-up without the marker (a channel relay, a row from before the check) is not asked', async () => {
    const row = await personFollowUp(FOLLOWUP_SESSION, MEMBER, false);
    let asked = false;
    await assertSenderMayRunAgent(row, async () => {
      asked = true;
      return OTHER_AGENT;
    });
    expect(asked).toBe(false);
  });

  test('an agent principal posting into its own session is not asked: the route applied the delegation rule', async () => {
    const row = await personPrompt(SHARED_SESSION, MEMBER, { agent: OTHER_AGENT }, false);
    let asked = false;
    await assertSenderMayRunAgent(row, async () => {
      asked = true;
      return OTHER_AGENT;
    });
    expect(asked).toBe(false);
  });

  test('a row with no person (a trigger) is not asked: it is authorized where it is produced', async () => {
    const { row } = await enqueueContinueSessionCommand({
      source: 'trigger:cron',
      projectId: PROJECT,
      accountId: ACCOUNT,
      sessionId: SHARED_SESSION,
      actorUserId: MEMBER,
      text: 'scheduled run',
      idempotencyKey: `trigger:${SHARED_SESSION}:${crypto.randomUUID()}`,
      overrides: { agent: OTHER_AGENT } as never,
    });
    let asked = false;
    await assertSenderMayRunAgent(row, async () => {
      asked = true;
      return OTHER_AGENT;
    });
    expect(asked).toBe(false);
  });
});
