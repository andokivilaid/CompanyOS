/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): a config save asks its writer the agent
 * checks of the trigger routes, for each trigger the change adds or changes
 * (`projects/lib/config-trigger-check.ts`), as the merge of a held change asks
 * the merging person (integration-config-held-merge-triggers.test.ts).
 *
 * - A person who may not run the trigger's agent: 403 `agent_not_accessible`
 *   with the trigger routes' action, nothing saved.
 * - An agent session whose agent may automerge, launched by such a person:
 *   held for a person (202), the refusal as the hold's reason, nothing saved.
 *   The owner, who may run the agent, merges it.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { heldChangeFixtures, ROSTER } = await import('./helpers/held-change-fixtures');
const { configPath } = await import('./helpers/held-scope-fixtures');
const { heldMergeTriggerFixtures, expectHeld, cronTrigger } = await import('./helpers/held-merge-trigger-fixtures');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('config-save-trigger-check');
const fx = heldChangeFixtures(fake, { prefix: 'kortix-cv-savet-' });
const { mergePath, closeWide, merger, triggerAgentAtHead, sessionOf } = heldMergeTriggerFixtures(fx);
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only apps/api/src/__tests__/integration-config-save-trigger-check.test.ts');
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

type Workspace = Awaited<ReturnType<typeof fx.served>>['w'];
const WIDE_TRIGGER = `${ROSTER}triggers:\n${cronTrigger('side-wide', 'agent: wide')}`;
/** The git blob id of `content`: the `expected_revision` PUT /files/content names the file it replaces by. */
const blobSha = (content: string) => {
  const bytes = Buffer.from(content, 'utf8');
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
};
const addWideTrigger = (w: Workspace, message: string) => ({ files: [{ path: 'kortix.yaml', content: WIDE_TRIGGER }], removes: [], base: fx.headOf(w), message });
/** A change that adds trigger `side-pin`, pinned to session `sessionId`. */
const addPinnedTrigger = (w: Workspace, sessionId: string, message: string) => ({
  files: [{ path: 'kortix.yaml', content: `${ROSTER}triggers:\n${cronTrigger('side-pin', 'session_mode: pinned', `session_id: ${sessionId}`)}` }],
  removes: [],
  base: fx.headOf(w),
  message,
});
const AGENT_GRANTS = ['project.read', 'project.file.read', 'project.file.write', 'project.gitops.read', 'project.trigger.create', 'project.config.automerge'];

describe('a config save asks its writer the agent checks of the triggers it adds or changes', () => {
  test('a person who may not run wide adds a trigger that starts it: 403 agent_not_accessible, nothing saved; the owner, who may run wide, saves it', async () => {
    const { w } = await fx.served();
    await closeWide(w);
    const person = await merger(w);
    const base = fx.headOf(w);

    const refused = await call(person.bearer, 'POST', configPath(w, '/changes'), addWideTrigger(w, 'synthetic: a person adds a trigger'));
    expect(refused).toMatchObject({ status: 403, body: { code: 'agent_not_accessible', action: 'project.trigger.create' } });
    // The config routes answer the refusal itself: its sentence is `error`.
    expect(String(refused.body.error)).toContain('trigger "side-wide"');
    expect(String(refused.body.error)).toContain('wide agent');
    expect(fx.headOf(w)).toBe(base);

    expect((await call(w, 'POST', configPath(w, '/changes'), addWideTrigger(w, 'synthetic: the owner adds it'))).status).toBe(200);
    expect(triggerAgentAtHead(w, 'side-wide')).toBe('wide');
  });

  test('the same person writes kortix.yaml with that trigger through PUT /files/content (an API writer, saveConfigChange): 403 agent_not_accessible, nothing saved', async () => {
    const { w } = await fx.served();
    await closeWide(w);
    const person = await merger(w);
    const was = fx.fileAtHead(w, 'kortix.yaml')!;
    const base = fx.headOf(w);

    const refused = await call(person.bearer, 'PUT', `/v1/projects/${w.projectId}/files/content`, { path: 'kortix.yaml', ref: 'main', content: WIDE_TRIGGER, expected_revision: blobSha(was) });
    expect(refused.status).toBe(403);
    expect(JSON.stringify(refused.body)).toContain('agent_not_accessible');
    expect(fx.headOf(w)).toBe(base);
  });

  test('an agent that may automerge, launched by a person who may not run wide, adds the trigger: held for a person with the refusal as its reason, nothing saved; the owner merges it', async () => {
    const { w } = await fx.served({ automerge: true });
    await closeWide(w);
    const person = await merger(w);
    const { bearer } = await fx.agentSession(w, person.userId, AGENT_GRANTS);
    const base = fx.headOf(w);

    const cr = expectHeld(await call(bearer, 'POST', configPath(w, '/changes'), addWideTrigger(w, 'synthetic: an agent adds a trigger')));
    expect(fx.headOf(w)).toBe(base);
    const read = await call(w, 'GET', fx.changeRequestsPath(w, `/${cr.cr_id}`));
    const record = (read.body.change_request as { metadata: { held_change: { reason: string; detail: string | null } } }).metadata.held_change;
    expect(record.reason).toBe('agent_not_accessible');
    expect(String(record.detail)).toContain('wide agent');

    expect((await call(w, 'POST', mergePath(w, cr.cr_id), {})).status).toBe(200);
    expect(triggerAgentAtHead(w, 'side-wide')).toBe('wide');
  });

  test("an agent that may automerge pins a trigger to a session its person may open but its own session's token may not (a sibling backend session): held for a person, nothing saved; the person saves it", async () => {
    const { w } = await fx.served({ automerge: true });
    const person = await merger(w);
    // `project.session.read`: the session read route answers for this token, so its 404 below is the visibility rule.
    const { bearer } = await fx.agentSession(w, person.userId, [...AGENT_GRANTS, 'project.session.read']);
    // The person's own session of the agent's agent, started through the API for one end user: the
    // session read refuses it to every other session's token, as the trigger routes read a pinned session.
    const sibling = await sessionOf(w, 'worker', person.userId, 'project', false, 'backend');
    expect((await call(person.bearer, 'GET', `/v1/projects/${w.projectId}/sessions/${sibling}`)).status).toBe(200);
    expect((await call(bearer, 'GET', `/v1/projects/${w.projectId}/sessions/${sibling}`)).status).toBe(404);
    const base = fx.headOf(w);

    const cr = expectHeld(await call(bearer, 'POST', configPath(w, '/changes'), addPinnedTrigger(w, sibling, 'synthetic: an agent pins a trigger')));
    expect(fx.headOf(w)).toBe(base);
    const read = await call(w, 'GET', fx.changeRequestsPath(w, `/${cr.cr_id}`));
    const record = (read.body.change_request as { metadata: { held_change: { reason: string; detail: string | null } } }).metadata.held_change;
    expect(record.reason).toBe('agent_not_accessible');
    expect(String(record.detail)).toContain('pinned to a session you may not open');

    // The person reads the session and runs its agent: the same change saves.
    expect((await call(person.bearer, 'POST', configPath(w, '/changes'), addPinnedTrigger(w, sibling, 'synthetic: the person pins it'))).status).toBe(200);
  });
});
