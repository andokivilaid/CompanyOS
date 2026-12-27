/**
 * Real PostgreSQL and turn handlers, with a fake Slack Web API. Only an
 * explicit `slack send` answers in Slack; a runtime end may settle an existing
 * plan but may not deliver the assistant's final text.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { chatTurnStreams, projectSessions, sessionLifecycleCommands } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';

const realInstall = await import('../channels/install-store');
mock.module('../channels/install-store', () => ({
  ...realInstall,
  loadSlackTokenForProject: async () => 'xoxb-test',
  ensureSlackBotId: async () => null,
}));
mock.module('../projects/session-lifecycle/forwarded-strand-reconcile', () => ({
  reconcileForwardedTurnsAtEnd: async () => undefined,
}));
const realPush = await import('../notifications/session-push');
mock.module('../notifications/session-push', () => ({ ...realPush, notifySessionEvent: async () => undefined }));
const realLifecycleDrain = await import('../projects/session-lifecycle/drain');
mock.module('../projects/session-lifecycle/drain', () => ({ ...realLifecycleDrain, drainSessionLifecycleQueue: async () => undefined }));
const realDrain = { ...(await import('../shared/drain')) };
let detached: Promise<unknown>[] = [];
mock.module('../shared/drain', () => ({
  ...realDrain,
  trackDetached: (work: Promise<unknown>) => {
    detached.push(work);
    realDrain.trackDetached(work);
  },
}));

const { db } = await import('../shared/db');
const { config } = await import('../config');
const { relayContent, settleTurnEnd } = await import('../projects/routes/turn-stream-handlers');
const { acceptSandboxTurn, beginSandboxTurn } = await import('../projects/sandbox-turn-lifecycle');
const { enqueueSessionNotice } = await import('../projects/session-notice-batch');
const { deliverSlackFollowUpToSession, slackFollowUpKey } = await import('../channels/slack/session');
const { bindChatThread } = await import('../channels/core/threads');
const { saveTurn, startTurn } = await import('../channels/slack/turn');
const { seedProject } = await import('./helpers/integration-fixtures');

const RUNTIME_SESSION = 'ses_root';
const TEAM = 'T0SYNTH';
const CHANNEL = 'C0SYNTH';
let project: Awaited<ReturnType<typeof seedProject>>;
let sessionId: string;
let threadTs: string;

// ─── Slack, as the network sees it ───────────────────────────────────────────
type SlackCall = { method: string; body: Record<string, unknown> };
let slackCalls: SlackCall[] = [];
/** Slack refuses every post while this is set (both the block post and its plain fallback). */
let slackRefusesPosts = false;
let onPost: (() => Promise<void>) | null = null;
const realFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith(`${config.SLACK_API_URL}/`)) return realFetch(input, init);
    const method = url.slice(config.SLACK_API_URL.length + 1);
    const raw = typeof init?.body === 'string' ? init.body : '';
    const body = raw.startsWith('{') ? (JSON.parse(raw) as Record<string, unknown>) : Object.fromEntries(new URLSearchParams(raw));
    slackCalls.push({ method, body });
    const answer = (payload: Record<string, unknown>) =>
      new Response(JSON.stringify(payload), { headers: { 'content-type': 'application/json' } });
    if (method === 'chat.postMessage') {
      await onPost?.();
      if (slackRefusesPosts) return answer({ ok: false, error: 'channel_not_found' });
      return answer({ ok: true, ts: '1795884999.000001' });
    }
    if (method === 'chat.startStream') return answer({ ok: true, ts: '1795884999.000002' });
    if (method === 'conversations.replies') return answer({ ok: true, messages: [] });
    return answer({ ok: true });
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});
const posts = () => slackCalls.filter((call) => call.method === 'chat.postMessage');
const updates = () => slackCalls.filter((call) => call.method === 'chat.update');

const responder = {
  json: (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }),
};

/** A session a Slack message started: `metadata.slack` and its bound thread, as `launchSlackSession` writes them. */
async function seedSlackSession(id: string, thread: string): Promise<void> {
  await db.insert(projectSessions).values({
    sessionId: id,
    accountId: project.account_id,
    projectId: project.project_id,
    branchName: `session/${id}`,
    status: 'running',
    metadata: { source: 'slack', slack: { team_id: TEAM, channel: CHANNEL, thread_ts: thread, user: 'U0SYNTH' } },
  });
  await db.execute(sql`
    INSERT INTO kortix.session_sandboxes (sandbox_id, session_id, account_id, project_id, status, external_id)
    VALUES (${id}::uuid, ${id}, ${project.account_id}::uuid, ${project.project_id}::uuid, 'active', ${`ext-${id}`})`);
}

