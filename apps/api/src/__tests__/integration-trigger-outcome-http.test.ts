import { afterAll, beforeAll, expect, test } from 'bun:test';
import { accounts, accountMembers, projects, projectSessions, projectTriggerExecutions, projectTriggerRuntime, sessionLifecycleCommands, sessionTurns } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { app } from '../index';
import { db } from '../shared/db';
import { createAccountToken } from '../repositories/account-tokens';
import { insertIntoView } from './helpers/compat-views';

const accountId = crypto.randomUUID();
const projectId = crypto.randomUUID();
const foreignProjectId = crypto.randomUUID();
const foreignAccountId = crypto.randomUUID();
const ownerId = crypto.randomUUID();
const memberId = crypto.randomUUID();
const sessionId = crypto.randomUUID();
const privateSessionId = crypto.randomUUID();
const commandId = crypto.randomUUID();
const runId = crypto.randomUUID();
const privateRunId = crypto.randomUUID();
const token = crypto.randomUUID();
const slug = 'outcome-proof';
const base = `/v1/workspaces/${projectId}/triggers/${slug}`;
let auth = '';
let folder = '';
let server: ReturnType<typeof Bun.serve>;
let ordering: 'early-failure' | 'late-failure' | 'other-failure' | 'success' = 'success';
let calls: string[] = [];
let polls = 0;

