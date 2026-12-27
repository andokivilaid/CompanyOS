/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): in view mode a sentence names only
 * what its reader may read (Drive-style Access Plan A4.7, owner decision M1).
 *
 * The sentences of a config write:
 * - The hold sentence of a level refusal (config-source/apply-change.ts
 *   `levelRefusal`): a prompt file two agents share names the other agent
 *   only to a writer that reads that agent's file; else "another agent".
 * - A save's trigger refusal (lib/config-trigger-check.ts): it names the
 *   trigger and its agent from the root manifest only to a writer that reads
 *   the root manifest at its level; else "a trigger" and "an agent".
 * - A held change's merge (held-changes.ts `triggerAgentCheck`): the same,
 *   for the merging person.
 *
 * The refusals of a git change request in view mode, for a merger without
 * `project.file.read` (change-request-merge.ts `ChangeCheckInput.hideAt`):
 * the secret check names only the findings in files the merger reads (the
 * total stays), a manifest refusal counts its issues and names none, and a
 * revert's conflicts name only files the merger reads and count the rest.
 * The owner, and every caller with the flag off, get the answers of today.
 *
 * Every id, name, file and key is synthetic.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call, git } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { heldChangeFixtures, FAKE_TOKEN, ROSTER } = await import('./helpers/held-change-fixtures');
const { allowConfigGrants, storeGrant } = await import('./helpers/path-access-fixtures');
const { viewModeFixtures, agentFile, CONFIG, LIST, VIEW_SESSION } = await import('./helpers/view-mode-fixtures');
const { eq, sql } = await import('drizzle-orm');
const { changeRequests, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { upsertResourceGrant } = await import('../iam');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');

const fake = fakePlatinum();
const fx = heldChangeFixtures(fake, { prefix: 'kortix-view-names-' });
const { workspace, push, get } = viewModeFixtures(fake, fx);
const saved = { localDev: process.env.KORTIX_LOCAL_DEV, configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
const work = mkdtempSync(join(tmpdir(), 'kortix-view-names-'));
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through KORTIX_DB_SUITE_WORKERS=1 bun tests/bin/db-suites.ts integration-view-refusal-names-http');
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  setNoticeBatchHoldForTests(60_000);
  await allowConfigGrants();
});
afterAll(() => {
  if (saved.localDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = saved.localDev;
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  sleep.mockRestore();
  fake.uninstall();
  fx.remove();
  rmSync(work, { recursive: true, force: true });
});

/** A held write's answer: 202, and its reason's code and sentence. */
function heldReason(r: { status: number; body: Record<string, unknown> }) {
  expect([r.status, r.body.status]).toEqual([202, 'held']);
  const reason = r.body.reason as { code: string; text: string };
  return { code: reason.code, text: reason.text, crId: (r.body.change_request as { cr_id: string }).cr_id };
}

/** Close agent `name` to everyone but the owner: an explicit grant to the owner alone. */
async function closeAgent(w: Workspace, name: string) {
  await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: name, principalType: 'member', principalId: w.owner, grantedBy: w.owner });
  clearAuthorizeCaches();
}

describe('view mode: the hold sentence of a shared prompt file names the other agent only to a writer that reads it (A4.7)', () => {
  /** Agent `b`'s prompt is `agents/b.md`; agent `secret`, which holds more than `worker`, names the same prompt file. */
  const files = {
    ...CONFIG,
    'agents/b.yaml': agentFile('b', 'prompt_file: agents/b.md'),
    'agents/secret.yaml': agentFile('secret', 'prompt_file: agents/b.md').replace('kortix_permissions: []', 'kortix_permissions: [project.skill.write]'),
    'agents/b.md': 'You are b. A synthetic prompt.\n',
  };

  test.each([
    [[], false, false],
    [['/Config/agents'], false, true],
    [['/Config/agents'], true, true],
  ] as const)('worker (read grants %p; IAM closes agent secret to people: %p) writes the shared prompt: held; the sentence names agent "secret" exactly when the session reads its file: %p', async (reads, closed, named) => {
    const w = await workspace(true, { files, reads: [...reads] });
    // An agent's reads are its levels: IAM's agent grants close an agent to people, never to an agent principal.
    if (closed) await closeAgent(w, 'secret');
    const launcher = (await fx.personWithout(w, [])).userId;
    const s = await fx.agentSession(w, launcher, LIST, 'worker', VIEW_SESSION);
    expect((await get(w, s.bearer.token, 'files/content?path=agents/secret.yaml')).status).toBe(named ? 200 : 404);
    const held = heldReason(await push(w, s.bearer.token, 'agents/b.md', 'You are b. An edited synthetic prompt.\n'));
    expect(held.code).toBe('config_level_insufficient');
    expect(held.text).toContain('Agent "worker" does not hold every grant of');
    expect([held.text.includes('secret'), held.text.includes('another agent')]).toEqual([named, !named]);
    // The owner reads the stored sentence as the session got it.
    const read = await call(w, 'GET', fx.changeRequestsPath(w, `/${held.crId}`));
    const detail = (read.body.change_request as { metadata: { held_change: { detail: string | null } } }).metadata.held_change.detail;
    expect(String(detail).includes('secret')).toBe(named);
  });
});