/** A colleague's report waits for the session: the wire id the turn that reads it answers. */
async function colleagueReport(): Promise<string> {
  const key = `subagent-finished:${crypto.randomUUID()}:msg_child`;
  await enqueueSessionNotice({
    source: 'system:subagent-finished',
    projectId: project.project_id,
    accountId: project.account_id,
    sessionId,
    actorUserId: null,
    text: 'A background subagent you started has finished.',
    key,
  });
  const [row] = await db
    .select({ payload: sessionLifecycleCommands.payload })
    .from(sessionLifecycleCommands)
    .where(and(eq(sessionLifecycleCommands.sessionId, sessionId), eq(sessionLifecycleCommands.idempotencyKey, key)));
  // The runtime took the row: the next report starts a row of its own instead
  // of joining this one (session-notice-batch.ts).
  await db
    .update(sessionLifecycleCommands)
    .set({ status: 'succeeded' })
    .where(and(eq(sessionLifecycleCommands.sessionId, sessionId), eq(sessionLifecycleCommands.idempotencyKey, key)));
  return (row?.payload as { wireMessageId: string }).wireMessageId;
}

/** The runtime accepted the prompt: the turn runs. */
async function runTurn(messageId: string): Promise<void> {
  const token = `tok-${messageId}`;
  const identity = { runtimeSessionId: RUNTIME_SESSION, messageId };
  await beginSandboxTurn({ sandboxId: sessionId }, { token, ...identity });
  expect(await acceptSandboxTurn({ sandboxId: sessionId }, token, identity)).toBe(true);
}

/** kortixd's `end` frame for the turn: its last message, or its failure. */
async function endTurn(
  messageId: string,
  end: { text?: string; error_code?: string; error_name?: string; error_message?: string; error_retryable?: boolean },
) {
  const status = end.error_code ? 'error' : 'idle';
  const response = await settleTurnEnd(
    responder,
    { kind: 'end', status, runtime_session_id: RUNTIME_SESSION, turn_message_id: messageId, ...end },
    {
      projectId: project.project_id,
      sessionId,
      childSession: false,
      turnStreamMetadata: {},
      turnStreamSession: { accountId: project.account_id, createdBy: null, origin: 'user' },
    },
  );
  await Promise.all(detached);
  return (await response.json()) as { ok: boolean; turn_completion: { outcome: string } };
}

beforeAll(async () => {
  project = await seedProject('slack-follow-up-turn-reply');
});

// No cleanup: the db-suites lane gives this file its own database and drops it.
beforeEach(async () => {
  detached = [];
  slackCalls = [];
  slackRefusesPosts = false;
  onPost = null;
  sessionId = crypto.randomUUID();
  threadTs = `1795882847.${Math.floor(Math.random() * 1e6)}`;
  await seedSlackSession(sessionId, threadTs);
  await bindChatThread({ platform: 'slack', workspaceId: TEAM, threadId: threadTs, projectId: project.project_id, sessionId });
});

