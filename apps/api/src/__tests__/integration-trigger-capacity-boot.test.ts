/** Real schedule, lifecycle, provisioning rows and boot handoff; only cloud edges are synthetic. */
import { afterAll, expect, mock, spyOn, test } from 'bun:test';
import { projectSessions, projectTriggerExecutions, projectTriggerRuntime, projects, sessionSandboxes } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import { seedProject, removeSeeded, type SeededProject } from './helpers/integration-fixtures';
import { createLocalGitUpstream } from './helpers/local-git-upstream';

const upstream = createLocalGitUpstream('capacity-boot', { 'kortix.yaml': 'kortix_version: 3\ndefault_agent: helper\nagents:\n  helper: {}\n' });
const original = { KORTIX_URL: config.KORTIX_URL, KORTIX_BILLING_INTERNAL_ENABLED: config.KORTIX_BILLING_INTERNAL_ENABLED, KORTIX_WORKSPACE_VOLUMES: config.KORTIX_WORKSPACE_VOLUMES };
Object.assign(config, { KORTIX_URL: 'https://capacity.invalid', KORTIX_BILLING_INTERNAL_ENABLED: false, KORTIX_WORKSPACE_VOLUMES: 'off' });
const capacity = 'platinum POST /v1/sandboxes -> 503 {"error":"no capacity: no host has enough free vCPU for this sandbox","code":"capacity","resource":"cpu"}';
let calls: Array<Record<string, unknown>> = [];
let failures = 1;
let failure = capacity;
const providers = await import('../platform/providers');
mock.module('../platform/providers', () => ({ ...providers, getProvider: () => ({
  name: 'platinum', networkBoundaryAtCreate: true,
  provisioning: { async: true, stages: [{ id: 'boot', progress: 50, message: 'Booting' }] },
  create: async (opts: Record<string, unknown>) => {
    calls.push(opts);
    if (calls.length <= failures) throw new Error(failure);
    return { externalId: `capacity-${opts.sandboxId}`, baseUrl: 'https://sandbox.invalid', metadata: {} };
  },
  syncNetworkBoundary: async () => {}, remove: async () => {}, stop: async () => {},
}) }));
const builder = await import('../snapshots/builder');
mock.module('../snapshots/builder', () => ({ ...builder,
  ensureSessionImage: async () => ({ snapshotName: 'synthetic-image', slug: 'default', contentHash: 'synthetic', isDefault: true, built: false }),
  resolveTemplate: async () => ({}),
}));
const catalog = await import('../llm-gateway/models/servable-catalog');
mock.module('../llm-gateway/models/servable-catalog', () => ({ ...catalog, servableProjectCatalog: async () => ({ models: { 'kortix/probe': { enabled: true } } }) }));
const probe = await import('../projects/lib/session-callback-probe');
mock.module('../projects/lib/session-callback-probe', () => ({ ...probe, sandboxCallbackUnreachableReason: () => null, sandboxCallbackDeadTunnelReason: async () => null }));
const tokens = await import('../repositories/account-tokens');
mock.module('../repositories/account-tokens', () => ({ ...tokens, createAccountToken: async () => ({ secretKey: 'synthetic-session-token' }) }));
const { claimDueScheduleSlots, claimTriggerExecutionById } = await import('../projects/trigger-execution-store');
const { runTriggerExecution } = await import('../projects/lib/trigger-execution-run');
const { triggerScheduleRevision } = await import('../projects/trigger-schedule');
const { claimInitialTurn } = await import('../projects/routes/turn-stream-handlers');
const { acceptSandboxTurn } = await import('../projects/sandbox-turn-lifecycle');
const { person } = await import('./helpers/project-folder-follow');
const { SANDBOX_INIT_MAX_ATTEMPTS, CAPACITY_QUICK_RETRY_DELAYS_MS } = await import('../platform/services/sandbox-init-state');
const seeded: SeededProject[] = [];
const sleep = Bun.sleep;
const sleepSpy = spyOn(Bun, 'sleep').mockImplementation((ms) => sleep(Math.min(Number(ms), 1)));
afterAll(async () => {
  sleepSpy.mockRestore();
  Object.assign(config, original);
  upstream.remove();
  for (const p of seeded) {
    await db.execute(sql`DELETE FROM kortix.session_turns WHERE project_id = ${p.project_id}::uuid`);
    await db.update(projectSessions).set({ metadata: sql`coalesce(${projectSessions.metadata}, '{}'::jsonb) || '{"deletedAt":"test cleanup"}'::jsonb` }).where(eq(projectSessions.projectId, p.project_id));
    await db.delete(sessionSandboxes).where(eq(sessionSandboxes.projectId, p.project_id));
  }
  await removeSeeded(seeded);
});