beforeAll(async () => {
  await db.insert(accounts).values([{ accountId, name: 'Outcome proof' }, { accountId: foreignAccountId, name: 'Other proof' }]);
  await db.insert(projects).values([{ projectId, accountId, name: 'Outcome proof', repoUrl: 'https://example.test/proof.git' }, { projectId: foreignProjectId, accountId: foreignAccountId, name: 'Other proof', repoUrl: 'https://example.test/other.git' }]);
  await insertIntoView(db, accountMembers, [{ accountId, userId: ownerId, accountRole: 'owner' }, { accountId, userId: memberId, accountRole: 'member' }]);
  await db.insert(projectSessions).values([
    { sessionId, projectId, accountId, branchName: sessionId, visibility: 'project', createdBy: ownerId, status: 'stopped' },
    { sessionId: privateSessionId, projectId, accountId, branchName: privateSessionId, visibility: 'private', createdBy: ownerId, status: 'stopped' },
  ]);
  await db.insert(projectTriggerRuntime).values({ projectId, slug, lastStatus: 'fired', lastAttemptAt: new Date() });
  await db.insert(sessionLifecycleCommands).values({ commandId, commandType: 'create_session', source: 'trigger:manual', projectId, accountId, sessionId, status: 'succeeded' });
  await db.insert(projectTriggerExecutions).values([
    { executionId: runId, projectId, slug, scheduleRevision: 'proof', scheduledFor: new Date(), status: 'succeeded', spec: { sessionMode: 'fresh' }, payload: { secret: 'never expose' }, source: 'manual', sessionId, commandId, runStatus: 'running' },
    { executionId: privateRunId, projectId, slug, scheduleRevision: 'private-proof', scheduledFor: new Date(), status: 'succeeded', spec: {}, payload: {}, source: 'manual', sessionId: privateSessionId, runStatus: 'failed', runError: 'PRIVATE ERROR', runEndedAt: new Date() },
  ]);
  await db.insert(sessionTurns).values({ turnToken: token, sessionId, sandboxId: crypto.randomUUID(), projectId, accountId, messageId: 'msg_proof', state: 'ended', endReason: 'failed', endedAt: new Date() });
  auth = (await createAccountToken({ accountId, userId: memberId, name: 'Outcome proof' })).secretKey;
  folder = mkdtempSync(join(tmpdir(), 'outcome-cli-'));
  writeFileSync(join(folder, 'kortix.yaml'), 'name: outcome-proof\ndefault_agent: default\n');
  server = Bun.serve({ port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    calls.push(`${req.method} ${path}`);
    // Only the provider/fire boundary and DELETE are intercepted. Outcome,
    // authorization and session reads go through the real authenticated API.
    if (path === `${base}/fire`) {
      await db.update(projectTriggerRuntime).set({ lastStatus: 'fired', lastError: null, lastAttemptAt: new Date() }).where(eq(projectTriggerRuntime.projectId, projectId));
      await db.update(projectTriggerExecutions).set({ runStatus: 'running', runError: null, runEndedAt: null, runTurnToken: null }).where(eq(projectTriggerExecutions.executionId, runId));
      if (ordering === 'early-failure') await finish('failed');
      if (ordering === 'success') await finish('succeeded');
      return Response.json({ status: 'fired', session_id: sessionId, run_id: runId, command_id: commandId, deduped: false }, { status: 202 });
    }
    if (req.method === 'DELETE') return Response.json({ ok: true });
    if (path === `/v1/workspaces/${projectId}/triggers`) {
      polls += 1;
      if (ordering === 'late-failure' && polls === 2) await finish('failed');
      if (ordering === 'other-failure' && polls >= 2) await otherFailure();
      const [row] = await db.select().from(projectTriggerRuntime).where(eq(projectTriggerRuntime.projectId, projectId));
      return Response.json({ triggers: [{ slug, last_status: row?.lastStatus, last_error: row?.lastError, last_attempt_at: row?.lastAttemptAt?.toISOString() }], errors: [] });
    }
    if (path.endsWith('/outcome')) {
      polls += 1;
      if (ordering === 'late-failure' && polls === 2) await finish('failed');
      if (ordering === 'other-failure') await otherFailure();
    }
    return app.fetch(req);
  } });
  writeFileSync(join(folder, 'config.json'), JSON.stringify({ active: 'proof', hosts: { proof: { url: `http://127.0.0.1:${server.port}`, token: auth, user_id: memberId, user_email: 'proof@example.test', account_id: accountId, logged_in_at: new Date().toISOString() } } }));
});
afterAll(async () => {
  server?.stop(true);
  if (folder) rmSync(folder, { recursive: true, force: true });
  await db.delete(accounts).where(eq(accounts.accountId, accountId));
  await db.delete(accounts).where(eq(accounts.accountId, foreignAccountId));
});
async function otherFailure() {
  await db.update(projectTriggerExecutions).set({ runStatus: 'failed', runError: 'OTHER ERROR', runEndedAt: new Date() }).where(eq(projectTriggerExecutions.executionId, privateRunId));
  await db.update(projectTriggerRuntime).set({ lastStatus: 'failed', lastError: 'OTHER ERROR', lastAttemptAt: new Date() }).where(eq(projectTriggerRuntime.projectId, projectId));
}
async function finish(status: 'failed' | 'succeeded') {
  await db.update(projectTriggerRuntime).set({ lastStatus: status === 'failed' ? 'failed' : 'fired', lastError: status === 'failed' ? 'OWN ERROR' : null, lastAttemptAt: new Date() }).where(eq(projectTriggerRuntime.projectId, projectId));
  await db.update(projectTriggerExecutions).set({ runStatus: status, runError: status === 'failed' ? 'OWN ERROR' : null, runEndedAt: new Date(), runTurnToken: token }).where(eq(projectTriggerExecutions.executionId, runId));
}
async function get(path: string) { return app.request(path, { headers: { Authorization: `Bearer ${auth}` } }); }
const path = (id: string = runId) => `${base}/runs/${id}/outcome`;

test('exact outcome is narrow and scoped to workspace, slug, run and visible session', async () => {
  await finish('failed');
  const response = await get(path());
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ run_id: runId, slug, session_id: sessionId, command_id: commandId, outcome: 'failed', error: 'OWN ERROR', cleanup_session_id: sessionId });
  for (const hidden of [path(privateRunId), path('invalid'), path().replace(slug, 'wrong-slug'), path().replace(projectId, foreignProjectId), path(crypto.randomUUID())]) {
    const denied = await get(hidden);
    expect([403, 404]).toContain(denied.status);
    expect(await denied.text()).not.toContain('ERROR');
  }
});

test('outcome does not query history or spend even when the spend relation is unavailable', async () => {
  await db.execute(sql`ALTER TABLE kortix.gateway_request_logs RENAME TO outcome_unused_logs`);
  try { expect((await get(path())).status).toBe(200); }
  finally { await db.execute(sql`ALTER TABLE kortix.outcome_unused_logs RENAME TO gateway_request_logs`); }
});

