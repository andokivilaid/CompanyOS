/** Real HTTP relay + PostgreSQL: promotion reports only a committed, eligible write.
 * Only outbound effects are replaced; the queue, turn ledger, auth and claim SQL are real.
 * The db-suites lane runs this file alone against a disposable migrated database.
 */
import { beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import { accountMembers, projectMembers, projectSessions, sessionLifecycleCommands, sessionSandboxes } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { interleave } from './helpers/interleave';
import { insertIntoView } from './helpers/compat-views';
import { localTestDatabaseUrl, seedProject, seedSession } from './helpers/integration-fixtures';
import { createAccountToken } from '../repositories/account-tokens';

const kicks: Array<{ idempotencyKey?: string; coalesce?: boolean }> = [];
const idle: string[] = [];
const pushes: string[] = [];
const settlements: string[] = [];
const realLifecycle = await import('../projects/session-lifecycle');
mock.module('../projects/session-lifecycle', () => ({
  ...realLifecycle,
  drainSessionLifecycleQueue: async (input: { idempotencyKey?: string }) => { kicks.push(input); },
}));
const realPush = await import('../notifications/session-push');
mock.module('../notifications/session-push', () => ({
  ...realPush,
  notifySessionEvent: async (event: { type: string }) => { pushes.push(event.type); },
}));
const realNotice = await import('../channels/core/session-notice');
mock.module('../channels/core/session-notice', () => ({
  ...realNotice,
  settleSessionChat: async (_sessionId: string, state: string) => { settlements.push(state); },
}));
const realRelay = await import('../channels/turn-relay');
mock.module('../channels/turn-relay', () => ({ ...realRelay, relayTurnEnd: async () => true }));
const realConvergence = await import('../projects/lib/config-convergence-triggers');
mock.module('../projects/lib/config-convergence-triggers', () => ({
  ...realConvergence,
  notifyTurnEnded: (sessionId: string) => { idle.push(sessionId); },
}));
mock.module('../projects/session-lifecycle/forwarded-strand-reconcile', () => ({
  reconcileForwardedTurnsAtEnd: async () => undefined,
}));
const realProjection = await import('../projects/lib/session-runtime-projection-refresh');
mock.module('../projects/lib/session-runtime-projection-refresh', () => ({
  ...realProjection,
  refreshRuntimeProjection: async () => ({ refreshed: false, reason: 'not_modified' }),
}));

const { app } = await import('../index');
const { beginSandboxTurn, acceptSandboxTurn } = await import('../projects/sandbox-turn-lifecycle');
const { promoteNextInboxRow, claimDueLifecycleCommands } = await import('../projects/session-lifecycle/store');
let project: Awaited<ReturnType<typeof seedProject>>;
let sessionId: string;
let secret: string;
const identity = { runtimeSessionId: 'root', messageId: 'msg_active' };
const future = new Date('2099-01-01T00:00:00.000Z');

beforeAll(async () => {
  localTestDatabaseUrl();
  project = await seedProject('turn-end-promotion');
});

beforeEach(async () => {
  kicks.length = idle.length = pushes.length = settlements.length = 0;
  const userId = crypto.randomUUID();
  await insertIntoView(db, accountMembers, { accountId: project.account_id, userId, accountRole: 'owner' });
  await insertIntoView(db, projectMembers, { accountId: project.account_id, projectId: project.project_id, userId, projectRole: 'manager' });
  sessionId = await seedSession(project, userId);
  // No transcript read/title generation for this synthetic turn.
  await db.update(projectSessions).set({ createdBy: null }).where(eq(projectSessions.sessionId, sessionId));
  await db.insert(sessionSandboxes).values({
    sandboxId: sessionId, sessionId, accountId: project.account_id, projectId: project.project_id, status: 'active',
  });
  const token = await createAccountToken({
    accountId: project.account_id, userId, projectId: project.project_id, sessionId, name: 'promotion-test',
  });
  secret = token.secretKey;
  const turnToken = crypto.randomUUID();
  expect(await beginSandboxTurn({ sandboxId: sessionId }, { token: turnToken, ...identity })).toBe('granted');
  expect(await acceptSandboxTurn({ sandboxId: sessionId }, turnToken, identity)).toBe(true);
});

async function enqueue(options: {
  session?: string;
  sentAt?: number;
  wire?: string;
  deferred?: boolean;
  held?: boolean;
  scheduled?: boolean;
} = {}) {
  const commandId = crypto.randomUUID();
  const idempotencyKey = `promotion:${commandId}`;
  const [row] = await db.insert(sessionLifecycleCommands).values({
    commandId,
    commandType: 'continue_session',
    accountId: project.account_id,
    projectId: project.project_id,
    sessionId: options.session ?? sessionId,
    idempotencyKey,
    status: 'queued',
    source: 'ui',
    payload: { text: 'synthetic prompt', clientMessageId: commandId, clientSentAtMs: options.sentAt ?? 1, wireMessageId: options.wire ?? 'msg_next' },
    result: {
      ...(options.deferred ? { admission_reason: 'turn_active' } : {}),
      admission_refusals: 64,
      ...(options.held ? { held: true } : {}),
    },
    availableAt: options.deferred || options.scheduled ? future : new Date(0),
  }).returning();
  return { ...row, idempotencyKey };
}

async function readRow(commandId: string) {
  const [row] = await db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.commandId, commandId));
  return row;
}

async function end(messageId = identity.messageId) {
  const res = await app.request(`/v1/workspaces/${project.project_id}/turn-stream`, {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      kind: 'turn_end', session_id: sessionId, status: 'idle',
      runtime_session_id: identity.runtimeSessionId, turn_message_id: messageId,
    }),
  });
  const body: unknown = await res.json();
  expect({ status: res.status, body }).toMatchObject({ status: 200 });
  return body;
}

