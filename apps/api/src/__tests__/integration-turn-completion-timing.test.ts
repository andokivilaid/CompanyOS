/** Terminal HTTP with a real sandbox credential and PostgreSQL; no provider or hosted box. */
import { afterAll, beforeAll, expect, test, mock } from 'bun:test';
import { accountMembers, projectSessions, sessionSandboxes, sessionTimings, sessionTurns } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { createAccountToken } from '../repositories/account-tokens';
import { acceptSandboxTurn, beginSandboxTurn } from '../projects/sandbox-turn-lifecycle';
import { addTimingSteps, promptTimingKey, timingEventProperties } from '../projects/speed/session-timings';
import { seedProject } from './helpers/integration-fixtures';
import { insertIntoView } from './helpers/compat-views';

// Await detached writes without polling a clock; the production drain still tracks each one.
const drain = { ...(await import('../shared/drain')) };
let detached: Promise<unknown>[] = [];
mock.module('../shared/drain', () => ({ ...drain, trackDetached(work: Promise<unknown>) { detached.push(work); drain.trackDetached(work); } }));
const { app } = await import('../index');
let project: Awaited<ReturnType<typeof seedProject>>;
const owner = crypto.randomUUID();
const server = Bun.serve({ port: 0, fetch: app.fetch });
afterAll(() => server.stop(true));

beforeAll(async () => {
  project = await seedProject('turn-completion-timing');
  await insertIntoView(db, accountMembers, { accountId: project.account_id, userId: owner, accountRole: 'owner' });
});

async function run(timing: Record<string, unknown> | undefined) {
  detached = [];
  const sessionId = crypto.randomUUID();
  const messageId = `msg_${crypto.randomUUID()}`;
  await db.insert(projectSessions).values({ sessionId, accountId: project.account_id, projectId: project.project_id, branchName: sessionId, status: 'running' });
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: project.account_id, projectId: project.project_id, status: 'active' });
  const token = await createAccountToken({ accountId: project.account_id, projectId: project.project_id, userId: owner, sessionId, name: 'timing-test' });
  const identity = { runtimeSessionId: 'ses_timing', messageId };
  await beginSandboxTurn({ sandboxId: sessionId }, { token: `turn-${sessionId}`, ...identity });
  expect(await acceptSandboxTurn({ sandboxId: sessionId }, `turn-${sessionId}`, identity)).toBe(true);
  const key = promptTimingKey(sessionId, messageId);
  await addTimingSteps({ kind: 'prompt', key, sessionId, projectId: project.project_id, messageId, startedAt: new Date(), facts: { client: 'cli' }, steps: { handoff_ms: 3 } });
  const otherKey = promptTimingKey(sessionId, 'msg_unrelated');
  await addTimingSteps({ kind: 'prompt', key: otherKey, sessionId, projectId: project.project_id, messageId: 'msg_unrelated', startedAt: new Date() });
  const request = (path: string, init: RequestInit) => fetch(`http://127.0.0.1:${server.port}${path}`, init);
  const headers = { authorization: `Bearer ${token.secretKey}`, 'content-type': 'application/json' };
  // The actual gzipped journal POST makes this turn durable before its terminal frame.
  const at = new Date().toISOString();
  const journal = await request(`/v1/projects/${project.project_id}/sessions/${sessionId}/log/journal`, {
    method: 'POST', headers: { ...headers, 'content-encoding': 'gzip' },
    body: Bun.gzipSync(JSON.stringify({ generation: 0, tombstones: [], threads: [{ schema: 'kortix.session/2', v: 1, thread_id: identity.runtimeSessionId, parent_thread_id: null, spawned_by: null, agent: null, title: null, created_at: at }], puts: [{ rev: Date.now() * 1_000, message: {
      schema: 'kortix.session/2', v: 1, message_id: 'msg_reply', thread_id: identity.runtimeSessionId, reply_to: messageId, seq: 1, role: 'assistant', kind: 'turn', status: 'complete', in_context: true,
      model: null, usage: null, finish: 'stop', error: null, created_at: at, completed_at: at,
      producer: { harness: 'pi', harness_version: '1.4.0', adapter_version: '1' }, blocks: [{ type: 'text', id: 'text-1', text: 'Alpha Beta' }],
    } }] })),
  });
  expect(journal.status).toBe(200);
  expect(await journal.json()).toMatchObject({ acked: [{ message_id: 'msg_reply' }] });
  const post = (secret: string) => request(`/v1/projects/${project.project_id}/turn-stream`, {
    method: 'POST', headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'end', session_id: sessionId, runtime_session_id: identity.runtimeSessionId, turn_message_id: messageId, status: 'idle', ...(timing ? { timing } : {}) }),
  });
  const refused = await post('not-a-token');
  expect(refused.status).toBe(401);
  expect((await db.select().from(sessionTimings).where(eq(sessionTimings.key, key)))[0]?.completedAt).toBeNull();
  const response = await post(token.secretKey);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ turn_completion: { outcome: 'closed', closed_turn_count: 1 } });
  // Detached work can enqueue more work as it settles.
  while (detached.length) await Promise.all(detached.splice(0));
  const [record] = await db.select().from(sessionTimings).where(eq(sessionTimings.key, key));
  if (!record) throw new Error('timing row missing');
  expect(record.completedAt).not.toBeNull();
  const [other] = await db.select().from(sessionTimings).where(eq(sessionTimings.key, otherKey));
  expect(other?.completedAt).toBeNull();
  expect(other?.steps).toEqual({});
  const turns = await db.select().from(sessionTurns).where(eq(sessionTurns.sessionId, sessionId));
  expect(turns).toHaveLength(1);
  expect(turns[0]).toMatchObject({ state: 'ended', endReason: 'completed', messageId });
  expect(turns[0]?.logDurableAt).not.toBeNull();
  expect(turns[0]?.acceptedAt).not.toBeNull();
  return record;
}

