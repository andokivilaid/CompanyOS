/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): the configs the merge of a held config
 * change asks the trigger routes' agent checks on (Config Volume Plan P4.4).
 * The checks themselves: integration-config-held-merge-triggers.test.ts and
 * integration-config-held-merge-pinned.test.ts.
 *
 * - The check runs on the config each save attempt makes: a retry after
 *   another write moved the head asks again on the new head.
 * - When no held path moved since its base, the first attempt saves on the
 *   head, so the check reads the head's config, not the base's.
 * - When the config the change saves on does not compile, every trigger of
 *   the config the change makes counts as new.
 *
 * The head the merge saves on, for any held change:
 * - The merge answers `fast_forward` as the merge preview answers
 *   `can_fast_forward`: whether the version was saved on the held change's
 *   base.
 * - The merge compares the held paths with the live head, not with the
 *   database's record of it, which can lag the volume.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { heldChangeFixtures, ROSTER } = await import('./helpers/held-change-fixtures');
const { statusOf } = await import('./helpers/held-scope-fixtures');
const { heldMergeTriggerFixtures, cronTrigger } = await import('./helpers/held-merge-trigger-fixtures');
const { eq } = await import('drizzle-orm');
const { configVolumes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('config-held-merge-configs');
const fx = heldChangeFixtures(fake, { prefix: 'kortix-cv-heldm-' });
const { mergePath, closeWide, merger, triggerAgentAtHead, holdConfig, ownerSaves } = heldMergeTriggerFixtures(fx);
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only apps/api/src/__tests__/integration-config-held-merge-configs.test.ts');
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

/** kortix.yaml that imports team.yaml (which holds the triggers), so a write to kortix.yaml moves no path of a held change to team.yaml. */
const IMPORTING = `imports: [team.yaml]\n${ROSTER}`;

describe('the trigger agent checks of a merge read the config each save attempt saves on and makes', () => {
  test("the head moves during the merge and makes wide the default agent: the save's retry asks again on the new head, so a held trigger that starts the default agent answers 403; the owner's merge lands it", async () => {
    const { w, writers } = await fx.served({}, { 'kortix.yaml': IMPORTING, 'team.yaml': 'triggers: []\n' });
    await closeWide(w);
    const person = await merger(w);
    const crId = await holdConfig(w, writers.ownerId, { 'team.yaml': `triggers:\n${cronTrigger('side-default')}` });
    let other: string | null = null;
    fake.beforeCommit = (volumeId) => {
      if (!other) other = fake.land(volumeId, { 'kortix.yaml': IMPORTING.replace('default_agent: worker', 'default_agent: wide') });
    };
    const mark = fake.writes.length;

    // The first attempt, on the head, passes: the default agent is worker there.
    const refused = await call(person.bearer, 'POST', mergePath(w, crId), {});
    expect(refused).toMatchObject({ status: 403, body: { code: 'agent_not_accessible', action: 'project.trigger.create' } });
    expect(String(refused.body.message)).toContain('trigger "side-default"');
    expect(String(refused.body.message)).toContain('wide agent');
    expect(fx.commitsSince(mark).map((x) => x.outcome)).toEqual(['head_moved']);
    expect(fx.headOf(w)).toBe(other!);
    expect(await statusOf(crId)).toBe('open');

    expect((await call(w, 'POST', mergePath(w, crId), {})).status).toBe(200);
    expect(fx.fileAtHead(w, 'team.yaml')).toContain('slug: side-default');
    expect(fx.fileAtHead(w, 'kortix.yaml')).toContain('default_agent: wide');
  });

  test('another write made worker the default agent after the hold, on a path the held change does not write: the first save attempt runs on the head, so a person who may run worker merges a held trigger that starts the default agent, in one save', async () => {
    const WIDE_DEFAULT = IMPORTING.replace('default_agent: worker', 'default_agent: wide');
    const { w, writers } = await fx.served({}, { 'kortix.yaml': WIDE_DEFAULT, 'team.yaml': 'triggers: []\n' });
    await closeWide(w);
    const person = await merger(w);
    const crId = await holdConfig(w, writers.ownerId, { 'team.yaml': `triggers:\n${cronTrigger('side-default')}` });
    // The held change's base starts wide by default; the head starts worker.
    await ownerSaves(w, { 'kortix.yaml': IMPORTING });
    const mark = fake.writes.length;

    expect((await call(person.bearer, 'POST', mergePath(w, crId), {})).status).toBe(200);
    expect(fx.commitsSince(mark).map((x) => x.outcome)).toEqual(['fast']);
    expect(await statusOf(crId)).toBe('merged');
    expect(fx.fileAtHead(w, 'team.yaml')).toContain('slug: side-default');
    expect(fx.fileAtHead(w, 'kortix.yaml')).toContain('default_agent: worker');
  });

  test('the config the change saves on does not compile (an import names a missing file): every trigger of the config the change makes counts as new, so a trigger that starts wide asks the person again although its entry is as it was; the owner merges it', async () => {
    const kept = cronTrigger('side-kept', 'agent: wide');
    const { w, writers } = await fx.served({}, { 'kortix.yaml': `imports: [missing.yaml]\n${ROSTER}triggers:\n${kept}` });
    await closeWide(w);
    const person = await merger(w);
    // The held change drops the broken import and keeps the trigger as it was.
    const crId = await holdConfig(w, writers.ownerId, { 'kortix.yaml': `${ROSTER}triggers:\n${kept}` });
    const base = fx.headOf(w);
    const mark = fake.writes.length;

    const refused = await call(person.bearer, 'POST', mergePath(w, crId), {});
    expect(refused).toMatchObject({ status: 403, body: { code: 'agent_not_accessible', action: 'project.trigger.create' } });
    expect(String(refused.body.message)).toContain('adds trigger "side-kept"');
    expect(fx.headOf(w)).toBe(base);
    expect(fx.commitsSince(mark)).toEqual([]);
    expect(await statusOf(crId)).toBe('open');

    expect((await call(w, 'POST', mergePath(w, crId), {})).status).toBe(200);
    expect(triggerAgentAtHead(w, 'side-kept')).toBe('wide');
    expect(fx.fileAtHead(w, 'kortix.yaml')).not.toContain('missing.yaml');
  });
});

describe('the head a merge saves on', () => {
  test('the merge answers fast_forward as the merge preview answers can_fast_forward: true for a held change on the head; false for a held change whose base another write moved past, which merges on the head', async () => {
    const { w, writers } = await fx.served();
    const previewPath = (crId: string) => fx.changeRequestsPath(w, `/${crId}/merge-preview`);

    const onHead = await holdConfig(w, writers.ownerId, { 'prompts/notes.md': 'Synthetic notes.\n' });
    const base = fx.headOf(w);
    expect(await call(w, 'GET', previewPath(onHead))).toMatchObject({ status: 200, body: { base_sha: base, merge_base: base, can_fast_forward: true } });
    expect(await call(w, 'POST', mergePath(w, onHead), {})).toMatchObject({ status: 200, body: { merge: { fast_forward: true, base_sha_before: base } } });

    const behind = await holdConfig(w, writers.ownerId, { 'prompts/notes.md': 'Synthetic notes, edited.\n' });
    const heldBase = fx.headOf(w);
    await ownerSaves(w, { 'prompts/other.md': 'Another synthetic note.\n' });
    const head = fx.headOf(w);
    expect(await call(w, 'GET', previewPath(behind))).toMatchObject({ status: 200, body: { base_sha: head, merge_base: heldBase, can_fast_forward: false } });
    expect(await call(w, 'POST', mergePath(w, behind), {})).toMatchObject({ status: 200, body: { merge: { fast_forward: false, base_sha_before: head } } });
    expect(fx.fileAtHead(w, 'prompts/notes.md')).toBe('Synthetic notes, edited.\n');
    expect(fx.fileAtHead(w, 'prompts/other.md')).toBe('Another synthetic note.\n');
  });

  test("the database's record of the head lags the volume and names a version older than the held change's base: the merge compares the held paths with the live head, so the write that made the base is no conflict, and the change saves on the live head in one save", async () => {
    const { w, writers } = await fx.served();
    const older = fx.headOf(w);
    await ownerSaves(w, { 'prompts/notes.md': 'Synthetic notes.\n' });
    const crId = await holdConfig(w, writers.ownerId, { 'prompts/notes.md': 'Synthetic notes, held.\n' });
    const base = fx.headOf(w);
    // The update of the record after the save that made `base` failed: the record still names the version before it.
    await db.update(configVolumes).set({ headVersionId: older }).where(eq(configVolumes.projectId, w.projectId));
    const mark = fake.writes.length;

    expect(await call(w, 'POST', mergePath(w, crId), {})).toMatchObject({ status: 200, body: { merge: { fast_forward: true, base_sha_before: base } } });
    expect(fx.commitsSince(mark).map((x) => x.outcome)).toEqual(['fast']);
    expect(await statusOf(crId)).toBe('merged');
    expect(fx.fileAtHead(w, 'prompts/notes.md')).toBe('Synthetic notes, held.\n');
  });
});
