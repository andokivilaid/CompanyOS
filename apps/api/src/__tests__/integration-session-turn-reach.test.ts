/**
 * Integration test (real local PostgreSQL): which queued turns mark a session
 * as reached by a person other than its creator (`continueSession`,
 * projects/lib/on-behalf-of.ts, drives/session-reach.ts). A marked session
 * never mounts its creator's personal folders again.
 *
 * Marks:
 * - a person's turn (`bindTurnIdentity`) for anyone but the creator: another
 *   member, an admin through oversight, a Bot chat participant;
 * - a turn no person starts: a trigger fire (`trigger:webhook`), an email;
 * - a peer message for another person, or from a session another person
 *   reaches;
 * - the notice of a finished subagent that another person reached;
 * - text of a reached session that a notice batch carries behind an earlier
 *   notice of another session (the batch row names every session it carries);
 * - a peer message of a reached session steered into a live turn
 *   (`deliverSteer`), before the box is asked.
 * A steer runs the same reach decision as a queued prompt (turn-reach.ts
 * `reachBeforeTurn`), and no bind: an email whose address owner is the
 * creator, and another member's prompt, mark the session; the creator's own
 * prompt marks nothing; a notice into a marked session whose box keeps the
 * creator's folder fails before the box is asked.
 * Marks nothing:
 * - the creator's own turn;
 * - a platform notice with fixed text (`system:connector-connected`,
 *   `system:cr-merged`, `system:auto-recovery`) and the session agent's own
 *   reminder (`trigger:reminder`);
 * - a goal prompt for the goal's creator (start, resume, verifier);
 * - a peer message for the creator from a session no other person reaches;
 * - the notice of a finished subagent of the creator that no other person
 *   reached.
 *
 * A person's words that reach the session with no author session and no bind
 * (an approval decision note, an answer to a question, a request-changes
 * note, a reaction, a secret submitted through a link, a goal answer queued
 * through the goal queue) mark it when that person is not its creator; the
 * creator's own mark nothing.
 *
 * A creator's folder that the box cannot drop (a synced box) refuses the
 * delivery: it throws, so the queue retries it, and the box's mount pass is
 * queued due now. On a marked session (the backfill marks sessions whose
 * boxes may still hold the folder) the creator's own delivery drops it too,
 * and so do the platform notices and the agent's own reminder, which mark
 * nothing; into an unmarked session these deliveries queue nothing.
 *
 * `openSession` (the /start path) fails, so no box is reached: the mark lands
 * before the wake.
 */