const claim = (key: string) => claimDueLifecycleCommands({ workerId: 'promotion-test', limit: 1, idempotencyKey: key });

test('hold commits while promotion waits: no promotion, kick or suppressed idle completion', async () => {
  const row = await enqueue({ deferred: true });
  const follower = await enqueue({ deferred: true, sentAt: 2 });
  let holderPid = 0;
  const reply = await interleave(
    async (tx) => {
      const { rows } = await tx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      holderPid = rows[0].pid;
      await tx.query(`UPDATE kortix.session_lifecycle_commands
        SET result = result || '{"held":true}'::jsonb, available_at = $2
        WHERE command_id = $1::uuid`, [row.commandId, future]);
    },
    () => end(),
    'session_lifecycle_commands',
    async () => {
      // Prove the exact lock order, not a timing-dependent guess. No commit until the real promotion waits.
      // Other DB suites may also hold this table. Wait for THIS holder, not their lock.
      const deadline = Date.now() + 10_000;
      for (;;) {
        const waiting = await db.execute(sql`SELECT pid FROM pg_stat_activity
          WHERE datname = current_database() AND ${holderPid} = ANY(pg_blocking_pids(pid))
            AND query ILIKE '%update%session_lifecycle_commands%'`);
        if (waiting.length === 1) break;
        if (Date.now() >= deadline) throw new Error('terminal promotion did not wait for the hold transaction');
        await Bun.sleep(5);
      }
    },
  );
  expect(reply).toMatchObject({ queue_promoted: false, turn_completion: { outcome: 'closed' } });
  const held = await readRow(row.commandId);
  expect(held.result).toEqual({ admission_reason: 'turn_active', admission_refusals: 64, held: true });
  expect(held.availableAt).toEqual(future);
  expect((await readRow(follower.commandId)).availableAt).toEqual(future);
  expect(kicks).toEqual([]);
  expect(idle).toEqual([sessionId]);
  expect(pushes).toEqual(['completion']);
  expect(settlements).toEqual(['done']);
  expect(await claim(row.idempotencyKey)).toEqual([]);

  // A later valid end can wake the follower, but the same write must not skip to it during the race.
  expect(await end()).toMatchObject({ queue_promoted: true });
  expect(kicks).toEqual([{ idempotencyKey: follower.idempotencyKey, coalesce: false }]);
  expect((await readRow(follower.commandId)).result).toEqual({ admission_reason: 'turn_active' });
});

test('eligible heads promote in send order, including equal-time wire and command ties', async () => {
  const later = await enqueue({ deferred: true, sentAt: 20 });
  const wireLast = await enqueue({ deferred: true, sentAt: 10, wire: 'msg_z' });
  const tieA = await enqueue({ sentAt: 10, wire: 'msg_a' });
  const tieB = await enqueue({ sentAt: 10, wire: 'msg_a' });
  const ordered = [tieA, tieB].sort((a, b) => a.commandId < b.commandId ? -1 : 1);
  ordered.push(wireLast, later);
  for (const row of ordered) {
    expect(await promoteNextInboxRow(sessionId)).toBe(row.idempotencyKey);
    const promoted = await readRow(row.commandId);
    expect(promoted.availableAt.getTime()).toBeLessThanOrEqual(Date.now());
    expect(promoted.result).not.toHaveProperty('admission_refusals');
    const claimed = await claim(row.idempotencyKey);
    expect(claimed.map((item) => item.commandId)).toEqual([row.commandId]);
    await db.update(sessionLifecycleCommands).set({ status: 'succeeded' })
      .where(eq(sessionLifecycleCommands.commandId, row.commandId));
  }
  expect(await promoteNextInboxRow(sessionId)).toBeNull();
});

test('held, scheduled and unrelated rows stay untouched; identity mismatch cannot promote', async () => {
  const held = await enqueue({ deferred: true, held: true });
  const scheduled = await enqueue({ scheduled: true });
  const otherSession = await seedSession(project, crypto.randomUUID());
  const unrelated = await enqueue({ session: otherSession, deferred: true });
  const eligible = await enqueue({ deferred: true, sentAt: 10 });
  expect(await end('msg_other_turn')).toMatchObject({ queue_promoted: false, turn_completion: { outcome: 'identity_mismatch' } });
  expect(kicks).toEqual([]);
  expect((await readRow(eligible.commandId)).availableAt).toEqual(future);
  expect(await end()).toMatchObject({ queue_promoted: true, turn_completion: { outcome: 'closed' } });
  expect(kicks).toEqual([{ idempotencyKey: eligible.idempotencyKey, coalesce: false }]);
  expect(pushes).toEqual([]);
  expect(settlements).toEqual([]);
  for (const row of [held, scheduled, unrelated]) {
    expect((await readRow(row.commandId)).availableAt).toEqual(future);
    expect((await readRow(row.commandId)).result).toEqual(row.result);
    expect(await claim(row.idempotencyKey)).toEqual([]);
  }
  await db.update(sessionLifecycleCommands).set({ status: 'succeeded' })
    .where(eq(sessionLifecycleCommands.commandId, eligible.commandId));
  // Releasing the hold permits the next terminal relay to deliver this row normally.
  await db.update(sessionLifecycleCommands).set({ result: { admission_reason: 'turn_active', admission_refusals: 64 } })
    .where(eq(sessionLifecycleCommands.commandId, held.commandId));
  expect(await end()).toMatchObject({ queue_promoted: true });
  expect(kicks.at(-1)).toEqual({ idempotencyKey: held.idempotencyKey, coalesce: false });
  expect((await claim(held.idempotencyKey)).map((row) => row.commandId)).toEqual([held.commandId]);
});
