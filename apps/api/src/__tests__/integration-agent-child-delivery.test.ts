/**
 * Integration test (real local PostgreSQL): an agent's message to the private
 * session it spawned, after its own shared session was handed to a colleague.
 *
 * The parent session is shared with a colleague; the colleague's prompt binds
 * the parent's token to the colleague. The parent then prompts its own private
 * child. Admission accepts it on the agent's standing (it spawned the child).
 * Delivery forwards as the row's person, the colleague, who may not open the
 * owner's private child: the proxy gate refused it and the row dead-lettered,
 * while the agent had been told the message was accepted.
 *
 * Proved here against the real gate (`canAccessSandboxSession`):
 *   - the colleague alone is refused, and `deliveryCredentialBinding` then
 *     names the parent, whose binding the gate accepts;
 *   - every other row keeps no binding;
 *   - a dead-lettered agent message notifies its author once, and that notice
 *     never notifies anyone when it dead-letters itself.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accountMembers, accounts, projectSessions, projects } from '@kortix/db';
import { sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { canAccessSandboxSession } from '../shared/preview-ownership';
import { deliveryCredentialBinding } from '../projects/session-lifecycle/delivery-credential';
import { claimDueLifecycleCommands, enqueueContinueSessionCommand, markCommandFailed } from '../projects/session-lifecycle/store';
import { setNoticeBatchHoldForTests } from '../projects/session-notice-batch';
import { insertIntoView } from './helpers/compat-views';

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const COLLEAGUE = crypto.randomUUID();
/** The owner's agent session, shared with the colleague. */
const PARENT = crypto.randomUUID();
/** The owner's private child, spawned by PARENT. */
const CHILD = crypto.randomUUID();
/** Another private session of the owner, not spawned by PARENT. */
const UNRELATED = crypto.randomUUID();

type Rows = Array<Record<string, any>>;
const rowsOf = (result: unknown): Rows => ((result as { rows?: Rows }).rows ?? result) as Rows;

const gate = (userId: string, sessionId: string, boundCredentialSessionId: string | null) =>
  canAccessSandboxSession({
    sessionId,
    projectId: PROJECT,
    accountId: ACCOUNT,
    userId,
    callerSessionId: sessionId,
    boundCredentialSessionId,
  });

const binding = (authorSessionId: string | null, sessionId: string, userId: string, metadata: unknown) =>
  deliveryCredentialBinding({ authorSessionId, sessionId, projectId: PROJECT, accountId: ACCOUNT, userId, metadata });

beforeAll(async () => {
  // The notice row must not be delivered while this suite runs: no box exists.
  setNoticeBatchHoldForTests(3_600_000);
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'agent-child-delivery' });
  await insertIntoView(db, accountMembers, [
    { userId: OWNER, accountId: ACCOUNT, accountRole: 'owner' },
    { userId: COLLEAGUE, accountId: ACCOUNT, accountRole: 'member' },
  ]);
  await db.insert(projects).values({
    projectId: PROJECT,
    accountId: ACCOUNT,
    name: 'agent-child-delivery',
    repoUrl: 'https://example.test/agent-child-delivery.git',
  });
  await db.insert(projectSessions).values([
    { sessionId: PARENT, accountId: ACCOUNT, projectId: PROJECT, branchName: `s/${PARENT}`, createdBy: OWNER, visibility: 'restricted', status: 'running' },
    { sessionId: CHILD, accountId: ACCOUNT, projectId: PROJECT, branchName: `s/${CHILD}`, createdBy: OWNER, visibility: 'private', status: 'stopped', metadata: { spawned_by_session: PARENT } },
    { sessionId: UNRELATED, accountId: ACCOUNT, projectId: PROJECT, branchName: `s/${UNRELATED}`, createdBy: OWNER, visibility: 'private', status: 'stopped' },
  ]);
});

afterAll(async () => {
  setNoticeBatchHoldForTests(1_500);
  await db.execute(sql`DELETE FROM kortix.session_lifecycle_commands WHERE project_id = ${PROJECT}::uuid`);
  await db.execute(sql`DELETE FROM kortix.project_sessions WHERE project_id = ${PROJECT}::uuid`);
  await db.execute(sql`DELETE FROM kortix.projects WHERE project_id = ${PROJECT}::uuid`);
  await db.execute(sql`DELETE FROM kortix.account_members WHERE account_id = ${ACCOUNT}::uuid`);
  await db.execute(sql`DELETE FROM kortix.accounts WHERE account_id = ${ACCOUNT}::uuid`);
});

