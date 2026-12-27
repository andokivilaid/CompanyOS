/**
 * Integration test (real PostgreSQL, fresh migrated database): session speed
 * records (`projects/speed/session-timings.ts`). One row per prompt and per
 * boot; each writer adds its steps; a row is sent once, when it is complete.
 *
 * Real: every row and query. Not covered: the PostHog call itself (rows are
 * "sent" when `emitted_at` is set; `captureProductEvent` is a no-op without a
 * key). The clock: rows are aged by moving `completed_at` back, never by sleeping.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { gatewayRequestLogs, projectSessions, sessionSandboxes, sessionTimings } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import {
  addTimingSteps,
  emitDuePromptTimings,
  emitDueStartTimings,
  FIRST_PROMPT_KEY,
  promptTimingKey,
  recordBootRelayTiming,
  recordClientPromptSteps,
  recordInitialPromptClaim,
  recordPromptDelivery,
  recordPromptTurnEnd,
  recordProvisionTiming,
  recordSessionStarted,
  startTimingKey,
  timingEventProperties,
} from '../projects/speed/session-timings';
import { db } from '../shared/db';
import { config } from '../config';
import { logger } from '../lib/logger';
import { removeSeeded, seedProject, seedSession, type SeededProject } from './helpers/integration-fixtures';

const USER = crypto.randomUUID();
const seeded: SeededProject[] = [];
let project: SeededProject;

const row = async (key: string) => {
  const [found] = await db.select().from(sessionTimings).where(eq(sessionTimings.key, key)).limit(1);
  return found;
};
const age = (key: string) =>
  db.update(sessionTimings).set({ completedAt: sql`now() - interval '2 minutes'` }).where(eq(sessionTimings.key, key));

beforeAll(async () => {
  project = await seedProject('session-timings');
  seeded.push(project);
});

afterAll(async () => {
  await db.delete(sessionTimings).where(eq(sessionTimings.projectId, project.project_id));
  await db.delete(gatewayRequestLogs).where(eq(gatewayRequestLogs.projectId, project.project_id));
  await db.delete(sessionSandboxes).where(eq(sessionSandboxes.projectId, project.project_id));
  await db.delete(projectSessions).where(eq(projectSessions.projectId, project.project_id));
  await removeSeeded(seeded);
});

describe('a prompt to a running session', () => {
  test('arrival, delivery, the box and the gateway fill one row, sent at the turn end', async () => {
    const sessionId = await seedSession(project, USER);
    const messageId = 'msg_running_1';
    const key = promptTimingKey(sessionId, messageId);
    const arrived = new Date(Date.now() - 5_000);

    await addTimingSteps({
      kind: 'prompt', key, projectId: project.project_id, sessionId, messageId,
      startedAt: arrived, facts: { client: 'cli', path: 'running' },
    });
    await recordPromptDelivery({
      sessionId, projectId: project.project_id,
      idempotencyKey: `prompt:${sessionId}:cli-1`,
      payload: { wireMessageId: messageId }, forwardedMessageId: messageId,
      queuedAt: arrived, queueWaitMs: 120,
      timeline: { totalMs: 1_000, marks: [{ label: 'admission', deltaMs: 50 }, { label: 'open-ready', deltaMs: 800 }, { label: 'delivered', deltaMs: 150 }] },
      source: 'ui',
    });
    await db.insert(gatewayRequestLogs).values({
      requestId: `req_${crypto.randomUUID()}`, accountId: project.account_id, projectId: project.project_id, sessionId,
      requestedModel: 'm', resolvedModel: 'model-x', provider: 'provider-y', status: 200, ok: true,
      metadata: { turnId: messageId, messageId: 'asst_1', timing: { prep_ms: 12, upstream_response_ms: 700 } },
      createdAt: new Date(),
    });
    await recordPromptTurnEnd({
      sessionId, projectId: project.project_id, turnMessageId: messageId,
      boxTiming: { queue_ms: 3, prep_ms: 50, model_wait_ms: 750, first_output_ms: 100, first_output: 'text', first_message_id: 'asst_1' },
    });

    const done = await row(key);
    expect(done.steps).toEqual({
      queue_ms: 120, sandbox_wait_ms: 800, handoff_ms: 200,
      box_queue_ms: 3, box_prep_ms: 50, box_model_wait_ms: 750, first_output_ms: 100,
      gateway_prep_ms: 12, model_first_byte_ms: 700,
    });
    expect(done.facts).toMatchObject({ client: 'cli', woke: true, delivery: 'drain', provider: 'provider-y', model: 'model-x', first_output: 'text' });
    expect(done.completedAt).not.toBeNull();
    // A CLI sends no browser steps: the turn end sent it.
    expect(done.emittedAt).not.toBeNull();
    // Ids and the person stay out of the event.
    const properties = timingEventProperties(done);
    expect(properties).not.toHaveProperty('turn_message_id');
    expect(properties).not.toHaveProperty('first_message_id');
    // The server's steps summed: 120 + 800 + 200 + 3 + 50 + 750 + 100.
    expect(properties).toMatchObject({ session_id: sessionId, queue_ms: 120, model_first_byte_ms: 700, server_first_output_ms: 2_023 });
    expect(properties).not.toHaveProperty('network_and_render_ms');
  });
});

describe('the selected gateway trace attempt count', () => {
  for (const mismatch of ['message', 'turn', 'project', 'session', 'time', 'unlabeled', 'no-trace']) {
    test(`a ${mismatch} mismatch supplies no attempt count`, async () => {
      const sessionId = await seedSession(project, USER);
      const messageId = 'msg_unmatched';
      const key = promptTimingKey(sessionId, messageId);
      const startedAt = new Date(Date.now() - 5_000);
      await addTimingSteps({
        kind: 'prompt', key, projectId: project.project_id, sessionId, messageId, startedAt,
        facts: { client: 'cli' },
      });
      if (mismatch !== 'no-trace') {
        await db.insert(gatewayRequestLogs).values({
          requestId: `req_${crypto.randomUUID()}`, accountId: project.account_id,
          projectId: mismatch === 'project' ? null : project.project_id,
          sessionId: mismatch === 'session' ? crypto.randomUUID() : sessionId,
          requestedModel: 'm', resolvedModel: 'model-x', provider: 'provider-y', status: 200, ok: true, attempts: 2,
          createdAt: new Date(startedAt.getTime() + (mismatch === 'time' ? -1 : 1)),
          metadata: mismatch === 'unlabeled' ? {} : {
            turnId: mismatch === 'turn' ? 'msg_other' : messageId,
            messageId: mismatch === 'message' ? 'msg_other' : 'msg_unmatched',
            timing: { prep_ms: 12, upstream_response_ms: 345 },
          },
        });
      }
      await recordPromptTurnEnd({
        sessionId, projectId: project.project_id, turnMessageId: messageId,
        // With no assistant witness the existing join uses the turn instead.
        boxTiming: mismatch === 'turn' ? {} : { first_message_id: 'msg_unmatched' },
      });
      const done = await row(key);
      expect(done.facts).not.toHaveProperty('gateway_attempt_count');
      expect(done.steps).not.toHaveProperty('model_first_byte_ms');
    });
  }

  test('the legacy turn-id join also carries the count', async () => {
    const sessionId = await seedSession(project, USER);
    const messageId = 'msg_turn_count';
    const key = promptTimingKey(sessionId, messageId);
    await addTimingSteps({ kind: 'prompt', key, projectId: project.project_id, sessionId, messageId, startedAt: new Date(Date.now() - 5_000) });
    await db.insert(gatewayRequestLogs).values({
      requestId: `req_${crypto.randomUUID()}`, accountId: project.account_id, projectId: project.project_id, sessionId,
      requestedModel: 'm', resolvedModel: 'model-x', provider: 'provider-y', status: 200, ok: true, attempts: 2,
      metadata: { turnId: messageId, timing: { prep_ms: 12, upstream_response_ms: 345 } },
    });
    await recordPromptTurnEnd({ sessionId, projectId: project.project_id, turnMessageId: messageId, boxTiming: {} });
    expect((await row(key)).facts).toHaveProperty('gateway_attempt_count', 2);
  });

  for (const attempts of [1, 2, 0, -1]) {
    test(`keeps the first matched trace with ${attempts} attempts, log-only when positive`, async () => {
      const sessionId = await seedSession(project, USER);
      const messageId = 'msg_attempt_count';
      const key = promptTimingKey(sessionId, messageId);
      const startedAt = new Date(Date.now() - 5_000);
      await addTimingSteps({
        kind: 'prompt', key, projectId: project.project_id, sessionId, messageId, startedAt,
        facts: { client: 'cli', path: 'running' },
      });
      await db.insert(gatewayRequestLogs).values([
        // Same assistant, but before this prompt: not its trace.
        { attempts: 9, createdAt: new Date(startedAt.getTime() - 1) },
        { attempts, createdAt: new Date(startedAt.getTime() + 1) },
        // A later call with a different count must not replace the first.
        { attempts: 7, createdAt: new Date(startedAt.getTime() + 2) },
      ].map((trace) => ({
        requestId: `req_${crypto.randomUUID()}`, accountId: project.account_id, projectId: project.project_id, sessionId,
        requestedModel: 'm', resolvedModel: 'model-x', provider: 'provider-y', status: 200, ok: true,
        metadata: { turnId: messageId, messageId: 'msg_count', timing: { prep_ms: 12, upstream_response_ms: 345 } },
        ...trace,
      })));
      const logged = spyOn(logger, 'info');
      try {
        await recordPromptTurnEnd({
          sessionId, projectId: project.project_id, turnMessageId: messageId,
          boxTiming: { queue_ms: 3, prep_ms: 50, model_wait_ms: 400, first_output_ms: 100, first_message_id: 'msg_count' },
        });
        const done = await row(key);
        expect(done.steps).toEqual({ box_queue_ms: 3, box_prep_ms: 50, box_model_wait_ms: 400, first_output_ms: 100, gateway_prep_ms: 12, model_first_byte_ms: 345 });
        expect(timingEventProperties(done)).toMatchObject({ server_first_output_ms: 553 });
        expect(timingEventProperties(done)).not.toHaveProperty('gateway_attempt_count');
        const record = logged.mock.calls.find(([message, fields]) => message === '[session-timings] record' && fields?.session_id === sessionId);
        expect(record).toBeDefined();
        if (attempts > 0) {
          expect(done.facts).toHaveProperty('gateway_attempt_count', attempts);
          expect(record?.[1]).toHaveProperty('gateway_attempt_count', attempts);
        } else {
          expect(done.facts).not.toHaveProperty('gateway_attempt_count');
          expect(record?.[1]).not.toHaveProperty('gateway_attempt_count');
        }
      } finally {
        logged.mockRestore();
      }
    });
  }
});

describe("a web prompt and its browser's steps", () => {
  test('the turn end waits for the browser; only the sender may add steps; the report sends the record', async () => {
    const sessionId = await seedSession(project, USER);
    const messageId = 'msg_web_1';
    const key = promptTimingKey(sessionId, messageId);
    await addTimingSteps({
      kind: 'prompt', key, projectId: project.project_id, sessionId, messageId,
      startedAt: new Date(Date.now() - 4_000), facts: { client: 'web', path: 'running', person: USER },
    });
    await recordPromptDelivery({
      sessionId, projectId: project.project_id,
      idempotencyKey: `prompt:${sessionId}:web-1`,
      payload: { wireMessageId: messageId }, forwardedMessageId: messageId,
      queuedAt: new Date(Date.now() - 4_000), queueWaitMs: 10,
      timeline: { totalMs: 90, marks: [{ label: 'delivered', deltaMs: 90 }] },
      source: 'ui',
    });
    await recordPromptTurnEnd({
      sessionId, projectId: project.project_id, turnMessageId: messageId,
      boxTiming: { queue_ms: 0, prep_ms: 40, model_wait_ms: 600, first_output_ms: 60 },
    });
    await db.update(sessionTimings).set({ facts: sql`${sessionTimings.facts} || '{"gateway_missing": true}'::jsonb` }).where(eq(sessionTimings.key, key));
    expect((await row(key)).emittedAt).toBeNull();

    const steps = { client_send_ms: 15, client_post_ms: 120, client_visible_ms: 1_200, queue_ms: 999_999 } as never;
    // Someone else, another session, an unknown prompt: nothing changes.
    expect(await recordClientPromptSteps({ projectId: project.project_id, sessionId, messageId, personId: crypto.randomUUID(), steps })).toBe(false);
    expect(await recordClientPromptSteps({ projectId: project.project_id, sessionId: crypto.randomUUID(), messageId, personId: USER, steps })).toBe(false);
    expect(await recordClientPromptSteps({ projectId: project.project_id, sessionId, messageId: 'msg_none', personId: USER, steps })).toBe(false);
    expect((await row(key)).steps).not.toHaveProperty('client_visible_ms');

    expect(await recordClientPromptSteps({ projectId: project.project_id, sessionId, messageId, personId: USER, steps })).toBe(true);
    const sent = await row(key);
    // Only the client steps are taken; the browser cannot overwrite a server step.
    expect(sent.steps).toMatchObject({ client_send_ms: 15, client_post_ms: 120, client_visible_ms: 1_200, queue_ms: 10 });
    expect(sent.emittedAt).not.toBeNull();
    // 1_200 - 15 - (10 + 0 + 90 + 0 + 40 + 600 + 60)
    expect(timingEventProperties(sent)).toMatchObject({ server_first_output_ms: 800, network_and_render_ms: 385 });
  });
});

describe('who a record belongs to, and what the box may write', () => {
  test("a second writer with the same message id cannot take over the sender's record", async () => {
    const sessionId = await seedSession(project, USER);
    const messageId = 'msg_shared_id';
    const key = promptTimingKey(sessionId, messageId);
    const arrival = (person: string) =>
      addTimingSteps({
        kind: 'prompt', key, projectId: project.project_id, sessionId, messageId,
        startedAt: new Date(), facts: { client: 'web', path: 'running', person },
      });
    await arrival(USER);
    const other = crypto.randomUUID();
    await arrival(other);
    expect((await row(key)).facts).toMatchObject({ person: USER });
    const steps = { client_visible_ms: 900 };
    expect(await recordClientPromptSteps({ projectId: project.project_id, sessionId, messageId, personId: other, steps })).toBe(false);
    expect(await recordClientPromptSteps({ projectId: project.project_id, sessionId, messageId, personId: USER, steps })).toBe(true);
  });

  test("a prompt that copies the first prompt's marker and wire id fills its own record, not the first", async () => {
    const sessionId = await seedSession(project, USER);
    const firstKey = promptTimingKey(sessionId, FIRST_PROMPT_KEY);
    await addTimingSteps({
      kind: 'prompt', key: firstKey, projectId: project.project_id, sessionId, messageId: 'msg_real_first',
      startedAt: new Date(), facts: { client: 'web', path: 'new', person: USER },
    });
    // The inbox names a caller's row by its own client id, never `pending-first`.
    const ownKey = promptTimingKey(sessionId, 'msg_real_first');
    await recordPromptDelivery({
      sessionId, projectId: project.project_id,
      idempotencyKey: `prompt:${sessionId}:pending:${sessionId}`,
      payload: { clientMessageId: `pending:${sessionId}`, wireMessageId: 'msg_real_first' }, forwardedMessageId: 'msg_forged',
      queuedAt: new Date(), queueWaitMs: 5,
      timeline: { totalMs: 40, marks: [{ label: 'delivered', deltaMs: 40 }] },
      source: 'ui',
    });
    expect((await row(firstKey)).steps).toEqual({});
    expect((await row(ownKey)).steps).toMatchObject({ queue_ms: 5, handoff_ms: 40 });
  });

  test('a session created without a first prompt gets no first record from a later prompt', async () => {
    const sessionId = await seedSession(project, USER);
    // A caller whose client id is `pending-first` lands on that key only when no create prompt holds it.
    await recordPromptDelivery({
      sessionId, projectId: project.project_id,
      idempotencyKey: `prompt:${sessionId}:pending-first`,
      payload: { clientMessageId: 'pending-first', wireMessageId: 'msg_later' }, forwardedMessageId: 'msg_later',
      queuedAt: new Date(), queueWaitMs: 7,
      timeline: { totalMs: 30, marks: [{ label: 'delivered', deltaMs: 30 }] },
      source: 'ui',
    });
    expect(await row(promptTimingKey(sessionId, FIRST_PROMPT_KEY))).toBeUndefined();
    expect((await row(promptTimingKey(sessionId, 'msg_later'))).steps).toMatchObject({ queue_ms: 7 });
  });

  test("the box's turn report keeps only known first-output kinds and a well-formed message id", async () => {
    const sessionId = await seedSession(project, USER);
    const messageId = 'msg_box_report';
    const key = promptTimingKey(sessionId, messageId);
    await addTimingSteps({
      kind: 'prompt', key, projectId: project.project_id, sessionId, messageId,
      startedAt: new Date(), facts: { client: 'cli', path: 'running' },
    });
    await recordPromptTurnEnd({
      sessionId, projectId: project.project_id, turnMessageId: messageId,
      boxTiming: { first_output_ms: 4, first_output: 'free text from the box', first_message_id: `msg_${'x'.repeat(500)}` },
    });
    const facts = (await row(key)).facts as Record<string, unknown>;
    expect(facts).not.toHaveProperty('first_output');
    expect(facts).not.toHaveProperty('first_message_id');

    const okKey = promptTimingKey(sessionId, 'msg_box_ok');
    await addTimingSteps({
      kind: 'prompt', key: okKey, projectId: project.project_id, sessionId, messageId: 'msg_box_ok',
      startedAt: new Date(), facts: { client: 'cli', path: 'running' },
    });
    await recordPromptTurnEnd({
      sessionId, projectId: project.project_id, turnMessageId: 'msg_box_ok',
      boxTiming: { first_output_ms: 4, first_output: 'tool', first_message_id: 'msg_2518fc71a001GgLkct6tbRcTyc' },
    });
    expect((await row(okKey)).facts).toMatchObject({ first_output: 'tool', first_message_id: 'msg_2518fc71a001GgLkct6tbRcTyc' });
  });
});

describe("a session's first prompt, sent with the create", () => {
  test('the re-minted delivery and the turn end find the `first` row; a web row waits for its browser', async () => {
    const sessionId = await seedSession(project, USER);
    const key = promptTimingKey(sessionId, FIRST_PROMPT_KEY);
    await addTimingSteps({
      kind: 'prompt', key, projectId: project.project_id, sessionId, messageId: 'msg_created',
      startedAt: new Date(Date.now() - 9_000), facts: { client: 'web', path: 'new' },
    });
    await recordPromptDelivery({
      sessionId, projectId: project.project_id,
      idempotencyKey: `prompt:${sessionId}:pending-first`,
      payload: { clientMessageId: `pending:${sessionId}`, wireMessageId: 'msg_created' }, forwardedMessageId: 'msg_reminted',
      queuedAt: new Date(Date.now() - 9_000), queueWaitMs: 0,
      timeline: { totalMs: 300, marks: [{ label: 'delivered', deltaMs: 300 }] },
      source: 'ui',
    });
    await recordPromptTurnEnd({ sessionId, projectId: project.project_id, turnMessageId: 'msg_reminted', boxTiming: { queue_ms: 0 } });

    const ended = await row(key);
    expect(ended.steps).toMatchObject({ queue_ms: 0, sandbox_wait_ms: 0, handoff_ms: 300, box_queue_ms: 0 });
    expect(ended.facts).toMatchObject({ turn_message_id: 'msg_reminted' });
    expect(ended.emittedAt).toBeNull();

    // A minute later the sweep sends it without browser steps, and without a gateway row.
    await age(key);
    expect(await emitDuePromptTimings()).toBeGreaterThanOrEqual(1);
    const sent = await row(key);
    expect(sent.emittedAt).not.toBeNull();
    expect(sent.facts).toMatchObject({ gateway_missing: true });
  });

  test("the box's claim of the create's initial prompt (CLI, trigger) adds its wait for the box, once", async () => {
    const sessionId = await seedSession(project, USER);
    const key = promptTimingKey(sessionId, FIRST_PROMPT_KEY);
    await addTimingSteps({
      kind: 'prompt', key, projectId: project.project_id, sessionId,
      startedAt: new Date(Date.now() - 3_000), facts: { client: 'cli', path: 'new' },
    });
    await recordInitialPromptClaim({ sessionId, projectId: project.project_id, turnMessageId: 'msg_initial', claimHandledMs: 40 });

    const claimed = await row(key);
    expect(claimed.steps).toMatchObject({ queue_ms: 0, handoff_ms: 40 });
    expect(claimed.steps.sandbox_wait_ms).toBeGreaterThanOrEqual(2_900);
    expect(claimed.steps.sandbox_wait_ms).toBeLessThan(4_000);
    expect(claimed.facts).toMatchObject({ delivery: 'initial_claim', turn_message_id: 'msg_initial' });

    // A daemon restart claims again: the first claim's steps stay.
    await recordInitialPromptClaim({ sessionId, projectId: project.project_id, turnMessageId: 'msg_initial', claimHandledMs: 900 });
    expect((await row(key)).steps).toMatchObject({ handoff_ms: 40, sandbox_wait_ms: claimed.steps.sandbox_wait_ms });
  });

  test('a claim for a session whose create kept no first record writes nothing', async () => {
    const sessionId = await seedSession(project, USER);
    await recordInitialPromptClaim({ sessionId, projectId: project.project_id, turnMessageId: 'msg_initial', claimHandledMs: 40 });
    expect(await row(promptTimingKey(sessionId, FIRST_PROMPT_KEY))).toBeUndefined();
  });

  test('a turn end that names no known prompt (an in-box subagent) writes nothing', async () => {
    const sessionId = await seedSession(project, USER);
    await addTimingSteps({
      kind: 'prompt', key: promptTimingKey(sessionId, 'msg_a'), projectId: project.project_id, sessionId,
      messageId: 'msg_a', startedAt: new Date(), facts: { client: 'cli' },
    });
    await recordPromptTurnEnd({ sessionId, projectId: project.project_id, turnMessageId: 'msg_other', boxTiming: {} });
    const rows = await db.select().from(sessionTimings).where(eq(sessionTimings.sessionId, sessionId));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.completedAt).toBeNull();
  });
});

describe('a new box boot', () => {
  test('API marks, Platinum timing and the box report fill one row; session_started waits for the report', async () => {
    const sessionId = await seedSession(project, USER);
    const epoch = Date.now() - 4_000;
    const initSucceededAt = new Date(epoch).toISOString();
    await db.insert(sessionSandboxes).values({
      sandboxId: sessionId, sessionId, accountId: project.account_id, projectId: project.project_id,
      status: 'active', metadata: { initSucceededAt },
    });
    await recordProvisionTiming({
      sandboxId: sessionId, projectId: project.project_id, initSucceededAt,
      timeline: {
        totalMs: 2_100,
        marks: [
          { label: 'row+tokens', deltaMs: 40 },
          { label: 'image-cached', deltaMs: 10 },
          { label: 'workspace-volume', deltaMs: 600 },
          { label: 'provider-create:1x', deltaMs: 1_400 },
          { label: 'row-active', deltaMs: 50 },
        ],
      },
      providerTiming: { platinum_vm_ms: 1_200, platinum_expose_ms: 150 },
      provider: 'platinum', attempts: 1,
    });
    const key = startTimingKey(sessionId, epoch);
    expect((await row(key)).steps).toEqual({
      row_ms: 40, image_ms: 10, volume_open_ms: 600, platinum_ms: 1_400, rows_ms: 50,
      platinum_vm_ms: 1_200, platinum_expose_ms: 150,
    });

    await recordSessionStarted({
      userId: USER, accountId: project.account_id, sandboxId: sessionId, projectId: project.project_id, sessionId,
      provider: 'platinum', bootMs: 3_000, bootEpochMs: epoch, afterWake: false,
    });
    // Answered, but the box has not reported its boot yet.
    expect((await row(key)).emittedAt).toBeNull();

    await recordBootRelayTiming({
      sandboxId: sessionId,
      receivedAtMs: epoch + 3_500,
      timeline: [
        { label: 'static-web', atMs: 30 },
        { label: 'proxy-up', atMs: 200 },
        { label: 'config-release-fetched', atMs: 500 },
        { label: 'config-release-proven', atMs: 900 },
        { label: 'pi-ready', atMs: 1_700 },
        { label: 'runtime-ready', atMs: 2_000 },
      ],
    });
    const booted = await row(key);
    expect(booted.steps).toMatchObject({
      box_until_daemon_ms: 1_500, box_daemon_start_ms: 200, box_config_ms: 700,
      box_runtime_start_ms: 800, box_ready_ms: 300, box_daemon_ms: 2_000,
    });
    expect(booted.facts).toMatchObject({ path: 'new', image: 'cached', volume: true, initial_prompt: false, path_access: false, config_source: 'route' });
    expect(booted.emittedAt).not.toBeNull();
    expect(timingEventProperties(booted)).not.toHaveProperty('person');

    // A later daemon start on the same boot is not a boot.
    await recordBootRelayTiming({ sandboxId: sessionId, receivedAtMs: epoch + 60_000, timeline: [{ label: 'runtime-ready', atMs: 900 }] });
    expect((await row(key)).steps).toMatchObject({ box_daemon_ms: 2_000 });
  });

  test('a daemon that started before the API saw the box running waits 0 ms, not a dropped step', async () => {
    const sessionId = await seedSession(project, USER);
    const epoch = Date.now() - 2_000;
    await db.insert(sessionSandboxes).values({
      sandboxId: sessionId, sessionId, accountId: project.account_id, projectId: project.project_id,
      status: 'active', metadata: { initSucceededAt: new Date(epoch).toISOString() },
    });
    // The report arrives 1_257 ms after the epoch from a daemon that has run 1_280 ms.
    await recordBootRelayTiming({ sandboxId: sessionId, receivedAtMs: epoch + 1_257, timeline: [{ label: 'runtime-ready', atMs: 1_280 }] });
    expect((await row(startTimingKey(sessionId, epoch))).steps).toMatchObject({ box_until_daemon_ms: 0, box_daemon_ms: 1_280 });
  });

  test('a boot in view mode says so, and that its config came from the published release', async () => {
    const viewed = await seedProject('session-timings-view', {
      metadata: { experimental: { config_volume: true, path_access: true }, path_access_seed: { version: 'synthetic', at: new Date().toISOString() } },
    });
    seeded.push(viewed);
    const sessionId = await seedSession(viewed, USER);
    const epoch = Date.now() - 3_000;
    await db.insert(sessionSandboxes).values({
      sandboxId: sessionId, sessionId, accountId: viewed.account_id, projectId: viewed.project_id,
      status: 'active', metadata: { initSucceededAt: new Date(epoch).toISOString() },
    });
    const saved = { PLATINUM_API_KEY: config.PLATINUM_API_KEY };
    Object.assign(config, { PLATINUM_API_KEY: saved.PLATINUM_API_KEY || 'synthetic' });
    try {
      await recordBootRelayTiming({
        sandboxId: sessionId,
        receivedAtMs: epoch + 2_000,
        timeline: [{ label: 'proxy-up', atMs: 100 }, { label: 'config-release-published', atMs: 200 }, { label: 'config-release-proven', atMs: 300 }, { label: 'runtime-ready', atMs: 900 }],
      });
    } finally {
      Object.assign(config, saved);
    }
    expect((await row(startTimingKey(sessionId, epoch))).facts).toMatchObject({ path_access: true, config_source: 'published' });
  });

  test('a boot whose box never reports is sent by the sweep a minute after it answered', async () => {
    const sessionId = await seedSession(project, USER);
    const epoch = Date.now() - 1_000;
    await recordProvisionTiming({
      sandboxId: sessionId, projectId: project.project_id, initSucceededAt: new Date(epoch).toISOString(),
      timeline: { totalMs: 100, marks: [{ label: 'row-active', deltaMs: 100 }] }, provider: 'platinum', attempts: 1,
    });
    await recordSessionStarted({
      userId: USER, accountId: project.account_id, sandboxId: sessionId, projectId: project.project_id, sessionId,
      provider: 'platinum', bootMs: 900, bootEpochMs: epoch, afterWake: false,
    });
    const key = startTimingKey(sessionId, epoch);
    expect((await row(key)).emittedAt).toBeNull();
    await age(key);
    expect(await emitDueStartTimings()).toBeGreaterThanOrEqual(1);
    expect((await row(key)).emittedAt).not.toBeNull();
  });
});