import { beforeAll, describe, expect, mock, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import { sessionLifecycleCommands } from '@kortix/db';
import * as realShared from '../projects/session-open';
import * as realTitle from '../projects/session-title-generate';
import { db } from '../shared/db';
import { seedProject, type SeededProject } from './helpers/integration-fixtures';

mock.module('../projects/session-open', () => ({
  ...realShared,
  openSession: async () => ({ stage: 'failed', sandbox: null, runtime_session_id: null }),
}));
mock.module('../projects/session-title-generate', () => ({ ...realTitle, generateSessionTitleFromFirstPrompt: async () => undefined }));

const { continueSession } = await import('../projects/session-lifecycle/continue-session');
const { deliverSteer } = await import('../projects/session-lifecycle/queued-continue-delivery');
const { drainSessionLifecycleQueue, enqueueContinueSessionCommand } = await import('../projects/session-lifecycle');
const { enqueueSessionNotice, setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');
const { ProvisionTimeline } = await import('../platform/services/provision-timeline');
type Command = Parameters<typeof continueSession>[0];

type Row = Record<string, unknown>;
const rows = (result: unknown) => ((result as { rows?: Row[] }).rows ?? result) as Row[];

let project: SeededProject;
const creator = crypto.randomUUID();
const other = crypto.randomUUID();

/** A private session of `creator`, parked, with a stopped box. */
async function privateSession(visibility: 'private' | 'project' = 'private'): Promise<string> {
  const sessionId = crypto.randomUUID();
  await db.execute(sql`
    insert into kortix.project_sessions
      (session_id, account_id, project_id, branch_name, agent_name, status, created_by, origin, visibility, metadata)
    values
      (${sessionId}, ${project.account_id}::uuid, ${project.project_id}::uuid, ${sessionId},
       'default', 'stopped'::kortix.project_session_status, ${creator}::uuid, 'user', ${visibility}, '{}'::jsonb)`);
  await db.execute(sql`
    insert into kortix.session_sandboxes
      (sandbox_id, session_id, account_id, project_id, external_id, provider, status, metadata)
    values
      (${sessionId}::uuid, ${sessionId}, ${project.account_id}::uuid, ${project.project_id}::uuid,
       ${`sbx_reach_${sessionId.slice(0, 8)}`}, 'daytona', 'stopped', '{}'::jsonb)`);
  return sessionId;
}

/** A private session of `creator` that another person reached before (it carries the mark). */
async function reachedSession(): Promise<string> {
  const sessionId = await privateSession();
  await db.execute(sql`update kortix.project_sessions set reached_by_others_at = now() where session_id = ${sessionId}`);
  return sessionId;
}

async function marked(sessionId: string): Promise<boolean> {
  const [row] = rows(await db.execute(sql`select reached_by_others_at is not null as marked from kortix.project_sessions where session_id = ${sessionId}`));
  return row!.marked as boolean;
}

/** Delivers one turn into a new private session of `creator`; answers whether the session is marked after it. */
async function deliver(command: Omit<Command, 'sessionId' | 'projectId' | 'text'>): Promise<boolean> {
  const sessionId = await privateSession();
  await continueSession({ sessionId, projectId: project.project_id, text: 'hello', ...command } as Command);
  // A person's bind runs alongside the wake: give it up to 2 s to land. Every other mark lands before the wake.
  for (let i = 0; command.bindTurnIdentity && i < 200 && !(await marked(sessionId)); i++) await Bun.sleep(10);
  return marked(sessionId);
}

beforeAll(async () => {
  project = await seedProject('session-turn-reach');
});
// The runner drops this file's database after the run (tests/bin/db-suites.ts): no cleanup.

describe('a turn for a person other than the creator marks the session', () => {
  test("another member's or an admin's prompt (bindTurnIdentity)", async () => {
    expect(await deliver({ source: 'ui', userId: other, bindTurnIdentity: true })).toBe(true);
  });

  test('a Bot chat participant (source bot, bindTurnIdentity)', async () => {
    expect(await deliver({ source: 'bot', userId: other, bindTurnIdentity: true })).toBe(true);
  });

  test('a trigger fire and an email: no person starts them', async () => {
    // The delivery's actor (the trigger's runner, the address's owner) is not the person the turn runs for.
    expect(await deliver({ source: 'trigger:webhook', userId: creator })).toBe(true);
    expect(await deliver({ source: 'email', userId: creator })).toBe(true);
  });

  test('a peer message for another person', async () => {
    expect(await deliver({ source: 'system:peer-message', userId: other, authorSessionId: await privateSession() })).toBe(true);
  });

  test('a peer message for the creator, from a session another person reaches', async () => {
    expect(await deliver({ source: 'system:peer-message', userId: creator, authorSessionId: await privateSession('project') })).toBe(true);
  });
});

describe('negative control: these turns mark nothing', () => {
  test("the creator's own prompt", async () => {
    expect(await deliver({ source: 'ui', userId: creator, bindTurnIdentity: true })).toBe(false);
  });

  test('a platform notice with fixed text, and the session agent\'s own reminder', async () => {
    for (const source of ['system:connector-connected', 'system:cr-merged', 'system:auto-recovery', 'trigger:reminder'] as const) {
      expect({ source, marked: await deliver({ source, userId: creator }) }).toEqual({ source, marked: false });
    }
  });

  test('a peer message for the creator from a private session no other person reaches', async () => {
    expect(await deliver({ source: 'system:peer-message', userId: creator, authorSessionId: await privateSession() })).toBe(false);
  });
});

describe("the creator's folder does not leave the box: the delivery is refused and retried", () => {
  test("a trigger fire into a private session whose synced box records the creator's folder: the delivery throws, the box's mount pass is queued due now", async () => {
    const sessionId = await privateSession();
    const { DRIVE_MOUNTS_METADATA_KEY } = await import('../drives/service');
    const record = { [DRIVE_MOUNTS_METADATA_KEY]: [{ driveId: crypto.randomUUID(), mountPath: '/drives/me', subdir: '/Users/synthetic', role: 'me' }], driveSync: true };
    await db.execute(sql`update kortix.session_sandboxes set metadata = ${JSON.stringify(record)}::jsonb where session_id = ${sessionId}`);
    const delivery = continueSession({ sessionId, projectId: project.project_id, text: 'hello', source: 'trigger:webhook', userId: creator } as Command);
    await expect(delivery).rejects.toThrow('is still in its box');
    expect(await marked(sessionId)).toBe(true);
    const [queued] = rows(await db.execute(sql`select not_before <= now() as due from kortix.drive_mount_revocations where sandbox_id = ${sessionId}::uuid`));
    expect(queued).toEqual({ due: true });
  });
});

/** Gives the session's box a synced record that holds the creator's folder (drives/sync.ts `isDriveSyncBox`). */
async function syncedCreatorFolder(sessionId: string): Promise<void> {
  const { DRIVE_MOUNTS_METADATA_KEY } = await import('../drives/service');
  const record = { [DRIVE_MOUNTS_METADATA_KEY]: [{ driveId: crypto.randomUUID(), mountPath: '/drives/me', subdir: '/Users/synthetic', role: 'me' }], driveSync: true };
  await db.execute(sql`update kortix.session_sandboxes set metadata = ${JSON.stringify(record)}::jsonb where session_id = ${sessionId}`);
}

async function passQueued(sessionId: string): Promise<boolean> {
  return rows(await db.execute(sql`select 1 from kortix.drive_mount_revocations where sandbox_id = ${sessionId}::uuid`)).length > 0;
}

describe("a person's words delivered with no author session and no bind", () => {
  test('an approval decision note by a person other than the creator, through the queue: the session is marked', async () => {
    const sessionId = await privateSession();
    const idempotencyKey = `approval-resume:synthetic-${sessionId}`;
    await enqueueContinueSessionCommand({
      source: 'system:approval-resume',
      projectId: project.project_id,
      accountId: project.account_id,
      sessionId,
      actorUserId: other,
      text: 'The call was approved. Note from the approver: go ahead.',
      idempotencyKey,
    });
    await drainSessionLifecycleQueue({ idempotencyKey, burst: false });
    expect(await marked(sessionId)).toBe(true);
  });

  test("the same note into a session whose synced box records the creator's folder: the folder must leave first, so the delivery is refused", async () => {
    const sessionId = await privateSession();
    await syncedCreatorFolder(sessionId);
    const delivery = continueSession({ sessionId, projectId: project.project_id, text: 'approved', source: 'system:approval-resume', userId: other } as Command);
    await expect(delivery).rejects.toThrow('is still in its box');
    expect(await marked(sessionId)).toBe(true);
    expect(await passQueued(sessionId)).toBe(true);
  });

  test('every other source that carries a person\'s words marks for another person', async () => {
    for (const source of ['ui', 'mobile', 'cli', 'system:secret-submitted'] as const) {
      expect({ source, marked: await deliver({ source, userId: other }) }).toEqual({ source, marked: true });
    }
  });

  test("a goal answer of a person other than the creator, through the goal queue (one recorded before only the creator answered, which the reconciler re-queues): the session is marked", async () => {
    const sessionId = await privateSession();
    const idempotencyKey = `goal-answer:synthetic-${sessionId}`;
    await enqueueContinueSessionCommand({
      source: 'system:goal',
      projectId: project.project_id,
      accountId: project.account_id,
      sessionId,
      actorUserId: other,
      text: 'Goal wake: /drives/me/Goals/synthetic. A person answered your question: EU only',
      idempotencyKey,
    });
    await drainSessionLifecycleQueue({ idempotencyKey, burst: false });
    expect(await marked(sessionId)).toBe(true);
  });

  test("negative control: the creator's own note, answer, secret or goal prompt marks nothing", async () => {
    for (const source of ['system:approval-resume', 'ui', 'system:secret-submitted', 'system:goal'] as const) {
      expect({ source, marked: await deliver({ source, userId: creator }) }).toEqual({ source, marked: false });
    }
  });
});

describe("the creator's delivery into a marked session", () => {
  test("the backfill marked the session and its synced box still records the creator's folder: the creator's own answer is refused until it leaves", async () => {
    const sessionId = await reachedSession();
    await syncedCreatorFolder(sessionId);
    const delivery = continueSession({ sessionId, projectId: project.project_id, text: 'my answer', source: 'ui', userId: creator } as Command);
    await expect(delivery).rejects.toThrow('is still in its box');
    expect(await passQueued(sessionId)).toBe(true);
  });

  test("negative control: an unmarked session's creator delivery queues nothing", async () => {
    const sessionId = await privateSession();
    await syncedCreatorFolder(sessionId);
    await continueSession({ sessionId, projectId: project.project_id, text: 'my answer', source: 'ui', userId: creator } as Command);
    expect(await marked(sessionId)).toBe(false);
    expect(await passQueued(sessionId)).toBe(false);
  });
});

describe("a turn that neither marks nor binds, and the creator's goal prompt, into a marked session", () => {
  const sources = ['system:connector-connected', 'system:cr-merged', 'system:goal', 'system:auto-recovery', 'trigger:reminder'] as const;

  test("a platform notice with fixed text, the creator's goal prompt and the session agent's own reminder: the creator's folder must leave first, so each delivery is refused", async () => {
    for (const source of sources) {
      const sessionId = await reachedSession();
      await syncedCreatorFolder(sessionId);
      const delivery = continueSession({ sessionId, projectId: project.project_id, text: 'notice', source, userId: creator } as Command);
      await expect(delivery, source).rejects.toThrow('is still in its box');
      expect({ source, queued: await passQueued(sessionId) }).toEqual({ source, queued: true });
    }
  });

  test('negative control: the same deliveries into an unmarked session mark nothing and queue nothing', async () => {
    for (const source of sources) {
      const sessionId = await privateSession();
      await syncedCreatorFolder(sessionId);
      await continueSession({ sessionId, projectId: project.project_id, text: 'notice', source, userId: creator } as Command);
      expect({ source, marked: await marked(sessionId), queued: await passQueued(sessionId) }).toEqual({ source, marked: false, queued: false });
    }
  });
});

describe('text another session wrote marks the session on every delivery path', () => {
  test('the notice of a finished subagent that another person reached marks its parent', async () => {
    expect(await deliver({ source: 'system:subagent-finished', userId: creator, authorSessionId: await reachedSession() })).toBe(true);
  });

  test("negative control: the notice of the creator's finished subagent that no other person reached marks nothing", async () => {
    expect(await deliver({ source: 'system:subagent-finished', userId: creator, authorSessionId: await privateSession() })).toBe(false);
  });

  /** Two notices for the creator into `sessionId`, batched into one row; answers the row's key. */
  async function batch(sessionId: string, authors: [string, string]): Promise<string> {
    let rowKey = '';
    for (const [i, author] of authors.entries()) {
      const queued = await enqueueSessionNotice({
        source: 'system:subagent-finished', projectId: project.project_id, accountId: project.account_id, sessionId,
        actorUserId: creator, text: `report ${i}`, key: `synthetic-notice:${sessionId}:${i}`, authorSessionId: author,
      });
      if (i === 0) rowKey = queued.rowKey;
      else expect(queued.coalesced).toBe(true);
    }
    return rowKey;
  }

  test("a notice batch: a reached child's report behind an unreached child's report marks the session when the batch is delivered", async () => {
    // The batch waits for the test, not for a timer.
    setNoticeBatchHoldForTests(600_000);
    const sessionId = await privateSession();
    const rowKey = await batch(sessionId, [await privateSession(), await reachedSession()]);
    // A second ago, not now(): the claim compares available_at (Postgres,
    // microseconds) with Date.now() (milliseconds), and a row made due in the
    // same millisecond as the drain was not due yet (flaky on Linux CI).
    await db.execute(sql`update kortix.session_lifecycle_commands set available_at = now() - interval '1 second' where idempotency_key = ${rowKey}`);
    await drainSessionLifecycleQueue({ idempotencyKey: rowKey, burst: false });
    expect(await marked(sessionId)).toBe(true);
  });

  test('a peer message of a reached session steered into a live turn of a private session marks it before the box is asked', async () => {
    setNoticeBatchHoldForTests(600_000);
    const sessionId = await privateSession();
    const author = await reachedSession();
    const { rowKey } = await enqueueSessionNotice({
      source: 'system:peer-message', projectId: project.project_id, accountId: project.account_id, sessionId,
      actorUserId: creator, text: 'a peer message', key: `synthetic-steer:${sessionId}`, authorSessionId: author,
    });
    const [row] = await db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, rowKey));
    const payload = row!.payload as unknown as Parameters<typeof deliverSteer>[1];
    expect(payload.delivery).toBe('steer');
    await deliverSteer(row!, payload, 'a peer message', 'msg_live_turn', new ProvisionTimeline('steer', 'deliver'));
    expect(await marked(sessionId)).toBe(true);
  });
});