describe('the credential a delivery forwards under', () => {
  test('the colleague alone is refused by the gate: the delivery the old code made', async () => {
    expect(await gate(COLLEAGUE, CHILD, null)).toBe(false);
  });

  test("the parent's message to its own child forwards under the parent's binding, which the gate accepts", async () => {
    const bound = await binding(PARENT, CHILD, COLLEAGUE, { spawned_by_session: PARENT });
    expect(bound).toBe(PARENT);
    expect(await gate(COLLEAGUE, CHILD, bound)).toBe(true);
  });

  test('a person who may open the target keeps no binding: the delivery is unchanged', async () => {
    expect(await binding(PARENT, CHILD, OWNER, { spawned_by_session: PARENT })).toBeNull();
  });

  test('an author that did not spawn the target, or no author, never gets a binding', async () => {
    expect(await binding(PARENT, UNRELATED, COLLEAGUE, {})).toBeNull();
    expect(await gate(COLLEAGUE, UNRELATED, PARENT)).toBe(false);
    expect(await binding(null, CHILD, COLLEAGUE, { spawned_by_session: PARENT })).toBeNull();
  });
});

describe('a dead-lettered agent message', () => {
  async function deadLetter(idempotencyKey: string, error: string): Promise<void> {
    const [claimed] = await claimDueLifecycleCommands({
      workerId: 'agent-child-it', limit: 1, idempotencyKey, now: new Date(Date.now() + 7_200_000),
    });
    expect(claimed?.idempotencyKey).toBe(idempotencyKey);
    await markCommandFailed(claimed!, error, { retryable: false, attempts: claimed!.attempts, sessionId: claimed!.sessionId });
  }

  const rows = async (where: ReturnType<typeof sql>) => rowsOf(await db.execute(sql`
    SELECT command_id, idempotency_key, session_id, source, status, payload
      FROM kortix.session_lifecycle_commands WHERE project_id = ${PROJECT}::uuid AND ${where}`));

  test('is failed, and the agent that sent it hears that it never arrived', async () => {
    const { row } = await enqueueContinueSessionCommand({
      source: 'ui',
      projectId: PROJECT,
      accountId: ACCOUNT,
      sessionId: CHILD,
      actorUserId: COLLEAGUE,
      text: 'continue with step two',
      idempotencyKey: `agent-msg-${CHILD}`,
      clientMessageId: `agent-msg-${CHILD}`,
      authorSessionId: PARENT,
    });
    await deadLetter(row.idempotencyKey!, 'Not authorized to access this session');

    const [failed] = await rows(sql`command_id = ${row.commandId}::uuid`);
    expect(failed!.status).toBe('dead_lettered');

    const notices = await rows(sql`session_id = ${PARENT}`);
    expect(notices).toHaveLength(1);
    const notice = notices[0]!;
    expect(notice.idempotency_key).toBe(`undelivered:${row.commandId}`);
    expect(notice.source).toBe('system:peer-message');
    expect(notice.status).toBe('queued');
    expect(notice.payload.noticeBatch).toBe(true);
    expect(notice.payload.authorSessionId).toBe(CHILD);
    expect(notice.payload.parts[0].synthetic).toBe(true);
    expect(notice.payload.text).toContain(`session_id: ${CHILD}`);
    expect(notice.payload.text).toContain('reason: Not authorized to access this session');
  });

  test('a notice that dead-letters notifies no one: no ping-pong', async () => {
    const [notice] = await rows(sql`session_id = ${PARENT} AND status = 'queued'`);
    await deadLetter(notice!.idempotency_key, 'Not authorized to access this session');
    expect(await rows(sql`session_id = ${CHILD} AND idempotency_key LIKE 'undelivered:%'`)).toHaveLength(0);
  });

  test('a person\'s prompt (no author) notifies no one', async () => {
    const { row } = await enqueueContinueSessionCommand({
      source: 'ui',
      projectId: PROJECT,
      accountId: ACCOUNT,
      sessionId: UNRELATED,
      actorUserId: OWNER,
      text: 'hello',
      idempotencyKey: `person-msg-${UNRELATED}`,
      clientMessageId: `person-msg-${UNRELATED}`,
    });
    await deadLetter(row.idempotencyKey!, 'Not authorized to access this session');
    expect(await rows(sql`idempotency_key = ${`undelivered:${row.commandId}`}`)).toHaveLength(0);
  });
});
