/** A confirmed computer stop must settle its chat worker even when no turn-end frame arrives. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accounts, projectSessions, projects, sessionLifecycleCommands, sessionSandboxes } from '@kortix/db';
import { agentChatMessages, agentChatRuns, agentChats } from '@kortix/db/schema';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { openThreadedAgentChat } from '../projects/lib/agent-bots/chat';
import { noteStoppedTurns } from '../projects/lib/agent-bots/messages';
import { finishAgentChatRun, loadChildRunCounts, recordAgentChatSessionRun, reopenAgentChatRun } from '../projects/lib/agent-bots/runs';
import { enqueueContinueSessionCommand } from '../projects/session-lifecycle/enqueue-commands';
import { holdInboxPrompts } from '../projects/session-lifecycle/inbox-rows';
import { transitionRuntime } from '../projects/session-lifecycle/status-transitions';
import { acceptSandboxTurn, beginSandboxTurn, completeSandboxTurn } from '../projects/sandbox-turn-lifecycle';
import { settleThreadWorkerTurn } from '../projects/lib/agent-bots/threads';
import { readSessionsWorking } from '../projects/lib/session-working-read';
import { db } from '../shared/db';

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const PERSON = crypto.randomUUID();
const STOPPED = crypto.randomUUID();
const RUNNING = crypto.randomUUID();
const NO_FRAME = crypto.randomUUID();
const COMPLETED = crypto.randomUUID();
const RESUMED = crypto.randomUUID();
const DECIDED = crypto.randomUUID();
const PENDING = ['queued', 'running', 'forwarded', 'delivered'].map((state) => ({ state, sessionId: crypto.randomUUID() }));
const STOP_AT = new Date('2026-12-01T10:00:00Z');
let chatId = '';

beforeAll(async () => {
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'chat-working-test' });
  await db.insert(projects).values({ splitPending: true, projectId: PROJECT, accountId: ACCOUNT, name: 'chat-working', repoUrl: 'file:///dev/null', metadata: { experimental: { kortix_v2_ux: true } } });
  const [chat] = await db.insert(agentChats).values({ projectId: PROJECT, agentName: 'mykortix', userId: PERSON }).returning();
  if (!chat) throw new Error('chat fixture missing');
  chatId = chat.chatId;
  for (const sessionId of [STOPPED, RUNNING, NO_FRAME, COMPLETED, RESUMED, DECIDED, ...PENDING.map(({ sessionId }) => sessionId)]) {
    await db.insert(projectSessions).values({ sessionId, accountId: ACCOUNT, projectId: PROJECT, branchName: sessionId, agentName: 'mykortix', status: 'running', createdBy: PERSON, visibility: 'private' });
    await recordAgentChatSessionRun({ chatId, sessionId, userId: PERSON, title: 'Synthetic task', threadRootId: crypto.randomUUID() });
  }
  for (const sessionId of [STOPPED, RUNNING, NO_FRAME, RESUMED, ...PENDING.map(({ sessionId }) => sessionId)]) {
    await db.insert(sessionSandboxes).values({
      sandboxId: sessionId, sessionId, projectId: PROJECT, accountId: ACCOUNT, status: 'active',
      metadata: { activeTurns: { [`turn-${sessionId}`]: { token: `turn-${sessionId}`, state: 'active', startedAtMs: Date.now() } } },
    });
  }
});

afterAll(async () => {
  await db.delete(projects).where(eq(projects.projectId, PROJECT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
});

async function stateOf(sessionId: string) {
  const chat = await openThreadedAgentChat(PROJECT, PERSON, 'mykortix');
  return chat.workers?.find((worker) => worker.session_id === sessionId)?.status;
}

const counts = () => loadChildRunCounts([chatId]);

describe('My Kortix chat working lifecycle', () => {
  test('a running thread is working; a completed turn clears it without removing another running thread', async () => {
    expect(await stateOf(RUNNING)).toBe('running');
    expect((await readSessionsWorking([RUNNING])).get(RUNNING)?.state).toBe('working');
    expect((await counts()).find((run) => run.sessionId === RUNNING)?.running).toBe(true);
    await settleThreadWorkerTurn(COMPLETED, { promoted: false, failed: false, reply: 'Done.' });
    expect(await stateOf(COMPLETED)).toBe('done');
    expect((await counts()).some((run) => run.sessionId === COMPLETED && run.running)).toBe(false);
    expect(await stateOf(RUNNING)).toBe('running');
  });

  test("a running thread's work began at its own newest ask, never at a message of another thread", async () => {
    const [run] = await db.select({ root: agentChatRuns.threadRootId }).from(agentChatRuns).where(eq(agentChatRuns.sessionId, RUNNING));
    const root = run?.root;
    if (!root) throw new Error('thread fixture missing');
    const other = crypto.randomUUID();
    const ask = { chatId, author: 'person', source: 'person', userId: PERSON, text: 'Synthetic ask' };
    const rows = [
      { ...ask, messageId: root, seq: 9001, createdAt: new Date('2026-12-01T08:00:00Z') },
      { ...ask, seq: 9002, threadRootId: root, createdAt: new Date('2026-12-01T08:30:00Z') },
      { ...ask, messageId: other, seq: 9003, createdAt: new Date('2026-12-01T09:00:00Z') },
      { ...ask, seq: 9004, threadRootId: other, createdAt: new Date('2026-12-01T09:30:00Z') },
    ];
    const stored = await db.insert(agentChatMessages).values(rows).returning({ messageId: agentChatMessages.messageId });
    try {
      expect((await counts()).find((entry) => entry.sessionId === RUNNING)?.askedAt).toEqual(new Date('2026-12-01T08:30:00Z'));
    } finally {
      await db.delete(agentChatMessages).where(inArray(agentChatMessages.messageId, stored.map((row) => row.messageId)));
    }
  });

  test('a finished worker that a decision wakes is working until its turn ends: no chat message reopens it', async () => {
    await db.insert(sessionSandboxes).values({ sandboxId: DECIDED, sessionId: DECIDED, projectId: PROJECT, accountId: ACCOUNT, status: 'active', metadata: {} });
    await finishAgentChatRun(DECIDED, 'done');
    expect(await stateOf(DECIDED)).toBe('done');
    const turn = { token: 'decided', runtimeSessionId: 'runtime-decided', messageId: 'message-decided' };
    const starting = async () => (await openThreadedAgentChat(PROJECT, PERSON, 'mykortix')).workers?.find((worker) => worker.session_id === DECIDED)?.starting;
    expect(await beginSandboxTurn({ sandboxId: DECIDED }, turn)).toBe('granted');
    expect(await stateOf(DECIDED)).toBe('running');
    // On its way to the runtime: no model works yet. Accepted: it does.
    expect(await starting()).toBe(true);
    expect(await acceptSandboxTurn({ sandboxId: DECIDED }, turn.token)).toBe(true);
    expect(await starting()).toBeUndefined();
    expect((await completeSandboxTurn(DECIDED, 'idle', turn)).closedTurnCount).toBe(1);
    expect(await stateOf(DECIDED)).toBe('done');
  });

  test('a delayed confirmed stop preserves its notice without settling a resumed turn in the same session', async () => {
    const stoppedTurn = { token: 'stopped-turn', state: 'active', runtimeSessionId: 'stopped-runtime', messageId: 'stopped-message', startedAtMs: 1 };
    const captured = { activeTurns: { 'stopped-turn': stoppedTurn } };
    await db.update(projectSessions).set({ status: 'stopped' }).where(eq(projectSessions.sessionId, RESUMED));
    await db.update(sessionSandboxes).set({ status: 'stopped', metadata: { stoppedAt: STOP_AT.toISOString() } }).where(eq(sessionSandboxes.sessionId, RESUMED));
    let pending: Promise<void> | undefined;
    await db.transaction(async (tx) => {
      // Match lifecycle lock order. The rejected code instead waits on the run.
      await tx.select().from(projectSessions).where(eq(projectSessions.sessionId, RESUMED)).for('update');
      await tx.select().from(agentChatRuns).where(eq(agentChatRuns.sessionId, RESUMED)).for('update');
      pending = noteStoppedTurns(RESUMED, captured, STOP_AT);
      let blocked = false;
      for (let attempt = 0; attempt < 200; attempt++) {
        const [row] = await tx.execute<{ blocked: boolean }>(sql`
          select exists (
            select 1 from pg_stat_activity
             where datname = current_database()
               and pg_backend_pid() = any(pg_blocking_pids(pid))
          ) as blocked`);
        if (row?.blocked) { blocked = true; break; }
        await Bun.sleep(5);
      }
      expect(blocked).toBe(true);
      await tx.update(projectSessions).set({ status: 'running' }).where(eq(projectSessions.sessionId, RESUMED));
      await tx.update(sessionSandboxes).set({ status: 'active', metadata: { activeTurns: { resumed: { token: 'resumed', state: 'active', messageId: 'message-resumed', startedAtMs: Date.now() } } } }).where(eq(sessionSandboxes.sessionId, RESUMED));
    });
    await pending;
    expect((await readSessionsWorking([RESUMED])).get(RESUMED)?.state).toBe('working');
    expect(await stateOf(RESUMED)).toBe('running');
    // The historical stopped turn still needs its notice, even after a newer
    // wake wins the settlement lock.
    const [run] = await db.select().from(agentChatRuns).where(eq(agentChatRuns.sessionId, RESUMED));
    if (!run?.threadRootId) throw new Error('resumed thread fixture missing');
    const notices = await db.select().from(agentChatMessages).where(and(
      eq(agentChatMessages.chatId, chatId), eq(agentChatMessages.threadRootId, run.threadRootId),
    ));
    expect(notices.map(({ source, text }) => ({ source, text }))).toEqual([
      { source: 'notice', text: 'Stopped before it finished. Reply to go on.' },
    ]);
    // Replaying Stop cannot duplicate the old notice or settle the new turn.
    await noteStoppedTurns(RESUMED, captured, STOP_AT);
    expect(await db.select().from(agentChatMessages).where(and(
      eq(agentChatMessages.chatId, chatId), eq(agentChatMessages.threadRootId, run.threadRootId),
    ))).toEqual(notices);
    expect((await readSessionsWorking([RESUMED])).get(RESUMED)?.state).toBe('working');
    expect(await stateOf(RESUMED)).toBe('running');
  });

  test('an old stop callback cannot settle a later stopped generation of the same session', async () => {
    await db.update(projectSessions).set({ status: 'stopped' }).where(eq(projectSessions.sessionId, RESUMED));
    const later = new Date(STOP_AT.getTime() + 1_000);
    await db.update(sessionSandboxes).set({ status: 'stopped', metadata: { stoppedAt: later.toISOString() } }).where(eq(sessionSandboxes.sessionId, RESUMED));
    await noteStoppedTurns(RESUMED, {}, STOP_AT);
    expect(await stateOf(RESUMED)).toBe('running');
    // A wake keeps status=stopped while its provider start is in flight.
    await db.update(sessionSandboxes).set({ metadata: { stoppedAt: later.toISOString(), runtimeWakeId: 'new-wake' } }).where(eq(sessionSandboxes.sessionId, RESUMED));
    await noteStoppedTurns(RESUMED, {}, later);
    expect(await stateOf(RESUMED)).toBe('running');
    await db.update(sessionSandboxes).set({ metadata: { stoppedAt: later.toISOString() } }).where(eq(sessionSandboxes.sessionId, RESUMED));
    await noteStoppedTurns(RESUMED, {}, later);
    expect(await stateOf(RESUMED)).toBe('done');
  });

  test.each(PENDING)('a delayed stop preserves a $state reply accepted before the runtime wake', async ({ state, sessionId }) => {
      await db.update(projectSessions).set({ status: 'stopped' }).where(eq(projectSessions.sessionId, sessionId));
      await db.update(sessionSandboxes).set({ status: 'stopped', metadata: { stoppedAt: STOP_AT.toISOString() } }).where(eq(sessionSandboxes.sessionId, sessionId));
      await finishAgentChatRun(sessionId, 'done');
      const { row } = await enqueueContinueSessionCommand({
        source: 'bot', projectId: PROJECT, accountId: ACCOUNT, sessionId,
        actorUserId: PERSON, text: 'Continue the synthetic task.', delivery: 'steer',
        bindTurnIdentity: true, idempotencyKey: `agent-chat:msg:${crypto.randomUUID()}`,
      });
      await reopenAgentChatRun({ experimental: { kortix_v2_ux: true } }, sessionId);
      if (state !== 'queued') {
        await db.update(sessionLifecycleCommands).set({
          status: state === 'running' ? 'running' : 'succeeded',
          result: state === 'running' ? {} : { status: state }, updatedAt: new Date(),
        }).where(eq(sessionLifecycleCommands.commandId, row.commandId));
      }
      await noteStoppedTurns(sessionId, {}, STOP_AT);
      expect(await stateOf(sessionId)).toBe('running');
      expect(await transitionRuntime({ sessionId, sandboxId: sessionId, session: 'wake', sandbox: 'wake', at: new Date() })).not.toBeNull();
      const turn = { token: `reply-${state}`, runtimeSessionId: `runtime-${state}`, messageId: `message-${state}` };
      expect(await beginSandboxTurn({ sandboxId: sessionId }, turn)).toBe('granted');
      expect((await readSessionsWorking([sessionId])).get(sessionId)?.state).toBe('working');
      expect(await stateOf(sessionId)).toBe('running');
  });

  test('a stopped worker clears Working without its runtime end frame, also on a repeated stop and reopen', async () => {
    expect(await stateOf(STOPPED)).toBe('running');
    await db.update(projectSessions).set({ status: 'stopped' }).where(eq(projectSessions.sessionId, STOPPED));
    await db.update(sessionSandboxes).set({ status: 'stopped', metadata: { stoppedAt: STOP_AT.toISOString() } }).where(eq(sessionSandboxes.sessionId, STOPPED));
    expect((await readSessionsWorking([STOPPED])).get(STOPPED)?.state).toBe('idle');
    const turn = { token: 'synthetic-stop', state: 'active', runtimeSessionId: 'runtime-stop', messageId: 'message-stop', startedAtMs: 1 };
    await noteStoppedTurns(STOPPED, { activeTurns: { 'synthetic-stop': turn } }, STOP_AT);
    expect(await stateOf(STOPPED)).toBe('done');
    expect((await counts()).some((run) => run.sessionId === STOPPED && run.running)).toBe(false);
    await noteStoppedTurns(STOPPED, { activeTurns: { 'synthetic-stop': turn } }, STOP_AT);
    expect(await stateOf(STOPPED)).toBe('done');
    expect(await stateOf(RUNNING)).toBe('running');
  });

  test('a stopped worker with no captured turn identity still settles its running row', async () => {
    await db.update(projectSessions).set({ status: 'stopped' }).where(eq(projectSessions.sessionId, NO_FRAME));
    await db.update(sessionSandboxes).set({ status: 'stopped', metadata: { stoppedAt: STOP_AT.toISOString() } }).where(eq(sessionSandboxes.sessionId, NO_FRAME));
    await enqueueContinueSessionCommand({
      source: 'ui', projectId: PROJECT, accountId: ACCOUNT, sessionId: NO_FRAME,
      actorUserId: PERSON, text: 'Held before stop.', clientMessageId: crypto.randomUUID(),
    });
    await holdInboxPrompts(NO_FRAME, true);
    // Each Stop mark excludes older work, including a delivery claimed before Stop.
    for (const result of [{ held: true }, { stop_paused: true }, {}]) {
      await db.update(sessionLifecycleCommands).set({ status: 'running', result, payload: Object.keys(result).length ? {} : { stopPausedOnDelivery: true } })
        .where(eq(sessionLifecycleCommands.sessionId, NO_FRAME));
      await noteStoppedTurns(NO_FRAME, {}, STOP_AT);
      expect(await stateOf(NO_FRAME)).toBe('done');
      await reopenAgentChatRun({ experimental: { kortix_v2_ux: true } }, NO_FRAME);
    }
    await db.update(sessionLifecycleCommands).set({ status: 'succeeded', result: { status: 'delivered' }, payload: {}, createdAt: new Date(STOP_AT.getTime() - 1), updatedAt: new Date() })
      .where(eq(sessionLifecycleCommands.sessionId, NO_FRAME));
    expect((await readSessionsWorking([NO_FRAME])).get(NO_FRAME)?.state).toBe('idle');
    await noteStoppedTurns(NO_FRAME, {}, STOP_AT);
    expect(await stateOf(NO_FRAME)).toBe('done');
    expect(await stateOf(RUNNING)).toBe('running');
    const [run] = await db.select().from(agentChatRuns).where(eq(agentChatRuns.sessionId, NO_FRAME));
    expect(run?.finishedAt).toBeInstanceOf(Date);
  });
});
