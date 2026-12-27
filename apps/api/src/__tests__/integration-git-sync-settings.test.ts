/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * the GitHub sync setting over HTTP (`routes/git-sync.ts`).
 *
 * - Off by default. An owner turns it on and off; the state follows, and
 *   turning it on twice changes nothing.
 * - Only an owner or admin of the account turns it on or confirms a delete,
 *   not a workspace manager and not an agent. Everyone else who reads git sees the status without a path.
 * - Sync now answers 202, or 409 `git_sync_off` while it is off.
 * - A large delete is confirmed by its digest, never by another one.
 * - A workspace that keeps its config in git answers 409
 *   `config_volume_off` on all four routes. Turning `config_volume` off turns
 *   the sync off, and it stays off when the switch goes on again.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { auditEvents, repoSyncLinks } from '@kortix/db';
import { runFeatureFlagToggleEffects } from '../feature-flags/toggle-effects';
import { findSyncLink, recordConflicts, writeSyncLink, claimSyncLink } from '../projects/repo-sync/store';
import { db } from '../shared/db';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { heldChangeFixtures } = await import('./helpers/held-change-fixtures');

const fake = fakePlatinum();
const fx = heldChangeFixtures(fake, { prefix: 'kortix-git-sync-' });
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only apps/api/src/__tests__/integration-git-sync-settings.test.ts');
  fake.install();
});
afterAll(() => {
  sleep.mockRestore();
  fake.uninstall();
  fx.remove();
});

const at = (w: Workspace, rest = '') => `/v1/workspaces/${w.projectId}/git/sync${rest}`;
const DELETES = { from: 'github', count: 12, total: 20, paths: ['docs/a.md', 'docs/b.md'], digest: 'd'.repeat(40) } as const;

/** What a pass would leave on the link: an invalid manifest, a large delete and a conflict. */
async function waitForAPerson(w: Workspace): Promise<void> {
  const link = (await claimSyncLink((await findSyncLink(w.projectId))!.linkId))!;
  await recordConflicts(link.linkId, [{ path: 'docs/plan.md', side: 'folder', winner: 'github', reason: 'newer', commitSha: 'a'.repeat(40), versionId: null }]);
  await writeSyncLink(
    link,
    { status: 'blocked', pending: false, deletes: { ...DELETES, paths: [...DELETES.paths] }, lastErrorCode: 'large_delete', lastErrorMessage: 'A large delete waits.', lastErrorPaths: ['docs/a.md'] },
    { done: true },
  );
}

const auditedActions = async (w: Workspace) =>
  (await db.select({ action: auditEvents.action }).from(auditEvents).where(eq(auditEvents.resourceId, w.projectId))).map((e) => e.action).filter((a) => a.startsWith('project.git_sync.'));

