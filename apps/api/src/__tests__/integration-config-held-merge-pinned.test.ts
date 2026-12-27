/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): the merge of a held config change asks
 * the merging person the pinned-session checks of the trigger routes
 * (Config Volume Plan P4.4). The handler agent checks:
 * integration-config-held-merge-triggers.test.ts.
 *
 * - A trigger pinned to a session, new or changed in any field (a new prompt
 *   included, as PATCH /triggers reads the session on every edit): the
 *   person must be able to read the session, and it must not be deleted.
 * - A new pinned trigger, or one that starts something else: the person must
 *   also be able to run the session's agent.
 * - A refusal answers 403 `agent_not_accessible`, saves nothing, leaves the
 *   request open with its files, and never names the session's agent. A
 *   private and a deleted session read the same.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { heldChangeFixtures, ROSTER } = await import('./helpers/held-change-fixtures');
const { statusOf } = await import('./helpers/held-scope-fixtures');
const { heldMergeTriggerFixtures, cronTrigger } = await import('./helpers/held-merge-trigger-fixtures');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('config-held-merge-pinned');
const fx = heldChangeFixtures(fake, { prefix: 'kortix-cv-heldp-' });
const { mergePath, closeWide, merger, holdConfig, ownerSaves, sessionOf } = heldMergeTriggerFixtures(fx);
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only apps/api/src/__tests__/integration-config-held-merge-pinned.test.ts');
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
  setNoticeBatchHoldForTests(60_000);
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

/** kortix.yaml with one cron trigger `slug` pinned to session `sessionId`; `extra` adds its own lines. */
const pinnedConfig = (slug: string, sessionId: string, ...extra: string[]) => `${ROSTER}triggers:\n${cronTrigger(slug, 'session_mode: pinned', `session_id: ${sessionId}`, ...extra)}`;

/** The sentence of a refused pinned session: the same for a private and a deleted session. */
const NOT_OPEN = 'It is pinned to a session you may not open, or to one that no longer exists.';

describe('the merge asks the merging person the pinned-session checks the trigger routes ask', () => {
  test("a held trigger pinned to a session of wide that the person may read: 403; one pinned to a session the person may not open: 403, naming neither the session's agent nor its existence; the owner merges the first", async () => {
    const { w, writers } = await fx.served();
    await closeWide(w);
    const person = await merger(w);
    const shared = await sessionOf(w, 'wide', w.owner, 'project');
    const ownersOnly = await sessionOf(w, 'worker', w.owner, 'private');
    // The session read route: the person reads the shared session, not the owner's private one.
    expect((await call(person.bearer, 'GET', `/v1/projects/${w.projectId}/sessions/${shared}`)).status).toBe(200);
    expect((await call(person.bearer, 'GET', `/v1/projects/${w.projectId}/sessions/${ownersOnly}`)).status).toBe(404);
    const toShared = await holdConfig(w, writers.ownerId, { 'kortix.yaml': pinnedConfig('side-pinned', shared) });
    const toPrivate = await holdConfig(w, writers.ownerId, { 'kortix.yaml': pinnedConfig('side-pinned', ownersOnly) });
    const base = fx.headOf(w);
    const mark = fake.writes.length;

    const agentRefused = await call(person.bearer, 'POST', mergePath(w, toShared), {});
    expect(agentRefused).toMatchObject({ status: 403, body: { code: 'agent_not_accessible', action: 'project.trigger.create' } });
    expect(String(agentRefused.body.message)).toContain('trigger "side-pinned"');
    expect(String(agentRefused.body.message)).toContain('a session whose agent you may not run');
    const sessionRefused = await call(person.bearer, 'POST', mergePath(w, toPrivate), {});
    expect(sessionRefused).toMatchObject({ status: 403, body: { code: 'agent_not_accessible', action: 'project.trigger.create' } });
    expect(String(sessionRefused.body.message)).toContain(NOT_OPEN);
    expect(String(sessionRefused.body.message)).not.toContain('worker');
    expect(fx.headOf(w)).toBe(base);
    expect(fx.commitsSince(mark)).toEqual([]);
    expect([await statusOf(toShared), await statusOf(toPrivate)]).toEqual(['open', 'open']);

    expect((await call(w, 'POST', mergePath(w, toShared), {})).status).toBe(200);
    expect(fx.fileAtHead(w, 'kortix.yaml')).toContain(`session_id: ${shared}`);
  });

  test('a held change that only rewrites the prompt of a trigger pinned to a session the person may not open: 403 agent_not_accessible for project.trigger.update, nothing saved, the request open with its files; the owner merges it. A change that leaves that trigger as it was asks no session read', async () => {
    const { w, writers } = await fx.served();
    const person = await merger(w);
    const ownersOnly = await sessionOf(w, 'worker', w.owner, 'private');
    await ownerSaves(w, { 'kortix.yaml': pinnedConfig('side-pin-private', ownersOnly) });
    const untouched = await holdConfig(w, writers.ownerId, { 'prompts/notes.md': 'Synthetic notes.\n' });
    expect((await call(person.bearer, 'POST', mergePath(w, untouched), {})).status).toBe(200);
    const crId = await holdConfig(w, writers.ownerId, { 'kortix.yaml': pinnedConfig('side-pin-private', ownersOnly).replace('prompt: synthetic', 'prompt: synthetic, reworded') });
    const base = fx.headOf(w);
    const mark = fake.writes.length;

    const refused = await call(person.bearer, 'POST', mergePath(w, crId), {});
    expect(refused).toMatchObject({ status: 403, body: { code: 'agent_not_accessible', action: 'project.trigger.update' } });
    expect(String(refused.body.message)).toContain('changes trigger "side-pin-private"');
    expect(String(refused.body.message)).toContain(NOT_OPEN);
    expect(fx.headOf(w)).toBe(base);
    expect(fx.commitsSince(mark)).toEqual([]);
    expect(await statusOf(crId)).toBe('open');
    expect((await fx.heldFiles(crId)).map((f) => f.path)).toEqual(['kortix.yaml']);

    expect((await call(w, 'POST', mergePath(w, crId), {})).status).toBe(200);
    expect(fx.fileAtHead(w, 'kortix.yaml')).toContain('prompt: synthetic, reworded');
  });

  test('a held trigger pinned to a deleted session whose agent the person may run: 403 agent_not_accessible, the same sentence as a private session, nothing saved, the request open; the owner gets the same 403', async () => {
    const { w, writers } = await fx.served();
    const person = await merger(w);
    const deleted = await sessionOf(w, 'worker', w.owner, 'project', true);
    const crId = await holdConfig(w, writers.ownerId, { 'kortix.yaml': pinnedConfig('side-pin-deleted', deleted) });
    const base = fx.headOf(w);
    const mark = fake.writes.length;

    for (const merging of [person.bearer, w]) {
      const refused = await call(merging, 'POST', mergePath(w, crId), {});
      expect(refused).toMatchObject({ status: 403, body: { code: 'agent_not_accessible', action: 'project.trigger.create' } });
      expect(String(refused.body.message)).toContain('adds trigger "side-pin-deleted"');
      expect(String(refused.body.message)).toContain(NOT_OPEN);
    }
    expect(fx.headOf(w)).toBe(base);
    expect(fx.commitsSince(mark)).toEqual([]);
    expect(await statusOf(crId)).toBe('open');
  });
});