describe('a steer into a live turn runs the reach decision of a queued prompt', () => {
  type SteerPayload = Parameters<typeof deliverSteer>[1];

  /** One row of `source` from `actor` into `sessionId`, steered into a live turn; answers the delivery status. */
  async function steer(sessionId: string, source: string, actor: string, extra: Partial<SteerPayload> = {}) {
    const idempotencyKey = `synthetic-steer:${source}:${sessionId}`;
    await enqueueContinueSessionCommand({
      source: source as Parameters<typeof enqueueContinueSessionCommand>[0]['source'],
      projectId: project.project_id, accountId: project.account_id, sessionId,
      actorUserId: actor, text: 'steered text', idempotencyKey,
    });
    const [row] = await db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, idempotencyKey));
    const payload = { ...(row!.payload as unknown as SteerPayload), ...extra };
    return deliverSteer(row!, payload, 'steered text', 'msg_live_turn', new ProvisionTimeline('steer', 'deliver'));
  }

  test("an email whose address owner is the creator, steered into the creator's turn: no person vouches for it, so the session is marked", async () => {
    const sessionId = await privateSession();
    await steer(sessionId, 'email', creator);
    expect(await marked(sessionId)).toBe(true);
  });

  test("another member's prompt (a bind, which a steer does not run) marks the session", async () => {
    const sessionId = await privateSession();
    await steer(sessionId, 'ui', other, { bindTurnIdentity: true });
    expect(await marked(sessionId)).toBe(true);
  });

  test("negative control: the creator's own prompt, steered, marks nothing and queues nothing", async () => {
    const sessionId = await privateSession();
    await syncedCreatorFolder(sessionId);
    await steer(sessionId, 'ui', creator, { bindTurnIdentity: true });
    expect({ marked: await marked(sessionId), queued: await passQueued(sessionId) }).toEqual({ marked: false, queued: false });
  });

  test("a fixed-text notice steered into a marked session whose synced box keeps the creator's folder: the steer fails before the box is asked, and the box's pass is queued", async () => {
    const sessionId = await reachedSession();
    await syncedCreatorFolder(sessionId);
    expect(await steer(sessionId, 'system:connector-connected', creator)).not.toBe('succeeded');
    expect(await passQueued(sessionId)).toBe(true);
  });
});
