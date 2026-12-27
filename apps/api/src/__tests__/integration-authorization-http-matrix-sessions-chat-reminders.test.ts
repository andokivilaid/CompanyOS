import { expect, mock } from 'bun:test';
import { agentChats, connectorCalls, projectSessions, projectTriggerRuntime } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { installOperationExecutor } from '../shared/in-process-caller';
// eslint-disable-next-line kortix-api/projects-surface -- Only approval wake-up is inert; the reminder is stored, never fired.
mock.module('../projects/session-lifecycle/drain', () => ({ drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');
type AuthorizationMatrixCell = import('./helpers/authorization-http-matrix').AuthorizationMatrixCell;
// eslint-disable-next-line kortix-api/projects-surface -- The fixture stores a reminder the way the routes do.
const { insertSessionReminder, newReminderId, parseReminderDraft, reminderSpec } = await import('../projects/lib/session-reminders');

// Observe the real route response without replacing auth or held-call dispatch.
// eslint-disable-next-line kortix-api/layers -- Integration test forwards approved calls to the assembled HTTP app.
const { app } = await import('../app');
let replayResponse: Response | null = null;
let replayCount = 0;
installOperationExecutor(async (request, env) => {
  replayCount++;
  const response = await app.fetch(request, env);
  replayResponse = response.clone();
  return response;
});

const CREATE = 'sessions.chatReminders.create';
const LIST = 'sessions.chatReminders.list';
const DELETE = 'sessions.chatReminders.delete';

/** A Bot chat whose current session is the caller's own session (a session caller), else a session nobody calls from. */
async function chat(cell: AuthorizationMatrixCell) {
  const sessionId = cell.sessionId ?? crypto.randomUUID();
  if (!cell.sessionId) await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
    branchName: sessionId, createdBy: cell.userId, agentName: 'fixture-agent', status: 'stopped', visibility: 'project' });
  else await db.update(projectSessions).set({ agentName: 'fixture-agent' }).where(eq(projectSessions.sessionId, sessionId));
  const [row] = await db.insert(agentChats).values({ projectId: cell.projectId, agentName: `fixture-${crypto.randomUUID()}`,
    userId: cell.userId, currentSessionId: sessionId, generation: 1, lastMessageSeq: 0 }).returning();
  if (!row) throw new Error('Missing local chat');
  const rows = () => db.select().from(projectTriggerRuntime)
    .where(and(eq(projectTriggerRuntime.projectId, cell.projectId), eq(projectTriggerRuntime.sessionId, sessionId)));
  return { sessionId, chatId: row.chatId, rows };
}

/** One stored reminder on `sessionId`, set the way the routes set it. */
async function stored(cell: AuthorizationMatrixCell, sessionId: string) {
  const now = new Date();
  const draft = parseReminderDraft({ prompt: 'Synthetic stored reminder', in: '2h' }, now);
  if ('error' in draft) throw new Error(draft.error);
  const spec = reminderSpec({ id: newReminderId(), sessionId, agent: 'fixture-agent', draft, now });
  await insertSessionReminder({ projectId: cell.projectId, spec, createdBy: cell.userId, firstFireAt: draft.firstFireAt, now });
  return spec.slug;
}

async function exercise(cell: AuthorizationMatrixCell, operation: string) {
  const fixture = await chat(cell);
  const writing = operation !== LIST;
  // List and delete act on a reminder that exists; create starts from none.
  const reminderId = operation === CREATE ? null : await stored(cell, fixture.sessionId);
  const params: Record<string, string> = { sessionId: fixture.sessionId, ...(operation !== CREATE && operation !== LIST && reminderId ? { reminderId } : {}) };
  const input = operation === CREATE ? { params, body: { prompt: 'Synthetic reminder', in: '10m' } } : { params };
  const okStatus = operation === CREATE ? 201 : 200;
  const expected =
    operation === CREATE
      ? { session_id: fixture.sessionId, prompt: 'Synthetic reminder', source_type: 'schedule', state: 'active', scheduling: { paused: false } }
      : operation === LIST
        ? { reminders: [expect.objectContaining({ id: reminderId, session_id: fixture.sessionId, prompt: 'Synthetic stored reminder' })] }
        : { ok: true };
  const before = await fixture.rows();
  const response = await cell.request(operation, input);
  let executed = false;
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const executionId = await cell.approvalId(response, operation);
    expect(await fixture.rows()).toEqual(before);
    expect(await db.select({ action: connectorCalls.actionPath, session: connectorCalls.sessionId })
      .from(connectorCalls).where(eq(connectorCalls.executionId, executionId)))
      .toEqual([{ action: `kortix.${operation}`, session: cell.sessionId }]);
    expect((await cell.resolve(executionId, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    const count = replayCount;
    replayResponse = null;
    await cell.runHeldCall(executionId);
    if (cell.role !== 'none' && cell.decision === 'approve') {
      expect(await cell.held(executionId)).toMatchObject({ state: 'ok' });
      if (!replayResponse) throw new Error('Missing approved HTTP response');
      const replay: Response = replayResponse;
      expect(replay.status).toBe(okStatus);
      expect(await replay.json()).toMatchObject(expected);
      expect(replayCount).toBe(count + 1);
      executed = true;
    } else {
      expect(await cell.held(executionId)).toMatchObject({ state: cell.role === 'none' ? 'held' : 'cancelled' });
      expect(replayCount).toBe(count);
    }
  } else {
    // Only the session's own token: a person and a service account are refused, whatever their role.
    const allowed = cell.sessionCaller && cell.role !== 'none';
    expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(allowed ? okStatus : 403);
    const output = await response.json();
    if (allowed) {
      expect(output).toMatchObject(expected);
      executed = true;
    } else if (cell.role !== 'none' || cell.caller === 'service-account') expect(output).toMatchObject({ code: 'bot_forbidden' });
    else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
  }

  const after = await fixture.rows();
  if (operation === CREATE && executed) {
    expect(after).toHaveLength(1);
    // No prompt author: the fire runs as the session's agent, on this session only.
    expect(after[0]).toMatchObject({ sessionId: fixture.sessionId, enabled: true, ownerUserId: cell.userId,
      scheduleSpec: { type: 'cron', agent: 'fixture-agent', promptTemplate: 'Synthetic reminder', sessionMode: 'pinned',
        pinnedSessionId: fixture.sessionId, reminder: { everySeconds: null } } });
    expect((after[0]!.scheduleSpec as { reminder?: { promptAuthorUserId?: string } }).reminder?.promptAuthorUserId).toBeUndefined();
  } else if (operation === DELETE && executed) expect(after).toEqual([]);
  else expect(after).toEqual(before);

  if (cell.sessionCaller && cell.policy === 'allow' && cell.role !== 'none') {
    // Another session of the same workspace is never the caller's own: refused before any write.
    const other = crypto.randomUUID();
    await db.insert(projectSessions).values({ sessionId: other, accountId: cell.accountId, projectId: cell.projectId,
      branchName: other, createdBy: cell.userId, agentName: 'fixture-agent', status: 'stopped', visibility: 'project' });
    const foreign = await cell.request(CREATE, { params: { sessionId: other }, body: { prompt: 'Synthetic cross-session reminder', in: '10m' } });
    expect(foreign.status).toBe(403);
    expect(await foreign.json()).toMatchObject({ code: 'bot_forbidden' });
    expect(await db.select().from(projectTriggerRuntime).where(eq(projectTriggerRuntime.sessionId, other))).toEqual([]);
    await db.delete(projectSessions).where(eq(projectSessions.sessionId, other));
    // A session that is no Bot chat sets no reminder here: the chat is gone, the session is the same.
    await db.delete(agentChats).where(eq(agentChats.chatId, fixture.chatId));
    const count = (await fixture.rows()).length;
    const plain = await cell.request(CREATE, { params: { sessionId: fixture.sessionId }, body: { prompt: 'Synthetic reminder outside a chat', in: '10m' } });
    expect(plain.status).toBe(404);
    expect(await plain.json()).toMatchObject({ code: 'bot_not_found' });
    expect(await fixture.rows()).toHaveLength(count);
  }
  await db.delete(projectTriggerRuntime).where(and(eq(projectTriggerRuntime.projectId, cell.projectId), eq(projectTriggerRuntime.sessionId, fixture.sessionId)));
  await db.delete(agentChats).where(eq(agentChats.chatId, fixture.chatId));
}

registerAuthorizationMatrix('sessions-chat-reminders', {
  [CREATE]: cell => exercise(cell, CREATE),
  [LIST]: cell => exercise(cell, LIST),
  [DELETE]: cell => exercise(cell, DELETE),
}, { metadata: { experimental: { kortix_v2_ux: true } } });
