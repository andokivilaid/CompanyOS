import { afterAll, beforeAll, expect, mock, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import * as providers from '../platform/providers';

let recovery: 'running' | 'recovering' | 'unavailable' | 'throw' = 'recovering';
const recoveredIds: string[] = [];
mock.module('../platform/providers', () => ({
  ...providers,
  getProvider: () => ({
    getStatus: async () => 'removed',
    recoverInPlace: async (id: string) => {
      recoveredIds.push(id);
      if (recovery === 'throw') throw new Error('synthetic provider timeout');
      return recovery;
    },
  }),
}));
const { db } = await import('../shared/db');
const { reapAndReconcileSandboxes } = await import('../projects/reaping/box-reaper');
const accountId = crypto.randomUUID();
const projectId = crypto.randomUUID();

beforeAll(async () => {
  await db.execute(sql`INSERT INTO kortix.accounts (account_id, name) VALUES (${accountId}::uuid, 'reaper-recovery-test')`);
  await db.execute(sql`INSERT INTO kortix.projects (project_id, account_id, name, repo_url)
    VALUES (${projectId}::uuid, ${accountId}::uuid, 'reaper-recovery-test', 'https://example.invalid/recovery.git')`);
});
afterAll(async () => {
  await db.execute(sql`UPDATE kortix.project_sessions SET metadata = '{"deletedAt":"now"}'::jsonb WHERE project_id = ${projectId}::uuid`);
  await db.execute(sql`DELETE FROM kortix.session_sandboxes WHERE project_id = ${projectId}::uuid`);
  await db.execute(sql`DELETE FROM kortix.project_sessions WHERE project_id = ${projectId}::uuid`);
  await db.execute(sql`DELETE FROM kortix.projects WHERE project_id = ${projectId}::uuid`);
  await db.execute(sql`DELETE FROM kortix.accounts WHERE account_id = ${accountId}::uuid`);
});

for (const answer of ['running', 'recovering', 'unavailable', 'throw', 'leased', 'teardown'] as const) {
  test(`active removed runtime consults recovery before loss: ${answer}`, async () => {
    recovery = answer === 'leased' || answer === 'teardown' ? 'recovering' : answer;
    const callsBefore = recoveredIds.length;
    const sandboxId = crypto.randomUUID();
    const sessionId = `reaper-recovery-${sandboxId}`;
    const externalId = `sbx_test_${sandboxId}`;
    await db.execute(sql`INSERT INTO kortix.project_sessions (session_id, account_id, project_id, branch_name, status)
      VALUES (${sessionId}, ${accountId}::uuid, ${projectId}::uuid, ${sessionId}, 'running')`);
    await db.execute(sql`INSERT INTO kortix.session_sandboxes
      (sandbox_id, session_id, account_id, project_id, provider, status, external_id)
      VALUES (${sandboxId}::uuid, ${sessionId}, ${accountId}::uuid, ${projectId}::uuid, 'platinum', 'active', ${externalId})`);
    if (answer === 'leased') {
      await db.execute(sql`UPDATE kortix.session_sandboxes SET metadata =
        jsonb_build_object('runtimeRecoveryLeaseExpiresAtMs', ${Date.now() + 60_000}::bigint)
        WHERE sandbox_id = ${sandboxId}::uuid`);
    }
    if (answer === 'teardown') {
      await db.execute(sql`UPDATE kortix.session_sandboxes SET metadata =
        '{"kortixRemovalIntentAt":"2026-01-01T00:00:00Z"}'::jsonb WHERE sandbox_id = ${sandboxId}::uuid`);
    }
    const result = await reapAndReconcileSandboxes(new Date(), undefined, { sandboxIds: [sandboxId] });
    const row = await db.query.sessionSandboxes.findFirst({ where: (table, { eq }) => eq(table.sandboxId, sandboxId) });
    if (answer === 'leased' || answer === 'teardown') {
      expect(recoveredIds.length).toBe(callsBefore);
    } else {
      expect(recoveredIds).toContain(externalId);
    }
    expect(row?.externalId).toBe(externalId);
    expect(row?.status).toBe(answer === 'running' || answer === 'leased' ? 'active' : answer === 'unavailable' || answer === 'teardown' ? 'stopped' : 'provisioning');
    expect(row?.metadata?.runtimeIdentityState).toBe(answer === 'running' ? 'recovered' : answer === 'recovering' ? 'recovering' : answer === 'unavailable' || answer === 'teardown' ? 'unavailable' : answer === 'leased' ? undefined : 'recovery_claimed');
    expect(result.billingClosed).toBe(answer === 'unavailable' || answer === 'teardown' ? 1 : 0);
  });
}

for (const live of [true, false]) {
  test(`recovery claim respects a ${live ? 'live' : 'expired'} stop acquired after its row was read`, async () => {
    const { claimInPlaceRuntimeRecovery } = await import('../projects/runtime-identity');
    const { stopClaimMetadata } = await import('../projects/session-lifecycle/stop-claim');
    const sandboxId = crypto.randomUUID();
    const sessionId = `reaper-stop-${sandboxId}`;
    const externalId = `sbx_test_${sandboxId}`;
    const now = new Date();
    await db.execute(sql`INSERT INTO kortix.project_sessions (session_id, account_id, project_id, branch_name, status)
      VALUES (${sessionId}, ${accountId}::uuid, ${projectId}::uuid, ${sessionId}, 'running')`);
    await db.execute(sql`INSERT INTO kortix.session_sandboxes
      (sandbox_id, session_id, account_id, project_id, provider, status, external_id)
      VALUES (${sandboxId}::uuid, ${sessionId}, ${accountId}::uuid, ${projectId}::uuid, 'platinum', 'active', ${externalId})`);
    const stale = await db.query.sessionSandboxes.findFirst({ where: (table, { eq }) => eq(table.sandboxId, sandboxId) });
    if (!stale) throw new Error('synthetic runtime row missing');
    const stopMetadata = stopClaimMetadata('synthetic-stop-token', new Date(now.getTime() - (live ? 0 : 86_400_000)));
    await db.execute(sql`UPDATE kortix.session_sandboxes SET metadata = ${JSON.stringify(stopMetadata)}::jsonb
      WHERE sandbox_id = ${sandboxId}::uuid`);
    const claim = await claimInPlaceRuntimeRecovery(stale, now);
    const persisted = await db.query.sessionSandboxes.findFirst({ where: (table, { eq }) => eq(table.sandboxId, sandboxId) });
    if (live) {
      expect(claim).toBeNull();
      expect(persisted?.status).toBe('active');
      expect(persisted?.metadata).toEqual(stopMetadata);
      const callsBefore = recoveredIds.length;
      const result = await reapAndReconcileSandboxes(now, undefined, { sandboxIds: [sandboxId] });
      expect(recoveredIds.length).toBe(callsBefore);
      expect(result.billingClosed).toBe(0);
    } else {
      expect(claim?.row.externalId).toBe(externalId);
      expect(persisted?.status).toBe('provisioning');
    }
  });
}