test('time-ordered reused result without a matching command receipt is unknown and cannot authorize cleanup', async () => {
  await db.update(sessionLifecycleCommands).set({ commandType: 'continue_session', payload: { wireMessageId: 'different' } }).where(eq(sessionLifecycleCommands.commandId, commandId));
  expect(await (await get(path())).json()).toMatchObject({ outcome: 'unknown', error: null, cleanup_session_id: null });
  await db.update(sessionLifecycleCommands).set({ payload: { wireMessageId: 'msg_proof' } }).where(eq(sessionLifecycleCommands.commandId, commandId));
  expect(await (await get(path())).json()).toMatchObject({ outcome: 'failed', cleanup_session_id: null });
  await db.update(sessionLifecycleCommands).set({ commandType: 'create_session', payload: {} }).where(eq(sessionLifecycleCommands.commandId, commandId));
});

test('missing or mismatched create-command identity cannot authorize a terminal outcome or cleanup', async () => {
  await finish('failed');
  await db.update(projectTriggerExecutions).set({ commandId: crypto.randomUUID() }).where(eq(projectTriggerExecutions.executionId, runId));
  expect(await (await get(path())).json()).toMatchObject({ outcome: 'unknown', cleanup_session_id: null });
  await db.update(projectTriggerExecutions).set({ commandId }).where(eq(projectTriggerExecutions.executionId, runId));
  await db.update(sessionLifecycleCommands).set({ sessionId: privateSessionId }).where(eq(sessionLifecycleCommands.commandId, commandId));
  expect(await (await get(path())).json()).toMatchObject({ outcome: 'unknown', cleanup_session_id: null });
  await db.update(sessionLifecycleCommands).set({ sessionId }).where(eq(sessionLifecycleCommands.commandId, commandId));
  await db.update(projectTriggerExecutions).set({ runEndedAt: null }).where(eq(projectTriggerExecutions.executionId, runId));
  expect(await (await get(path())).json()).toMatchObject({ outcome: 'unknown', cleanup_session_id: null });
});

for (const mode of ['early-failure', 'other-failure', 'late-failure', 'success'] as const) test(`real CLI with persisted exact outcome: ${mode}`, async () => {
  ordering = mode;
  calls = [];
  polls = 0;
  const env: Record<string, string | undefined> = { ...process.env, KORTIX_CONFIG_FILE: join(folder, 'config.json'), KORTIX_NO_UPDATE_CHECK: '1', KORTIX_DISABLE_SANDBOX_ENV_FILE: '1', NO_COLOR: '1' };
  for (const key of ['KORTIX_API_URL', 'KORTIX_TOKEN', 'KORTIX_PROJECT_ID', 'KORTIX_SESSION_ID', 'BASH_ENV']) delete env[key];
  const proc = Bun.spawn([process.execPath, resolve(import.meta.dir, '../../../cli/src/index.ts'), 'triggers', 'fire', slug, '--project', projectId, '--wait', mode === 'other-failure' ? '1s' : '5s'], { cwd: folder, env, stdout: 'pipe', stderr: 'pipe' });
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const [row] = await db.select({ status: projectTriggerExecutions.runStatus }).from(projectTriggerExecutions).where(eq(projectTriggerExecutions.executionId, runId));
  const failed = mode === 'early-failure' || mode === 'late-failure';
  expect(code).toBe(failed ? 1 : 0);
  expect(row?.status).toBe(failed ? 'failed' : mode === 'success' ? 'succeeded' : 'running');
  expect(calls.filter((c) => c.startsWith('DELETE'))).toEqual(failed ? [`DELETE /v1/workspaces/${projectId}/sessions/${sessionId}`] : []);
  if (failed) expect(stderr).toContain('OWN ERROR');
  else expect(stdout).toContain(mode === 'success' ? 'succeeded' : 'still running');
  expect(stderr).not.toContain('OTHER ERROR');
  expect(polls).toBe(mode === 'late-failure' ? 2 : 1);
  expect(calls.some((c) => c.endsWith('/triggers') || c.endsWith('/runs'))).toBe(false);
  console.log(`exact-run ${mode}: persisted=${row?.status} outcome_reads=${polls} deletes=${calls.filter((c) => c.startsWith('DELETE')).length} total_requests=${calls.length}`);
});