describe('view mode: a trigger refusal names the trigger only to a reader of the root manifest (A4.7)', () => {
  /**
   * The root declares trigger `nightly`: it starts `b` and has no prompt, so it parses only when `b` runs a program.
   * At the base `b` is a model agent: the trigger is in error and no trigger exists. A change of `agents/b.yaml` that
   * makes `b` a program agent ({@link FIX}) adds trigger `nightly`, declared in a file it does not write.
   */
  const files = {
    ...CONFIG,
    'kortix.yaml': `${CONFIG['kortix.yaml']}triggers:\n  - slug: nightly\n    type: cron\n    cron: "0 9 * * *"\n    agent: b\n`,
  };
  const FIX = agentFile('b', 'run: ./synthetic.sh');

  /**
   * A view-mode workspace with {@link files} (`worker` reads `workerReads` by grants and manages `/Config/agents`), and a
   * person who may not run `b`: no `project.file.read`, manage on `/Config/agents` by a config grant, and with
   * `personReadsConfig` read on `/Config` (the root manifest) too.
   */
  async function world(personReadsConfig: boolean, workerReads: string[] = []) {
    const w = await workspace(true, { files, reads: workerReads });
    await closeAgent(w, 'b');
    const worker = { type: 'service_account' as const, id: await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' }) };
    await storeGrant(w, 'config', '/Config/agents', worker, 'manage');
    const person = await fx.personWithout(w, ['project.file.read']);
    await storeGrant(w, 'config', '/Config/agents', { type: 'user', id: person.userId }, 'manage');
    if (personReadsConfig) await storeGrant(w, 'config', '/Config', { type: 'user', id: person.userId }, 'read');
    return { w, person };
  }

  /** The sentence names the trigger and its agent: both, or neither. */
  const names = (text: string) => [text.includes('"nightly"'), text.includes('b agent')];

  test.each([
    [false, false],
    [true, true],
  ] as const)('the person saves the change (a /Config read grant: %p): 403 agent_not_accessible, nothing saved; the sentence names the trigger and its agent: %p', async (readsConfig, named) => {
    const { w, person } = await world(readsConfig);
    const head = fx.headOf(w);
    const r = await push(w, person.bearer.token, 'agents/b.yaml', FIX);
    expect([r.status, r.body.code, r.body.action]).toEqual([403, 'agent_not_accessible', 'project.trigger.create']);
    expect(names(String(r.body.error))).toEqual([named, named]);
    expect(String(r.body.error)).toContain(named ? 'adds trigger "nightly", which starts the b agent' : 'adds a trigger, which starts an agent you may not run');
    expect(fx.headOf(w)).toBe(head);
  });

  test.each([
    [[], false],
    [['/Config'], true],
  ] as const)('a session of worker (read grants %p) makes the change: held, agent_not_accessible; the sentence names the trigger and its agent: %p', async (reads, named) => {
    const { w, person } = await world(false, [...reads]);
    const s = await fx.agentSession(w, person.userId, LIST, 'worker', VIEW_SESSION);
    const held = heldReason(await push(w, s.bearer.token, 'agents/b.yaml', FIX));
    expect(held.code).toBe('agent_not_accessible');
    expect(names(held.text)).toEqual([named, named]);
  });

  test.each([
    [false, false],
    [true, true],
  ] as const)('the person merges the session\'s held change (a /Config read grant: %p): 403 agent_not_accessible, naming the trigger: %p; the owner merges it', async (readsConfig, named) => {
    const { w, person } = await world(readsConfig);
    const s = await fx.agentSession(w, person.userId, LIST, 'worker', VIEW_SESSION);
    const held = heldReason(await push(w, s.bearer.token, 'agents/b.yaml', FIX));
    const read = await call(w, 'GET', fx.changeRequestsPath(w, `/${held.crId}`));
    const revision = (read.body.change_request as { metadata: { held_change: { revision: number } } }).metadata.held_change.revision;
    const merge = await call(person.bearer, 'POST', fx.changeRequestsPath(w, `/${held.crId}/merge`), { expected_revision: revision });
    expect([merge.status, merge.body.code, merge.body.action]).toEqual([403, 'agent_not_accessible', 'project.trigger.create']);
    expect(names(String(merge.body.message))).toEqual([named, named]);
    expect((await call(w, 'POST', fx.changeRequestsPath(w, `/${held.crId}/merge`), { expected_revision: revision })).status).toBe(200);
  });
});

// ─── git change requests in view mode ─────────────────────────────────────────

/** An agent file of the git branches (not imported by the root: a file the scope names by its path). */
const gitAgent = (name: string, v: string) => agentFile(name).replace('description: Synthetic.', `description: Synthetic ${name} ${v}.`);
const SEED = { path_access_seed: { version: `vc_${'1'.padStart(26, '0')}`, at: '2026-12-11T00:00:00.000Z' } };
const VIEW = { experimental: { config_volume: true, path_access: true }, ...SEED };
const OFF = { experimental: { config_volume: true } };
/** The three files each git change of this suite changes: agent b (the merger reads it), agent c (IAM closes it), and `/Config`. */
const THREE = ['agents/b.yaml', 'agents/c.yaml', 'docs/open.md'];
const MAIN = { 'kortix.yaml': ROSTER, 'agents/b.yaml': gitAgent('b', 'v0'), 'agents/c.yaml': gitAgent('c', 'v0'), 'docs/open.md': 'open v0\n' };

let g: Workspace;
let merger: { userId: string; bearer: Workspace };

const setMetadata = async (metadata: Record<string, unknown>) => {
  await db.update(projects).set({ metadata }).where(eq(projects.projectId, g.projectId));
  clearAuthorizeCaches();
};

/** A git change request of `headRef` into `baseRef` that the merger opened. Its id. */
async function gitRequest(baseRef: string, headRef: string): Promise<string> {
  const [{ next }] = (await db.execute(sql`select coalesce(max(number), 0) + 1 as next from kortix.change_requests where project_id = ${g.projectId}`)) as unknown as Array<{ next: number }>;
  const [cr] = await db
    .insert(changeRequests)
    .values({ accountId: g.accountId, projectId: g.projectId, number: Number(next), title: `Synthetic ${headRef}`, baseRef, headRef, createdBy: merger.userId })
    .returning({ crId: changeRequests.crId });
  return cr!.crId;
}

/** POST `/change-requests/:crId/<action>` as `bearer`: status, code, and the body. */
async function act(bearer: Workspace, crId: string, action: 'merge' | 'revert') {
  const res = await call(bearer, 'POST', fx.changeRequestsPath(g, `/${crId}/${action}`), {});
  return { status: res.status, code: res.body.code, body: res.body, text: JSON.stringify(res.body) };
}

describe('view mode: a git change request\'s refusal names only what its merger reads (A4.7)', () => {
  beforeAll(async () => {
    g = await fx.workspace('on', {
      main: MAIN,
      volume: MAIN,
      branches: {
        side: { 'docs/side.md': 'side\n' },
        keys: { 'agents/b.yaml': gitAgent('b', `key ${FAKE_TOKEN}`), 'agents/c.yaml': gitAgent('c', `key ${FAKE_TOKEN}`), 'docs/open.md': `open ${FAKE_TOKEN}\n` },
        badManifest: { 'kortix.yaml': ROSTER.replace('  worker:\n    tools: "*"\n', '  worker:\n    tools: "*"\n    model: 42\n') },
        adds: { 'agents/b.yaml': gitAgent('b', 'v1'), 'agents/c.yaml': gitAgent('c', 'v1'), 'docs/open.md': 'open v1\n' },
        revertBase: { 'docs/revert.md': 'revert base\n' },
      },
    });
    // A person who merges change requests (`project.gitops.merge`) and reads no file, with a grant of agent b alone.
    const person = await fx.personWithout(g, ['project.file.read']);
    merger = { userId: person.userId, bearer: person.bearer };
    await upsertResourceGrant({ accountId: g.accountId, projectId: g.projectId, resourceType: 'agent', resourceId: 'b', principalType: 'member', principalId: person.userId, grantedBy: g.owner });
    clearAuthorizeCaches();
  });

  test('the secret check: the merger sees the finding in agents/b.yaml alone and the total of 3; the owner and the flag off see all three', async () => {
    const crId = await gitRequest('side', 'keys');
    /** The refusal's status, code, the files its findings name (sorted) and the total. */
    const findings = async (bearer: Workspace) => {
      const r = await act(bearer, crId, 'merge');
      expect(r.text.includes(FAKE_TOKEN)).toBe(false);
      return [r.status, r.code, [...new Set(((r.body.findings ?? []) as Array<{ file: string }>).map((f) => f.file))].sort(), r.body.findings_total, r.text.includes('agents/c.yaml') || r.text.includes('docs/open.md')];
    };
    await setMetadata(VIEW);
    expect(await findings(merger.bearer)).toEqual([409, 'CR_SECRET_DETECTED', ['agents/b.yaml'], 3, false]);
    expect(await findings(g)).toEqual([409, 'CR_SECRET_DETECTED', THREE, 3, true]);
    await setMetadata(OFF);
    expect(await findings(merger.bearer)).toEqual([409, 'CR_SECRET_DETECTED', THREE, 3, true]);
  });

  test('an invalid kortix.yaml: the merger gets the count of its issues and no issue; the owner and the flag off get the issue by path', async () => {
    const crId = await gitRequest('side', 'badManifest');
    const issues = async (bearer: Workspace) => {
      const r = await act(bearer, crId, 'merge');
      return [r.status, r.code, ((r.body.issues ?? []) as Array<{ path: string }>).map((i) => i.path), r.body.issue_count ?? null, r.text.includes('model')];
    };
    await setMetadata(VIEW);
    expect(await issues(merger.bearer)).toEqual([422, 'MANIFEST_INVALID', [], 1, false]);
    const owner = await issues(g);
    expect([owner[0], owner[1], owner[2], owner[4]]).toEqual([422, 'MANIFEST_INVALID', ['agents.worker.model'], true]);
    await setMetadata(OFF);
    expect((await issues(merger.bearer)).slice(0, 3)).toEqual([422, 'MANIFEST_INVALID', ['agents.worker.model']]);
  });

  test('a revert that conflicts: the merger sees agents/b.yaml and a count of 2; the owner and the flag off see all three', async () => {
    const crId = await gitRequest('revertBase', 'adds');
    await setMetadata(VIEW);
    expect((await act(g, crId, 'merge')).status).toBe(200);
    // Another push changes the three files again on the base: taking the merge back conflicts on each.
    const clone = join(work, 'revert');
    git(work, 'clone', '-q', '--branch', 'revertBase', g.bare, clone);
    writeFileSync(join(clone, 'agents/b.yaml'), gitAgent('b', 'v2'));
    writeFileSync(join(clone, 'agents/c.yaml'), gitAgent('c', 'v2'));
    writeFileSync(join(clone, 'docs/open.md'), 'open v2\n');
    git(clone, 'commit', '-q', '-am', 'synthetic: change the three files again');
    git(clone, 'push', '-q', 'origin', 'revertBase');
    const conflicts = async (bearer: Workspace) => {
      const r = await act(bearer, crId, 'revert');
      return [r.status, r.code, [...((r.body.conflicts ?? []) as string[])].sort(), r.body.hidden_count ?? null, r.text.includes('agents/c.yaml') || r.text.includes('docs/open.md')];
    };
    expect(await conflicts(merger.bearer)).toEqual([409, 'CR_REVERT_CONFLICT', ['agents/b.yaml'], 2, false]);
    expect(await conflicts(g)).toEqual([409, 'CR_REVERT_CONFLICT', THREE, null, true]);
    await setMetadata(OFF);
    expect(await conflicts(merger.bearer)).toEqual([409, 'CR_REVERT_CONFLICT', THREE, null, true]);
  });
});
