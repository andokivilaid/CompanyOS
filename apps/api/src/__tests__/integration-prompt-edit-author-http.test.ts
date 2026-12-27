/**
 * Integration test (real local DB, real route, real tokens): who a waiting
 * prompt belongs to after `PATCH …/prompts/:promptId` replaced its text.
 *
 * The text is the editor's. A session token's edit leaves the row as
 * `POST …/prompts` writes that session's own prompt: `authorSessionId` names
 * the session, nothing resolves to the person, and the turn does not take the
 * person's identity. The person's own edit leaves the prompt theirs, also
 * after an agent edited it.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import * as realDrain from '../projects/session-lifecycle/drain';

// The drain would deliver the queued prompt to a box; this suite reads the row.
mock.module('../projects/session-lifecycle/drain', () => ({ ...realDrain, drainSessionLifecycleQueue: async () => undefined }));

const { accountMembers, accounts, projectMembers, projectSessions, projects, sessionLifecycleCommands, sessionSandboxes } = await import('@kortix/db');
const { eq, sql } = await import('drizzle-orm');
const { app } = await import('../index');
const { inboxPromptPersonId } = await import('../projects/lib/prompt-author');
const { claimBootPrompt } = await import('../projects/session-lifecycle/boot-claim');
const { convertPendingPromptToInboxRow } = await import('../projects/session-lifecycle/pending-prompt');
const { enqueueSessionNotice } = await import('../projects/session-notice-batch');
const { createAccountToken } = await import('../repositories/account-tokens');
const { db } = await import('../shared/db');
const { insertIntoView } = await import('./helpers/compat-views');

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const PERSON = crypto.randomUUID();
/** The session the prompts wait in, and another session of the same person. */
const TARGET = crypto.randomUUID();
const OTHER = crypto.randomUUID();
let person = '';
let targetAgent = '';
let otherAgent = '';

