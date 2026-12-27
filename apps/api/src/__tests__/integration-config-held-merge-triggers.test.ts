/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): the merge of a held config change asks
 * the merging person the agent checks of the trigger routes, for each
 * trigger the merged config adds or changes (Config Volume Plan P4.4).
 * Pinned sessions: integration-config-held-merge-pinned.test.ts. The config
 * each save attempt checks: integration-config-held-merge-configs.test.ts.
 *
 * - A new trigger, or one whose handler agent (`default` resolved by each
 *   side's own `default_agent`), type, App target or session mode changes:
 *   the person must be able to run its handler agent. A refusal answers 403
 *   `agent_not_accessible` with the trigger routes' action
 *   (`project.trigger.create` or `project.trigger.update`), saves nothing
 *   and leaves the request open. It names the trigger only when the change
 *   writes the file that declares it.
 * - A trigger with an App target asks no agent, as POST /triggers asks none.
 * - A trigger the change does not add or change, one whose prompt alone
 *   changes (no pin), and a removed one, ask nothing.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { heldChangeFixtures, ROSTER } = await import('./helpers/held-change-fixtures');
const { statusOf } = await import('./helpers/held-scope-fixtures');
const { heldMergeTriggerFixtures, expectHeld, cronTrigger } = await import('./helpers/held-merge-trigger-fixtures');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('config-held-merge-triggers');
const fx = heldChangeFixtures(fake, { prefix: 'kortix-cv-heldt-' });
const { triggersPath, mergePath, closeWide, merger, triggerAgentAtHead, holdConfig, ownerSaves, sessionOf } = heldMergeTriggerFixtures(fx);
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only apps/api/src/__tests__/integration-config-held-merge-triggers.test.ts');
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

describe('the merge asks the merging person the agent checks the trigger routes ask, for each trigger the merged config adds or changes', () => {
  test("an agent's held trigger that starts wide: a person who may merge and create triggers but may not run wide gets 403 agent_not_accessible, nothing saved, the request open; the owner, who may run wide, merges it into the new version", async () => {
    const { w, writers } = await fx.served();
    const { bearer } = await fx.agentSession(w, writers.ownerId, ['project.trigger.create', 'project.gitops.read']);
    const cr = expectHeld(await call(bearer, 'POST', triggersPath(w), { name: 'side-wide', type: 'change_request', prompt_template: 'synthetic', agent: 'wide' }));
    await closeWide(w);
    const person = await merger(w);
    const base = fx.headOf(w);
    const mark = fake.writes.length;

    const refused = await call(person.bearer, 'POST', mergePath(w, cr.cr_id), {});
    expect(refused).toMatchObject({ status: 403, body: { code: 'agent_not_accessible', action: 'project.trigger.create' } });
    expect(String(refused.body.message)).toContain('trigger "side-wide"');
    expect(String(refused.body.message)).toContain('wide agent');
    expect(fx.headOf(w)).toBe(base);
    expect(fx.commitsSince(mark)).toEqual([]);
    expect(await statusOf(cr.cr_id)).toBe('open');
    expect((await fx.heldFiles(cr.cr_id)).map((f) => f.path)).toEqual(['kortix.yaml']);

    expect((await call(w, 'POST', mergePath(w, cr.cr_id), {})).status).toBe(200);
    expect(await statusOf(cr.cr_id)).toBe('merged');
    expect(triggerAgentAtHead(w, 'side-wide')).toBe('wide');
  });

  test('a held change that repoints an existing trigger to wide: the person gets 403 agent_not_accessible for project.trigger.update, nothing saved; the owner merges it', async () => {
    const { w, writers } = await fx.served({}, {}, `${ROSTER}triggers:\n${cronTrigger('side-cron', 'agent: worker')}`);
    const { bearer } = await fx.agentSession(w, writers.ownerId, ['project.trigger.update', 'project.gitops.read']);
    const cr = expectHeld(await call(bearer, 'PATCH', triggersPath(w, '/side-cron'), { agent: 'wide' }));
    expect(triggerAgentAtHead(w, 'side-cron')).toBe('worker');
    await closeWide(w);
    const person = await merger(w);
    const base = fx.headOf(w);
    const mark = fake.writes.length;

    const refused = await call(person.bearer, 'POST', mergePath(w, cr.cr_id), {});
    expect(refused).toMatchObject({ status: 403, body: { code: 'agent_not_accessible', action: 'project.trigger.update' } });
    expect(String(refused.body.message)).toContain('trigger "side-cron"');
    expect(fx.headOf(w)).toBe(base);
    expect(fx.commitsSince(mark)).toEqual([]);
    expect(await statusOf(cr.cr_id)).toBe('open');

    expect((await call(w, 'POST', mergePath(w, cr.cr_id), {})).status).toBe(200);
    expect(triggerAgentAtHead(w, 'side-cron')).toBe('wide');
  });

  test('a held change that touches no trigger, and one that removes a trigger, ask no agent check: the person merges both while the config holds triggers that start wide', async () => {
    const { w, writers } = await fx.served({}, {}, `${ROSTER}triggers:\n${cronTrigger('side-wide-cron', 'agent: wide')}${cronTrigger('side-gone', 'agent: wide')}`);
    await closeWide(w);
    const person = await merger(w);
    const untouched = await holdConfig(w, writers.ownerId, { 'prompts/notes.md': 'Synthetic notes.\n' });
    const removed = await holdConfig(w, writers.ownerId, { 'kortix.yaml': `${ROSTER}triggers:\n${cronTrigger('side-wide-cron', 'agent: wide')}` });

    expect((await call(person.bearer, 'POST', mergePath(w, untouched), {})).status).toBe(200);
    expect(fx.fileAtHead(w, 'prompts/notes.md')).toBe('Synthetic notes.\n');
    expect((await call(person.bearer, 'POST', mergePath(w, removed), {})).status).toBe(200);
    expect(triggerAgentAtHead(w, 'side-gone')).toBeNull();
    expect(triggerAgentAtHead(w, 'side-wide-cron')).toBe('wide');
  });

  test('a held trigger with an App target asks no agent check, as POST /triggers asks none for it: a person who may not run its handler agent merges it', async () => {
    const { w, writers } = await fx.served();
    await closeWide(w);
    const person = await merger(w);
    const crId = await holdConfig(w, writers.ownerId, {
      'kortix.yaml': `${ROSTER}triggers:\n${cronTrigger('side-app-call', 'agent: wide', 'target:', '  app: board', '  path: /hook', '  method: POST')}`,
    });

    expect((await call(person.bearer, 'POST', mergePath(w, crId), {})).status).toBe(200);
    expect(await statusOf(crId)).toBe('merged');
    expect(fx.fileAtHead(w, 'kortix.yaml')).toContain('slug: side-app-call');
  });

  test("a held change that only makes wide the default agent changes what a trigger of team.yaml without its own agent starts: 403 agent_not_accessible for project.trigger.update, naming neither the trigger nor the agent (the change does not write team.yaml); the owner merges it", async () => {
    const IMPORTING = `imports: [team.yaml]\n${ROSTER}`;
    const { w, writers } = await fx.served({}, { 'kortix.yaml': IMPORTING, 'team.yaml': `triggers:\n${cronTrigger('side-default-cron')}` });
    await closeWide(w);
    const person = await merger(w);
    const crId = await holdConfig(w, writers.ownerId, { 'kortix.yaml': IMPORTING.replace('default_agent: worker', 'default_agent: wide') });
    const base = fx.headOf(w);
    const mark = fake.writes.length;

    const refused = await call(person.bearer, 'POST', mergePath(w, crId), {});
    expect(refused).toMatchObject({ status: 403, body: { code: 'agent_not_accessible', action: 'project.trigger.update' } });
    expect(String(refused.body.message)).toContain('changes a trigger. It starts an agent you may not run.');
    expect(String(refused.body.message)).not.toContain('side-default-cron');
    expect(fx.headOf(w)).toBe(base);
    expect(fx.commitsSince(mark)).toEqual([]);
    expect(await statusOf(crId)).toBe('open');

    expect((await call(w, 'POST', mergePath(w, crId), {})).status).toBe(200);
    expect(fx.fileAtHead(w, 'kortix.yaml')).toContain('default_agent: wide');
  });

  test('a held change that changes only the type, the session mode, the App target or the pinned session of a trigger asks again (403 for project.trigger.update, nothing saved); one that changes only the prompt of a trigger without a pin asks nothing', async () => {
    const { w, writers } = await fx.served();
    await closeWide(w);
    const person = await merger(w);
    const shared = await sessionOf(w, 'worker', w.owner, 'project');
    const ownersOnly = await sessionOf(w, 'worker', w.owner, 'private');
    const entries = {
      type: cronTrigger('side-type', 'agent: wide'),
      mode: cronTrigger('side-mode', 'agent: wide'),
      target: cronTrigger('side-target', 'agent: wide', 'target:', '  app: board', '  path: /hook', '  method: POST'),
      pin: cronTrigger('side-pin', 'session_mode: pinned', `session_id: ${shared}`),
    };
    const configWith = (e: typeof entries) => `${ROSTER}triggers:\n${Object.values(e).join('')}`;
    // The owner saves the triggers: a person's write saves a version.
    await ownerSaves(w, { 'kortix.yaml': configWith(entries) });
    const base = fx.headOf(w);
    const mark = fake.writes.length;

    const changes: Array<[string, Partial<typeof entries>]> = [
      ['side-type', { type: '  - slug: side-type\n    type: change_request\n    prompt: synthetic\n    agent: wide\n' }],
      ['side-mode', { mode: cronTrigger('side-mode', 'agent: wide', 'session_mode: reuse') }],
      ['side-target', { target: cronTrigger('side-target', 'agent: wide') }],
      ['side-pin', { pin: cronTrigger('side-pin', 'session_mode: pinned', `session_id: ${ownersOnly}`) }],
    ];
    for (const [slug, change] of changes) {
      const crId = await holdConfig(w, writers.ownerId, { 'kortix.yaml': configWith({ ...entries, ...change }) });
      const refused = await call(person.bearer, 'POST', mergePath(w, crId), {});
      expect(refused).toMatchObject({ status: 403, body: { code: 'agent_not_accessible', action: 'project.trigger.update' } });
      expect(String(refused.body.message)).toContain(`changes trigger "${slug}"`);
      expect(await statusOf(crId)).toBe('open');
    }
    expect(fx.headOf(w)).toBe(base);
    expect(fx.commitsSince(mark)).toEqual([]);

    // Only the prompt changes: the trigger starts what it started, and the person merges.
    const reworded = await holdConfig(w, writers.ownerId, { 'kortix.yaml': configWith({ ...entries, mode: entries.mode.replace('prompt: synthetic', 'prompt: synthetic, reworded') }) });
    expect((await call(person.bearer, 'POST', mergePath(w, reworded), {})).status).toBe(200);
    expect(fx.fileAtHead(w, 'kortix.yaml')).toContain('prompt: synthetic, reworded');
  });
});
