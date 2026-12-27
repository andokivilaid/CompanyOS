/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): the export settings of Config Volume
 * Plan P7.2 over HTTP, and what the export job does with them.
 *
 * - The owner reads the export: before a run, after a run, and the branch
 *   it writes (`kortix` on the account's own repository).
 * - A pause stops the job: a tick writes no commit, and export now answers
 *   409 `config_export_paused`. A resume makes the head due, and the next
 *   tick exports it.
 * - Export now answers 202 `due` while the head waits and 200 `up_to_date`
 *   once it is exported.
 * - An agent session reads the export and exports now; it never pauses
 *   (403 `operation_not_for_agents`). A person without
 *   `project.settings.write` reads it and never pauses it (403). A workspace that keeps its config in git answers
 *   409 `config_volume_off` on all three routes.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { heldChangeFixtures } = await import('./helpers/held-change-fixtures');
const { execFileSync } = await import('node:child_process');
const { runConfigGitExportTick } = await import('../projects/config-git-export/export');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('config-git-export-settings');
const fx = heldChangeFixtures(fake, { prefix: 'kortix-cv-exps-' });
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only apps/api/src/__tests__/integration-config-git-export-settings.test.ts');
  fake.install();
  // The export pushes to a local bare repository without a token.
  process.env.KORTIX_LOCAL_DEV = '1';
});
afterEach(() => {
  fake.beforeCommit = null;
  fake.clearFaults();
});
afterAll(() => {
  if (previousLocalDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = previousLocalDev;
  sleep.mockRestore();
  fake.uninstall();
  cache.remove();
  fx.remove();
});

const exportPath = (w: Workspace, rest = '') => `/v1/workspaces/${w.projectId}/config/export${rest}`;
/** The tip of `branch` in the workspace's bare repository; null when it does not exist. */
function tipOf(w: Workspace, branch: string): string | null {
  try {
    return execFileSync('git', ['--git-dir', w.bare, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).toString().trim();
  } catch {
    return null;
  }
}
/** A tick of the export job a minute from now: every row the routes made due is due then. */
const tick = () => runConfigGitExportTick(new Date(Date.now() + 60_000));

describe('the export settings', () => {
  test('the owner reads the export before it ran and after: null, then ok and up to date on branch kortix; export now answers 200 up_to_date', async () => {
    const { w } = await fx.served();
    // A version after the volume's first, which the export writes.
    expect((await call(w, 'POST', `/v1/workspaces/${w.projectId}/config/changes`, { files: [{ path: 'prompts/note.md', content: 'Synthetic note.\n' }], removes: [], base: fx.headOf(w), message: 'synthetic: a note' })).status).toBe(200);
    const before = await call(w, 'GET', exportPath(w));
    expect(before).toMatchObject({
      status: 200,
      body: { status: null, code: null, paused: false, paused_at: null, head_version_id: fx.headOf(w), last_version_id: null, up_to_date: false, branch: 'kortix' },
    });

    expect(await call(w, 'POST', exportPath(w, '/run'))).toMatchObject({ status: 202, body: { status: 'due' } });
    expect(await tick()).toBeGreaterThan(0);
    expect(tipOf(w, 'kortix')).not.toBeNull();

    const after = await call(w, 'GET', exportPath(w));
    expect(after).toMatchObject({ status: 200, body: { status: 'ok', paused: false, last_version_id: fx.headOf(w), up_to_date: true, branch: 'kortix' } });
    expect(after.body.last_commit_sha).toBe(tipOf(w, 'kortix'));
    expect(await call(w, 'POST', exportPath(w, '/run'))).toMatchObject({ status: 200, body: { status: 'up_to_date' } });
  });

  test('a pause stops the export: a tick writes no commit, export now answers 409 config_export_paused; a resume makes the head due and the next tick exports it', async () => {
    const { w } = await fx.served();
    const paused = await call(w, 'PUT', exportPath(w), { paused: true });
    expect(paused).toMatchObject({ status: 200, body: { paused: true, up_to_date: false } });
    expect(typeof paused.body.paused_at).toBe('string');

    await tick();
    expect(tipOf(w, 'kortix')).toBeNull();
    expect(await call(w, 'GET', exportPath(w))).toMatchObject({ status: 200, body: { paused: true, last_version_id: null } });
    expect(await call(w, 'POST', exportPath(w, '/run'))).toMatchObject({ status: 409, body: { status: 'refused', http_status: 409, code: 'config_export_paused' } });
    // A new version lands while the export is paused: still no commit.
    expect((await call(w, 'POST', `/v1/workspaces/${w.projectId}/config/changes`, { files: [{ path: 'prompts/note.md', content: 'Synthetic note.\n' }], removes: [], base: fx.headOf(w), message: 'synthetic: a note' })).status).toBe(200);
    await tick();
    expect(tipOf(w, 'kortix')).toBeNull();

    const resumed = await call(w, 'PUT', exportPath(w), { paused: false });
    expect(resumed).toMatchObject({ status: 200, body: { paused: false, paused_at: null } });
    expect(await tick()).toBeGreaterThan(0);
    expect(await call(w, 'GET', exportPath(w))).toMatchObject({ status: 200, body: { status: 'ok', last_version_id: fx.headOf(w), up_to_date: true } });
  });

  test("an agent session reads the export and exports now, and never pauses it (403 operation_not_for_agents); a person without project.settings.write reads it and never pauses it (403)", async () => {
    const { w, writers } = await fx.served();
    const session = await fx.agentSession(w, writers.ownerId, ['project.read', 'project.gitops.read', 'project.gitops.push', 'project.settings.write']);
    expect(await call(session.bearer, 'GET', exportPath(w))).toMatchObject({ status: 200, body: { paused: false } });
    expect(await call(session.bearer, 'POST', exportPath(w, '/run'))).toMatchObject({ status: 202, body: { status: 'due' } });
    expect(await call(session.bearer, 'PUT', exportPath(w), { paused: true })).toMatchObject({ status: 403, body: { code: 'operation_not_for_agents' } });
    expect(await call(w, 'GET', exportPath(w))).toMatchObject({ status: 200, body: { paused: false } });

    const person = await fx.personWithout(w, ['project.settings.write']);
    expect(await call(person.bearer, 'PUT', exportPath(w), { paused: true })).toMatchObject({ status: 403 });
    expect(await call(person.bearer, 'GET', exportPath(w))).toMatchObject({ status: 200, body: { paused: false } });
  });

  test('a workspace that keeps its config in git answers 409 config_volume_off on all three routes', async () => {
    const w = await fx.workspace('off');
    for (const [method, path, body] of [
      ['GET', exportPath(w), undefined],
      ['POST', exportPath(w, '/run'), undefined],
      ['PUT', exportPath(w), { paused: true }],
    ] as const) {
      expect([method, await call(w, method, path, body)]).toMatchObject([method, { status: 409, body: { code: 'config_volume_off' } }]);
    }
  });
});