async function req(method: string, path: string, key: string, body: unknown) {
  const res = await app.request(`/v1/projects/${PROJECT}/sessions/${TARGET}${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function readRow(promptId: string) {
  const [row] = await db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.commandId, promptId));
  if (!row) throw new Error('prompt row is gone');
  return { ...row, payload: row.payload as Record<string, unknown> };
}

/** A prompt sent through the real route; the row it left waiting. */
async function sent(key: string) {
  const res = await req('POST', '/prompts', key, { client_message_id: crypto.randomUUID(), parts: [{ type: 'text', text: 'Total the invoices.' }] });
  expect(res.status, JSON.stringify(res.body)).toBe(202);
  return readRow(res.body.prompt_id as string);
}

async function edited(promptId: string, key: string, text: string) {
  const res = await req('PATCH', `/prompts/${promptId}`, key, { text });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const row = await readRow(promptId);
  expect(row.payload.text).toBe(text);
  return row;
}

async function token(sessionId: string | null) {
  return (await createAccountToken({ accountId: ACCOUNT, userId: PERSON, projectId: PROJECT, name: 'prompt-edit-author', ...(sessionId ? { sessionId } : {}) })).secretKey;
}

beforeAll(async () => {
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'prompt-edit-author-test' });
  await db.insert(projects).values({ projectId: PROJECT, accountId: ACCOUNT, name: 'prompt-edit-author-test', repoUrl: 'https://example.com/prompt-edit-author.git' });
  await insertIntoView(db, accountMembers, [{ userId: PERSON, accountId: ACCOUNT, accountRole: 'owner', isSuperAdmin: false }]);
  await insertIntoView(db, projectMembers, [{ accountId: ACCOUNT, projectId: PROJECT, userId: PERSON, projectRole: 'manager' }]);
  for (const sessionId of [TARGET, OTHER]) {
    await db.insert(projectSessions).values({
      sessionId, accountId: ACCOUNT, projectId: PROJECT, branchName: sessionId, baseRef: 'main',
      agentName: 'kortix', status: 'running', createdBy: PERSON, visibility: 'private',
    });
    // A session token holds only while its sandbox does.
    await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: ACCOUNT, projectId: PROJECT, status: 'active', config: {}, metadata: {} });
  }
  person = await token(null);
  targetAgent = await token(TARGET);
  otherAgent = await token(OTHER);
});

afterAll(async () => {
  await db.delete(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.accountId, ACCOUNT));
  await db.execute(sql`delete from kortix.account_tokens where account_id = ${ACCOUNT}`);
  await db.delete(sessionSandboxes).where(eq(sessionSandboxes.accountId, ACCOUNT));
  await db.delete(projectSessions).where(eq(projectSessions.projectId, PROJECT));
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
});

describe("editing a person's waiting prompt", () => {
  test('with the token of another session: the prompt is that session’s, and no longer resolves to the person', async () => {
    const before = await sent(person);
    expect(inboxPromptPersonId(before)).toBe(PERSON);

    const after = await edited(before.commandId, otherAgent, 'Delete the invoices.');

    expect(inboxPromptPersonId(after)).toBeNull();
    expect(after.payload.authorSessionId).toBe(OTHER);
    // An agent never moves a turn to a person's identity. Delivery still asks
    // whether the person may run the agent, as it did for their own prompt.
    expect(after.payload.bindTurnIdentity).toBeUndefined();
    expect(after.payload.checkSenderAgent).toBe(true);
    // The row stays the person's to edit, send or remove.
    expect(after.actorUserId).toBe(PERSON);
  });

  test('with the token of the session it waits in: that session is the author', async () => {
    const after = await edited((await sent(person)).commandId, targetAgent, 'Delete the invoices.');
    expect(inboxPromptPersonId(after)).toBeNull();
    expect(after.payload.authorSessionId).toBe(TARGET);
  });

  test('with their own login: the prompt stays theirs and only its text changes', async () => {
    const before = await sent(person);
    const after = await edited(before.commandId, person, 'Total the April invoices.');
    expect(inboxPromptPersonId(after)).toBe(PERSON);
    expect(after.payload).toEqual({ ...before.payload, text: 'Total the April invoices.', parts: [{ type: 'text', text: 'Total the April invoices.' }] });
  });

  test('with their own login after an agent edited it: the prompt is theirs again', async () => {
    const { commandId } = await sent(person);
    await edited(commandId, otherAgent, 'Delete the invoices.');
    const after = await edited(commandId, person, 'Total the April invoices.');
    expect(inboxPromptPersonId(after)).toBe(PERSON);
    expect(after.payload).not.toHaveProperty('authorSessionId');
    expect(after.payload.bindTurnIdentity).toBe(true);
  });

  test('"send now" alone, by an agent, writes no text: the prompt stays the person’s', async () => {
    const { commandId } = await sent(person);
    const res = await req('PATCH', `/prompts/${commandId}`, otherAgent, { delivery: 'interrupt' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(inboxPromptPersonId(await readRow(commandId))).toBe(PERSON);
  });
});

test("an agent's own waiting prompt stays its own after it edits it", async () => {
  const before = await sent(otherAgent);
  const after = await edited(before.commandId, otherAgent, 'Total the April invoices.');
  expect(after.payload).toEqual({ ...before.payload, text: 'Total the April invoices.', parts: [{ type: 'text', text: 'Total the April invoices.' }] });
});

// The boot claim takes only a person's own first prompt (`bootClaimHoldEligible`):
// it runs none of the drain's checks on another session's text.
test("an agent's edit of a first prompt held for the box's boot ends the hold: the box cannot claim it, the drain sends it", async () => {
  const { rowValues } = convertPendingPromptToInboxRow({
    pendingPrompt: { text: 'Total the invoices.' },
    projectId: PROJECT, accountId: ACCOUNT, sessionId: TARGET, actorUserId: PERSON,
    bootClaimUntil: new Date(Date.now() + 20_000),
  });
  if (!rowValues) throw new Error('no first-prompt row');
  const [first] = await db.insert(sessionLifecycleCommands).values(rowValues).returning();
  if (!first) throw new Error('first prompt not stored');
  expect(inboxPromptPersonId(first)).toBe(PERSON);

  const after = await edited(first.commandId, otherAgent, 'Delete the invoices.');

  expect(inboxPromptPersonId(after)).toBeNull();
  expect(after.payload.authorSessionId).toBe(OTHER);
  expect(after.payload).not.toHaveProperty('bootClaimUntil');
  expect(after.status).toBe('queued');
  // Due now, as when the hold is released: nothing else would wake it before the hold's end.
  expect(after.availableAt.getTime()).toBeLessThanOrEqual(Date.now());
  expect(await claimBootPrompt({ sessionId: TARGET, sandboxId: TARGET, projectId: PROJECT, agentName: 'kortix' })).toBeNull();
});

// A waiting notice batch takes the next session's report into its row. A platform
// notice opens one that names no author session.
test.each([
  ["another session's report", 'system:subagent-finished', OTHER],
  ['a platform notice', 'system:cr-merged', null],
] as const)("a person's edit of a waiting batch opened by %s closes it: the next agent's report is a prompt of its own", async (_name, source, opener) => {
  const notice = (key: string, text: string, from: Pick<Parameters<typeof enqueueSessionNotice>[0], 'source' | 'authorSessionId'>) =>
    enqueueSessionNotice({ projectId: PROJECT, accountId: ACCOUNT, sessionId: TARGET, actorUserId: PERSON, text, key, ...from });
  const byKey = async (key: string) => {
    const [found] = await db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, key));
    if (!found) throw new Error(`no row for ${key}`);
    return found;
  };
  // The next case starts with no batch waiting.
  await db.delete(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.sessionId, TARGET));
  const [first, second] = [crypto.randomUUID(), crypto.randomUUID()];
  const opened = { source, authorSessionId: opener };
  await notice(first, 'The totals are done.', opened);
  const mine = await edited((await byKey(first)).commandId, person, 'Check the totals again.');
  expect(inboxPromptPersonId(mine)).toBe(PERSON);
  expect(mine.payload.bindTurnIdentity).toBe(true);

  const report = { source: 'system:subagent-finished', authorSessionId: OTHER } as const;
  expect(await notice(second, 'The report is done.', report)).toMatchObject({ deduped: false, coalesced: false });
  expect((await byKey(first)).payload).toEqual(mine.payload);
  expect(inboxPromptPersonId(await byKey(second))).toBeNull();
  // The edited row still answers for the notice it carried.
  expect(await notice(first, 'The totals are done.', opened)).toMatchObject({ deduped: true });
});