describe('Slack replies require an explicit send', () => {
  async function queueSlackTurn(): Promise<string> {
    const event = { type: 'app_mention', channel: CHANNEL, ts: threadTs, user: 'U0SYNTH' };
    const handle = await startTurn(project.project_id, TEAM, event);
    if (!handle) throw new Error('Slack turn did not open');
    const promptKey = slackFollowUpKey(TEAM, event);
    await saveTurn({ ...handle, sessionId, promptKey });
    expect(await deliverSlackFollowUpToSession({ sessionId, idempotencyKey: promptKey, text: 'Check the result' })).toBe('queued');
    const [queued] = await db.select({ payload: sessionLifecycleCommands.payload })
      .from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, promptKey));
    const payload = queued?.payload as { wireMessageId?: string; remintOnDelivery?: boolean } | undefined;
    const messageId = payload?.wireMessageId;
    if (typeof messageId !== 'string') throw new Error('Slack did not save a wire message id');
    expect(messageId).toMatch(/^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
    expect(payload?.remintOnDelivery).toBe(true);
    return messageId;
  }

  async function beginSlackTurn(): Promise<string> {
    const messageId = await queueSlackTurn();
    await runTurn(messageId);
    return messageId;
  }

  test('a Slack turn with final text clears its working reaction without posting', async () => {
    const messageId = await beginSlackTurn();
    const end = await endTurn(messageId, { text: 'This stays in the session.' });
    expect(end).toMatchObject({ ok: true, turn_completion: { outcome: 'closed' } });
    expect(posts()).toEqual([]);
    expect(updates()).toEqual([]);
    expect(slackCalls.filter((call) => call.method === 'reactions.remove')).toHaveLength(1);
    expect(await db.select().from(chatTurnStreams).where(eq(chatTurnStreams.sessionId, sessionId))).toEqual([]);
  });

  test('a live plan settles without copying the final text into its update', async () => {
    const messageId = await beginSlackTurn();
    const step = await relayContent(responder, { kind: 'step', text: 'Checking the result' }, sessionId);
    expect(await step.json()).toEqual({ ok: true });
    slackCalls = [];

    await endTurn(messageId, { text: 'This stays in the session.' });
    expect(posts()).toEqual([]);
    expect(updates()).toHaveLength(1);
    expect(updates()[0]!.body.text).toBe('Task complete');
    expect(JSON.stringify(updates()[0]!.body)).not.toContain('This stays in the session.');
  });

  test("a colleague's report and a replay of its end never post or edit a Slack reply", async () => {
    const messageId = await colleagueReport();
    await runTurn(messageId);
    const text = 'Engineering finished the fix.';
    const end = await endTurn(messageId, { text });
    expect(end).toMatchObject({ ok: false, turn_completion: { outcome: 'closed' } });
    await endTurn(messageId, { text });
    expect(slackCalls).toEqual([]);
  });

  test('an older background turn cannot clear a newer Slack prompt waiting to run', async () => {
    const backgroundId = await colleagueReport();
    await runTurn(backgroundId);
    const slackId = await queueSlackTurn();
    slackCalls = [];

    const end = await endTurn(backgroundId, {});
    expect(end.turn_completion.outcome).toBe('closed');
    expect(await db.select().from(chatTurnStreams).where(eq(chatTurnStreams.sessionId, sessionId))).toMatchObject([
      { triggerTs: threadTs, finalized: false },
    ]);
    expect(slackCalls).toEqual([]);

    await runTurn(slackId);
    const slackEnd = await endTurn(slackId, { text: 'Not a Slack reply.' });
    expect(slackEnd.ok).toBe(true);
    expect(slackCalls.filter((call) => call.method === 'reactions.remove')).toHaveLength(1);
    expect(posts()).toEqual([]);
  });

  test('the plan closes when the runtime gets a reminted follow-up ID', async () => {
    await queueSlackTurn();
    const reminted = `msg_slack_reminted_${crypto.randomUUID()}`;
    await db.update(sessionLifecycleCommands).set({
      payload: sql`${sessionLifecycleCommands.payload} || ${JSON.stringify({ redeliveredMessageIds: [reminted] })}::jsonb`,
    }).where(eq(sessionLifecycleCommands.idempotencyKey, slackFollowUpKey(TEAM, { type: 'app_mention', channel: CHANNEL, ts: threadTs })));
    await runTurn(reminted);
    expect((await endTurn(reminted, { text: 'Not a Slack reply.' })).ok).toBe(true);
    expect(posts()).toEqual([]);
    expect(slackCalls.filter((call) => call.method === 'reactions.remove')).toHaveLength(1);
  });

  for (const [label, begin] of [
    ['a Slack turn', beginSlackTurn],
    ['a background turn', async () => {
      const messageId = await colleagueReport();
      await runTurn(messageId);
      return messageId;
    }],
  ] as const) {
    test(`an explicit answer reaches the thread once from ${label}`, async () => {
      const messageId = await begin();
      const sent = await relayContent(responder, { kind: 'answer', text: 'The **fix** is live.' }, sessionId);
      expect(await sent.json()).toEqual({ ok: true });
      await endTurn(messageId, { text: 'I sent the result.' });
      expect(posts().map((call) => call.body)).toEqual([
        expect.objectContaining({ channel: CHANNEL, thread_ts: threadTs, text: 'The *fix* is live.' }),
      ]);
    });
  }

  test('a slow explicit send cannot delete the newer Slack plan', async () => {
    await beginSlackTurn();
    const newerEvent = { type: 'app_mention', channel: CHANNEL, ts: `${threadTs}-new`, user: 'U0SYNTH' };
    onPost = async () => {
      onPost = null;
      const newer = await startTurn(project.project_id, TEAM, newerEvent);
      if (!newer) throw new Error('New plan did not open');
      await saveTurn({ ...newer, sessionId, promptKey: slackFollowUpKey(TEAM, newerEvent) });
    };
    const sent = await relayContent(responder, { kind: 'answer', text: 'The result.' }, sessionId);
    expect(await sent.json()).toEqual({ ok: true });
    expect(posts()).toHaveLength(1);
    expect(await db.select().from(chatTurnStreams).where(eq(chatTurnStreams.sessionId, sessionId))).toMatchObject([
      { triggerTs: newerEvent.ts, finalized: false },
    ]);
  });

  test('a refused explicit send does not fall back to the final assistant text', async () => {
    const messageId = await colleagueReport();
    await runTurn(messageId);
    slackRefusesPosts = true;
    const sent = await relayContent(responder, { kind: 'answer', text: 'Engineering finished the fix.' }, sessionId);
    expect(await sent.json()).toEqual({ ok: false, reason: 'post_failed' });
    slackRefusesPosts = false;
    slackCalls = [];
    await endTurn(messageId, { text: 'Engineering finished the fix.' });
    expect(slackCalls).toEqual([]);
  });
});
