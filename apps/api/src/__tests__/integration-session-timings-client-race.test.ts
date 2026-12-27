/** Real PostgreSQL and authenticated loopback HTTP; no analytics or provider traffic. */
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { accountMembers, gatewayRequestLogs, projectSessions, sessionTimings } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import postgres from 'postgres';
// eslint-disable-next-line kortix-api/layers -- Integration fixture exercises the assembled HTTP boundary without starting workers.
import { app } from '../app';
import { config } from '../config';
import { logger } from '../lib/logger';
import { createAccountToken } from '../repositories/account-tokens';
import { emitDuePromptTimings } from '../projects/surface';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';
import { localTestDatabaseUrl, removeSeeded, seedProject, seedSession, type SeededProject } from './helpers/integration-fixtures';

const owner = crypto.randomUUID();
const colleague = crypto.randomUUID();
const clientSteps = { client_send_ms: 9, client_post_ms: 15, client_visible_ms: 450 };
const serverSteps = { queue_ms: 10, handoff_ms: 20, box_prep_ms: 30, box_model_wait_ms: 150, first_output_ms: 30 };
const records = spyOn(logger, 'info');
let project: SeededProject;
let ownerToken: string;
let colleagueToken: string;
let server: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
  localTestDatabaseUrl();
  expect(config.POSTHOG_PROJECT_KEY).toBeFalsy();
  project = await seedProject('timing-client-race');
  for (const id of [owner, colleague]) {
    await db.execute(sql`insert into auth.users (id, email) values (${id}::uuid, ${`${id}@example.test`})`);
  }
  await insertIntoView(db, accountMembers, [
    { accountId: project.account_id, userId: owner, accountRole: 'owner' },
    { accountId: project.account_id, userId: colleague, accountRole: 'member' },
  ]);
  ownerToken = (await createAccountToken({ accountId: project.account_id, userId: owner, name: 'timing-owner' })).secretKey;
  colleagueToken = (await createAccountToken({ accountId: project.account_id, userId: colleague, name: 'timing-colleague' })).secretKey;
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch });
});

afterAll(async () => {
  server?.stop(true);
  records.mockRestore();
  await db.delete(sessionTimings).where(eq(sessionTimings.projectId, project.project_id));
  await db.delete(gatewayRequestLogs).where(eq(gatewayRequestLogs.projectId, project.project_id));
  await db.delete(projectSessions).where(eq(projectSessions.projectId, project.project_id));
  await removeSeeded([project]);
  for (const id of [owner, colleague]) await db.execute(sql`delete from auth.users where id = ${id}::uuid`);
});

const read = async (key: string) => {
  const [row] = await db.select().from(sessionTimings).where(eq(sessionTimings.key, key));
  if (!row) throw new Error('Timing fixture missing');
  return row;
};

async function report(sessionId: string, messageId: string, token?: string) {
  return fetch(new URL(`/v1/workspaces/${project.project_id}/sessions/${sessionId}/prompt-timings`, server.url), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ message_id: messageId, ...clientSteps }),
  });
}

