import { expect } from 'bun:test';
import { agentChatTasks, agentChats, connectorActions, connectorCalls, connectors, projectSessions } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { installOperationExecutor } from '../shared/in-process-caller';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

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

const OPERATION = 'sessions.chatSuggestions.create';
const TITLE = 'Review the synthetic invoices';
const BRIEF = 'List the synthetic invoices past their due date.';

/** A chat whose current session is the caller's session (or a new one for a caller with no session). */
async function chat(cell: AuthorizationMatrixCell) {
  const sessionId = cell.sessionId ?? crypto.randomUUID();
  if (!cell.sessionId) await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
    branchName: sessionId, createdBy: cell.userId, status: 'stopped', visibility: 'project' });
  const [row] = await db.insert(agentChats).values({ projectId: cell.projectId, agentName: `fixture-${crypto.randomUUID()}`,
    userId: cell.userId, currentSessionId: sessionId, generation: 1 }).returning();
  if (!row) throw new Error('Missing local chat');
  return { sessionId, chatId: row.chatId, agentName: row.agentName,
    rows: () => db.select().from(agentChatTasks).where(eq(agentChatTasks.chatId, row.chatId)) };
}

async function exercise(cell: AuthorizationMatrixCell) {
  const fixture = await chat(cell);
  const suggestionId = crypto.randomUUID();
  const expected = { created: true, task: { task_id: suggestionId, bot_id: fixture.agentName, title: TITLE, origin: 'suggestion',
    state: 'suggested', status: 'suggested', session_id: null } };
  const input = { params: { sessionId: fixture.sessionId }, body: { suggestion_id: suggestionId, title: TITLE, brief: BRIEF } };
  const response = await cell.request(OPERATION, input);
  let executed = false;
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation: OPERATION });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const executionId = await cell.approvalId(response, OPERATION);
    // A held call records nothing until a person approves it.
    expect(await fixture.rows()).toEqual([]);
    expect(await db.select({ action: connectorCalls.actionPath, session: connectorCalls.sessionId })
      .from(connectorCalls).where(eq(connectorCalls.executionId, executionId)))
      .toEqual([{ action: `kortix.${OPERATION}`, session: cell.sessionId }]);
    expect((await cell.resolve(executionId, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    const count = replayCount;
    replayResponse = null;
    await cell.runHeldCall(executionId);
    if (cell.role !== 'none' && cell.decision === 'approve') {
      expect(await cell.held(executionId)).toMatchObject({ state: 'ok' });
      if (!replayResponse) throw new Error('Missing approved HTTP response');
      const replay: Response = replayResponse;
      expect(replay.status).toBe(201);
      expect(await replay.json()).toMatchObject(expected);
      expect(replayCount).toBe(count + 1);
      executed = true;
    } else {
      expect(await cell.held(executionId)).toMatchObject({ state: cell.role === 'none' ? 'held' : 'cancelled' });
      expect(replayCount).toBe(count);
    }
    // A second run of the same held call records nothing more.
    const afterRun = replayCount;
    await cell.runHeldCall(executionId);
    expect(replayCount).toBe(afterRun);
  } else {
    const allowed = cell.sessionCaller && cell.role !== 'none';
    expect(response.status, `${OPERATION}/${cell.caller}/${cell.role}`).toBe(allowed ? 201 : 403);
    const output = await response.json();
    if (allowed) {
      expect(output).toMatchObject(expected);
      executed = true;
    } else if (cell.role !== 'none' || cell.caller === 'service-account') expect(output).toMatchObject({ code: 'bot_forbidden' });
    else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
  }
  if (executed) {
    expect(await fixture.rows()).toEqual([expect.objectContaining({ taskId: suggestionId, title: TITLE, brief: BRIEF, state: 'suggested',
      origin: 'suggestion', sessionId: null, runId: null, createdBySessionId: fixture.sessionId })]);
  } else expect(await fixture.rows()).toEqual([]);

  // The actual catalog preserves exact IDs and does not invent lowercase aliases.
  const catalog = await db.select({ path: connectorActions.path }).from(connectorActions)
    .innerJoin(connectors, eq(connectors.connectorId, connectorActions.connectorId))
    .where(and(eq(connectors.projectId, cell.projectId), eq(connectors.slug, 'kortix')));
  expect(catalog).toContainEqual({ path: OPERATION });
  expect(catalog).not.toContainEqual({ path: OPERATION.toLowerCase() });
  if (cell.sessionCaller) {
    const unknown = await cell.request('connectors.session.call', { body: { connector: 'kortix', action: 'sessions.chatsuggestions.missing', args: {} } });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ status: 'denied', reason: 'action_not_found' });
    expect(await fixture.rows()).toHaveLength(Number(executed));
  }
  // Cascades to the chat's tasks.
  await db.delete(agentChats).where(eq(agentChats.chatId, fixture.chatId));
}

registerAuthorizationMatrix('sessions-chat-suggestions', {
  [OPERATION]: exercise,
}, { metadata: { experimental: { kortix_v2_ux: true } } });