describe('the GitHub sync setting', () => {
  test('off by default; an owner turns it on and off, and each change is audited once', async () => {
    const { w } = await fx.served();
    expect(await call(w, 'GET', at(w))).toMatchObject({
      status: 200,
      body: { enabled: false, status: 'off', branch: 'main', commit_sha: null, problem: null, deletes: null, conflicts: [], left_out: { total: 0, files: [] }, can_manage: true },
    });
    expect(await call(w, 'POST', at(w, '/run'))).toMatchObject({ status: 409, body: { status: 'refused', http_status: 409, code: 'git_sync_off' } });

    const on = await call(w, 'PUT', at(w), { enabled: true });
    expect(on).toMatchObject({ status: 200, body: { enabled: true, status: 'starting' } });
    expect(typeof on.body.enabled_at).toBe('string');
    expect(await call(w, 'PUT', at(w), { enabled: true })).toMatchObject({ status: 200, body: { enabled: true, enabled_at: on.body.enabled_at } });
    expect(await call(w, 'POST', at(w, '/run'))).toMatchObject({ status: 202, body: { status: 'due' } });
    // The export setting names the branch the sync writes.
    expect(await call(w, 'GET', `/v1/workspaces/${w.projectId}/config/export`)).toMatchObject({ status: 200, body: { branch: 'main' } });

    expect(await call(w, 'PUT', at(w), { enabled: false })).toMatchObject({ status: 200, body: { enabled: false, status: 'off', enabled_at: null } });
    expect(await auditedActions(w)).toEqual(expect.arrayContaining(['project.git_sync.enable', 'project.git_sync.disable']));
    expect((await auditedActions(w)).length).toBe(2);
    expect((await call(w, 'PUT', at(w), {})).status).toBe(400);
  });

  test('a workspace manager and an agent see the status without a path, and change nothing', async () => {
    const { w, writers } = await fx.served();
    await call(w, 'PUT', at(w), { enabled: true });
    await waitForAPerson(w);
    expect(await call(w, 'GET', at(w))).toMatchObject({
      status: 200,
      body: {
        status: 'needs_attention',
        problem: { code: 'large_delete', message: 'A large delete waits.', paths: ['docs/a.md'] },
        deletes: DELETES,
        conflicts: [{ path: 'docs/plan.md', winner: 'github', reason: 'newer', commit_sha: 'a'.repeat(40), version_id: null }],
        can_manage: true,
      },
    });

    const manager = await fx.personWithout(w, []);
    const session = await fx.agentSession(w, writers.ownerId, ['project.read', 'project.gitops.read', 'project.gitops.push', 'project.settings.write']);
    for (const reader of [manager.bearer, session.bearer]) {
      const seen = await call(reader, 'GET', at(w));
      expect(seen).toMatchObject({
        status: 200,
        body: { enabled: true, status: 'needs_attention', problem: { code: 'large_delete', message: '', paths: [] }, deletes: { count: 12, paths: [] }, conflicts: [], left_out: { files: [] }, can_manage: false },
      });
      expect(JSON.stringify(seen.body)).not.toContain('docs/');
      expect((await call(reader, 'PUT', at(w), { enabled: false })).status).toBe(403);
      expect((await call(reader, 'POST', at(w, '/deletes/confirm'), { digest: DELETES.digest })).status).toBe(403);
    }
    expect(await call(session.bearer, 'PUT', at(w), { enabled: false })).toMatchObject({ body: { code: 'operation_not_for_agents' } });
    expect(await call(session.bearer, 'POST', at(w, '/run'))).toMatchObject({ status: 202 });
    expect((await findSyncLink(w.projectId))!.enabled).toBe(true);
  });

  test('a large delete is confirmed by the digest the person saw, and by no other', async () => {
    const { w } = await fx.served();
    await call(w, 'PUT', at(w), { enabled: true });
    await waitForAPerson(w);
    expect(await call(w, 'POST', at(w, '/deletes/confirm'), { digest: 'e'.repeat(40) })).toMatchObject({ status: 409, body: { code: 'git_sync_deletes_changed' } });
    expect((await findSyncLink(w.projectId))!.deletesConfirmed).toBeNull();
    expect((await call(w, 'POST', at(w, '/deletes/confirm'), { digest: DELETES.digest })).status).toBe(200);
    expect(await findSyncLink(w.projectId)).toMatchObject({ deletesConfirmed: DELETES.digest, nextAttemptAt: null });
  });

  test('a workspace that keeps its config in git answers 409 config_volume_off; turning config_volume off turns the sync off for good', async () => {
    const off = await fx.workspace('off');
    for (const [method, path, body] of [
      ['GET', at(off), undefined],
      ['PUT', at(off), { enabled: true }],
      ['POST', at(off, '/run'), undefined],
      ['POST', at(off, '/deletes/confirm'), { digest: DELETES.digest }],
    ] as const) {
      expect([method, path, await call(off, method, path, body)]).toMatchObject([method, path, { status: 409, body: { code: 'config_volume_off' } }]);
    }
    expect(await db.select().from(repoSyncLinks).where(eq(repoSyncLinks.projectId, off.projectId))).toEqual([]);

    const { w } = await fx.served();
    await call(w, 'PUT', at(w), { enabled: true });
    const [on, cleared] = [{ experimental: { config_volume: true } }, { experimental: { config_volume: false } }];
    const toggled = (metadata: object, previousMetadata: object) =>
      runFeatureFlagToggleEffects({ key: 'config_volume', projectId: w.projectId, accountId: w.accountId, metadata, previousMetadata });
    await toggled(on, on);
    expect((await findSyncLink(w.projectId))!.enabled).toBe(true);
    await toggled(cleared, on);
    expect((await findSyncLink(w.projectId))!.enabled).toBe(false);
    await toggled(on, cleared);
    expect((await findSyncLink(w.projectId))!.enabled).toBe(false);
  });
});