for (const gateway of ['present', 'missing'] as const) {
  for (const ordering of ['before', 'during', 'after'] as const) {
    test(`client steps ${ordering} sweep, gateway ${gateway}`, async () => {
      const sessionId = await seedSession(project, owner);
      await db.update(projectSessions).set({ visibility: 'project', initiatorType: 'member' }).where(eq(projectSessions.sessionId, sessionId));
      const messageId = `msg_${crypto.randomUUID()}`;
      const key = `${sessionId}:${messageId}`;
      await db.insert(sessionTimings).values({
        kind: 'prompt', key, projectId: project.project_id, sessionId, messageId,
        startedAt: new Date(Date.now() - 180_000), steps: serverSteps,
        facts: { person: owner, client: 'web', path: 'running', turn_message_id: messageId },
        completedAt: new Date(Date.now() - 120_000),
      });
      if (gateway === 'present') {
        await db.insert(gatewayRequestLogs).values({
          requestId: crypto.randomUUID(), accountId: project.account_id, projectId: project.project_id, sessionId,
          requestedModel: 'test-model', resolvedModel: 'test-model', provider: 'test-provider', status: 200, ok: true,
          metadata: { turnId: messageId, timing: { prep_ms: 12, upstream_response_ms: 120 } },
        });
      }
      const before = await read(key);
      expect((await report(sessionId, messageId)).status).toBe(401);
      expect((await report(sessionId, messageId, colleagueToken)).status).toBe(404);
      expect(await read(key)).toEqual(before);

      const accept = async () => {
        const response = await report(sessionId, messageId, ownerToken);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ ok: true });
        // The accepted values must be durable BEFORE the blocked gateway read resumes.
        expect((await read(key)).steps).toMatchObject({ ...serverSteps, ...clientSteps });
      };
      if (ordering === 'before') await accept();
      if (ordering === 'during') {
        const lock = postgres(localTestDatabaseUrl(), { max: 1 });
        const monitor = postgres(localTestDatabaseUrl(), { max: 1 });
        let sweep: Promise<number> | undefined;
        try {
          await lock`begin`;
          await lock`lock table kortix.gateway_request_logs in access exclusive mode`;
          const [blocker] = await lock`select pg_backend_pid() as pid`;
          sweep = emitDuePromptTimings(1);
          const deadline = Date.now() + 5_000;
          let waiting = false;
          while (!waiting && Date.now() < deadline) {
            const blocked = await monitor`select pid from pg_stat_activity
              where datname = current_database() and wait_event_type = 'Lock'
              and ${blocker.pid} = any(pg_blocking_pids(pid)) and query like '%gateway_request_logs%'`;
            waiting = blocked.length > 0;
          }
          expect(waiting).toBe(true);
          expect((await read(key)).emittedAt).not.toBeNull();
          await accept();
        } finally {
          await lock`rollback`;
          await sweep;
          await Promise.all([lock.end(), monitor.end()]);
        }
      } else {
        await emitDuePromptTimings(1);
      }
      if (ordering === 'after') await accept();
      const done = await read(key);
      expect(done.steps).toMatchObject({ ...serverSteps, ...clientSteps });
      expect(done.facts).toMatchObject({ person: owner, client: 'web', path: 'running', turn_message_id: messageId });
      expect(done.emittedAt).not.toBeNull();
      if (gateway === 'present') {
        expect(done.steps).toMatchObject({ gateway_prep_ms: 12, model_first_byte_ms: 120 });
        expect(done.facts).toMatchObject({ provider: 'test-provider', model: 'test-model' });
        expect(done.facts).not.toHaveProperty('gateway_missing');
      } else {
        expect(done.steps).not.toHaveProperty('model_first_byte_ms');
        expect(done.facts).toMatchObject({ gateway_missing: true });
      }
      expect(await emitDuePromptTimings(1)).toBe(0);
      const emitted = records.mock.calls.filter(([message, fields]) => message === '[session-timings] record' && fields?.session_id === sessionId);
      expect(emitted).toHaveLength(1);
      expect(emitted[0][1]).toMatchObject({
        ...serverSteps, server_first_output_ms: 240, client: 'web', path: 'running',
        ...(gateway === 'present'
          ? { gateway_prep_ms: 12, model_first_byte_ms: 120, provider: 'test-provider', model: 'test-model' }
          : { gateway_missing: true }),
      });
      expect(emitted[0][1]).not.toHaveProperty('person');
      expect(emitted[0][1]).not.toHaveProperty('turn_message_id');
      if (ordering === 'after') {
        expect(emitted[0][1]).not.toHaveProperty('client_visible_ms');
      } else {
        expect(emitted[0][1]).toMatchObject({ ...clientSteps, network_and_render_ms: 201 });
      }
    });
  }
}