test('terminal POST adds only approved numeric durations to the matching row and existing event', async () => {
  const record = await run({ queue_ms: 5, prep_ms: 7, model_wait_ms: 11, first_output_ms: 13, first_output_to_native_end_ms: 330.2, journal_flush_wait_ms: 770.7, terminal_ack_ms: 990, content: 'must not be recorded' });
  expect(record.steps).toEqual({ handoff_ms: 3, box_queue_ms: 5, box_prep_ms: 7, box_model_wait_ms: 11, first_output_ms: 13, box_first_output_to_native_end_ms: 330, box_journal_flush_wait_ms: 771 });
  expect(timingEventProperties(record)).toMatchObject({ server_first_output_ms: 39, box_first_output_to_native_end_ms: 330, box_journal_flush_wait_ms: 771 });
  expect(timingEventProperties(record)).not.toHaveProperty('content');
});

test('old daemon and no-output payloads do not invent native-end values', async () => {
  const old = await run({ queue_ms: 0, prep_ms: 2, first_output_ms: 4 });
  expect(old.steps).toEqual({ handoff_ms: 3, box_queue_ms: 0, box_prep_ms: 2, first_output_ms: 4 });
  const none = await run(undefined);
  expect(none.steps).toEqual({ handoff_ms: 3 });
  const noOutput = await run({ queue_ms: 0, journal_flush_wait_ms: 0 });
  expect(noOutput.steps).toEqual({ handoff_ms: 3, box_queue_ms: 0, box_journal_flush_wait_ms: 0 });
  expect(timingEventProperties(noOutput)).not.toHaveProperty('server_first_output_ms');
});

test('invalid and out-of-range durations are omitted; inclusive bounds survive', async () => {
  for (const value of [-1, 86_400_001, '330', null, { ms: 1 }]) {
    expect((await run({ first_output_to_native_end_ms: value, journal_flush_wait_ms: value })).steps).toEqual({ handoff_ms: 3 });
  }
  expect((await run({ first_output_to_native_end_ms: 0, journal_flush_wait_ms: 86_400_000 })).steps).toEqual({ handoff_ms: 3, box_first_output_to_native_end_ms: 0, box_journal_flush_wait_ms: 86_400_000 });
});