async function scheduledRun() {
  calls = [];
  const p = await seedProject('capacity-boot');
  seeded.push(p);
  await db.update(projects).set({ repoUrl: upstream.repoUrl }).where(eq(projects.projectId, p.project_id));
  await person({ accountId: p.account_id, projectId: p.project_id }, 'owner', { accountRole: 'owner' });
  const spec = { slug: 'capacity', path: 'kortix.yaml#triggers.capacity', name: 'Capacity', type: 'cron', agent: 'helper', model: null,
    enabled: true, promptTemplate: 'Perform one business pass', cron: '0 * * * * *', runAt: null, timezone: 'UTC', secretEnv: null,
    sessionMode: 'fresh', pinnedSessionId: null, sessionKey: null, filter: null } as const;
  const now = new Date();
  await db.insert(projectTriggerRuntime).values({ projectId: p.project_id, slug: spec.slug, triggerType: 'cron', enabled: true,
    scheduleCron: spec.cron, scheduleTimezone: 'UTC', scheduleRevision: triggerScheduleRevision(spec), scheduleSpec: spec, nextFireAt: now });
  const slots = await claimDueScheduleSlots({ now, limit: 100 });
  const slot = slots.find(s => s.execution.projectId === p.project_id);
  if (!slot) throw new Error('schedule slot was not claimed');
  expect((await claimDueScheduleSlots({ now, limit: 100 })).filter(s => s.execution.projectId === p.project_id)).toEqual([]);
  const claimed = await claimTriggerExecutionById(slot.execution.executionId, 'capacity-test', new Date(Date.now() + 1_000));
  if (!claimed) throw new Error('execution was not claimed');
  const result = await runTriggerExecution(claimed);
  expect(result.outcome, JSON.stringify(result)).toBe('fired');
  const sessions = await db.select().from(projectSessions).where(eq(projectSessions.projectId, p.project_id));
  expect(sessions).toHaveLength(1);
  const session = sessions[0];
  if (!session) throw new Error('session was not created');
  let box;
  for (let n = 0; n < 500; n++) {
    [box] = await db.select().from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, session.sessionId));
    const [current] = await db.select({ status: projectSessions.status }).from(projectSessions).where(eq(projectSessions.sessionId, session.sessionId));
    if (box?.status === 'active' || (box?.status === 'error' && current?.status === 'failed')) break;
    await sleep(10);
  }
  if (!box) throw new Error('provisioning did not create a sandbox row');
  return { p, session, box, executionId: claimed.executionId };
}

test('one scheduled occurrence retries CPU placement then hands off exactly one first turn', async () => {
  const { p, session, box, executionId } = await scheduledRun();
  expect(box.status, JSON.stringify(box.metadata)).toBe('active');
  expect(calls).toHaveLength(2);
  const [firstCreate, retryCreate] = calls;
  if (!firstCreate || !retryCreate) throw new Error('expected two create attempts');
  expect(retryCreate.sandboxId).toBe(session.sessionId);
  expect(retryCreate.createAttempt).toBe(firstCreate.createAttempt);
  const responder = { json: (body: unknown, status = 200) => Response.json(body, { status }) };
  const boot = { sessionId: session.sessionId, projectId: p.project_id, accountId: p.account_id, agentName: 'helper', promptBody: true };
  const claim = async () => {
    const [current] = await db.select().from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, session.sessionId));
    if (!current) throw new Error('sandbox row disappeared');
    return (await (await claimInitialTurn(responder, session.sessionId, current.metadata, session.metadata ?? {}, null, boot)).json()).initial_turn;
  };
  const first = await claim();
  expect(first).not.toBeNull();
  expect(await claim()).toEqual(first);
  expect(await acceptSandboxTurn({ sandboxId: session.sessionId }, first.turn_token, { runtimeSessionId: 'root', messageId: first.message_id })).toBe(true);
  expect(await claim()).toBeNull();
  const turns = await db.execute(sql`SELECT state, message_id FROM kortix.session_turns WHERE session_id = ${session.sessionId}`);
  expect(Array.from(turns)).toEqual([{ state: 'active', message_id: first.message_id }]);
  expect(await db.select().from(projectTriggerExecutions).where(eq(projectTriggerExecutions.executionId, executionId))).toHaveLength(1);
  expect(await db.select().from(projectSessions).where(eq(projectSessions.projectId, p.project_id))).toHaveLength(1);
});

for (const scenario of [
  { name: 'exhausted CPU placement', error: capacity, attempts: 1 + CAPACITY_QUICK_RETRY_DELAYS_MS.length },
  { name: 'permanent organization pool refusal', error: 'platinum POST /v1/sandboxes -> 429 {"error":"resource pool exhausted for this organization"}', attempts: 1 },
  { name: 'uncertain network response', error: 'fetch failed: connection reset after sending create', attempts: SANDBOX_INIT_MAX_ATTEMPTS },
]) {
  test(`${scenario.name} never hands a business turn to a runtime`, async () => {
    failures = 100;
    failure = scenario.error;
    const { session, box } = await scheduledRun();
    expect(box.status, JSON.stringify(box.metadata)).toBe('error');
    expect(calls).toHaveLength(scenario.attempts);
    expect(new Set(calls.map(call => call.createAttempt)).size).toBe(1);
    const turns = await db.execute(sql`SELECT state FROM kortix.session_turns WHERE session_id = ${session.sessionId}`);
    expect(Array.from(turns)).toEqual([]);
    expect(box.externalId).toBeNull();
    const [persisted] = await db.select().from(projectSessions).where(eq(projectSessions.sessionId, session.sessionId));
    if (!persisted) throw new Error('session row disappeared');
    expect(persisted.status).toBe('failed');
  });
}
