/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): the held config change store and the
 * change request routes that serve it, after the review of Config Volume Plan
 * P4.4.
 *
 * - One held change carries every write of its session: a manifest writer
 *   reads kortix.yaml from the held copy, so a later write keeps the earlier
 *   one; a write of a held path that was not built on the held copy answers
 *   409 `held_change_overlap`; a write built on a held copy that changed
 *   since reads again (409, the revision conflict); an agent that may
 *   automerge joins its held change instead of saving past it.
 * - Each held path keeps the base of the write that set it: a person's edit
 *   of another path is no conflict at the merge, an edit of a held path is.
 * - A close and the 7-day expiry respect a live merge claim.
 * - The merge runs every check as the merging person: their rights, and the
 *   secret check with their `allow_secrets`.
 * - A held write that changes nothing opens no change request.
 * - A hold commits only when the request may still answer it.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { parse as parseYaml } from 'yaml';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { heldChangeFixtures, ROSTER, DAY, FAKE_TOKEN } = await import('./helpers/held-change-fixtures');
const { eq, sql } = await import('drizzle-orm');
const { changeRequests } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { saveConfigChange } = await import('../projects/lib/config-save');
const { loadProjectRow } = await import('../projects/lib/project-access');
const { loadManifestForEdit } = await import('../projects/lib/trigger-manifest');
const { openChangeRequestsWithOutdatedRisk } = await import('../projects/change-request-risk-compute');
const { runChangeRequestExpiryTick } = await import('../projects/change-request-expiry');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');
const requestDeadline = await import('../middleware/request-deadline');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('config-held-review');
const fx = heldChangeFixtures(fake, { prefix: 'kortix-cv-heldr-' });
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only apps/api/src/__tests__/integration-config-held-review.test.ts');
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

/** What an agent session needs to reach the config version routes and write a file. */
const ROUTE_GRANT = ['project.read', 'project.file.read', 'project.file.write', 'project.gitops.read'];
const configPath = (w: Workspace, rest: string) => `/v1/workspaces/${w.projectId}/config${rest}`;

type Manifest = { default_agent?: string; agents: Record<string, { kortix_permissions?: string[]; environment?: string }>; triggers?: Array<{ slug: string }> };
const yamlOf = (text: string | null | undefined) => parseYaml(text ?? '') as Manifest;

/** The held kortix.yaml of request `crId`. */
async function heldManifest(crId: string): Promise<Manifest> {
  return yamlOf((await fx.heldFiles(crId)).find((f) => f.path === 'kortix.yaml')?.content);
}

/** The status of request `crId`. */
async function statusOf(crId: string): Promise<string> {
  return (await db.select({ status: changeRequests.status }).from(changeRequests).where(eq(changeRequests.crId, crId)))[0]!.status;
}

/** A merge claim on `crId` that expires at `expiresAt` (epoch ms), as `claimHeldMerge` writes it. */
async function claim(crId: string, expiresAt: number) {
  await db
    .update(changeRequests)
    .set({ metadata: sql`${changeRequests.metadata} || ${JSON.stringify({ held_merge: { token: 'synthetic', expires_at: new Date(expiresAt).toISOString() } })}::jsonb` })
    .where(eq(changeRequests.crId, crId));
}

describe('one held change carries every write of its session', () => {
  test('an agent config change, then a trigger: one change request whose kortix.yaml holds both; the merge lands both', async () => {
    const { w, writers } = await fx.served();
    const { bearer } = await fx.agentSession(w, writers.ownerId, ['project.agent.write', 'project.trigger.create', 'project.gitops.read']);
    const base = fx.headOf(w);
    const read = await call(w, 'GET', `/v1/projects/${w.projectId}/agents/worker/config`);
    expect(read.status).toBe(200);
    const one = await call(bearer, 'PUT', `/v1/projects/${w.projectId}/agents/worker/config`, { ...(read.body.block as object), kortix_permissions: ['project.agent.write'] });
    expect(one).toMatchObject({ status: 202, body: { held: true } });
    const { cr_id: crId, number } = one.body.change_request as { cr_id: string; number: number };

    const two = await call(bearer, 'POST', `/v1/projects/${w.projectId}/triggers`, { name: 'side-merged', type: 'change_request', prompt_template: 'synthetic merged' });
    expect(two).toMatchObject({ status: 202, body: { held: true, change_request: { cr_id: crId, number } } });
    expect(fx.headOf(w)).toBe(base);
    const held = await heldManifest(crId);
    expect(held.agents.worker!.kortix_permissions).toEqual(['project.agent.write']);
    expect((held.triggers ?? []).map((t) => t.slug)).toContain('side-merged');

    expect((await call(w, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {})).status).toBe(200);
    const head = yamlOf(fx.fileAtHead(w, 'kortix.yaml'));
    expect(head.agents.worker!.kortix_permissions).toEqual(['project.agent.write']);
    expect((head.triggers ?? []).map((t) => t.slug)).toContain('side-merged');
  });

  test('a write of a held path that was not built on the held copy (the whole file from the head): 409 held_change_overlap naming the request and the path; the held change keeps its bytes', async () => {
    const { w, writers } = await fx.served();
    const { bearer } = await fx.agentSession(w, writers.ownerId, [...ROUTE_GRANT, 'project.agent.write']);
    const one = await call(bearer, 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'narrow' });
    expect(one.status).toBe(202);
    const { cr_id: crId, number } = one.body.change_request as { cr_id: string; number: number };
    const base = fx.headOf(w);

    // A byte writer sends the whole file, read from the head: it would drop default_agent: narrow.
    const r = await call(bearer, 'POST', configPath(w, '/changes'), {
      files: [{ path: 'kortix.yaml', content: ROSTER.replace('default_agent: worker', 'default_agent: wide') }],
      removes: [],
      base,
      message: 'synthetic: from the head',
    });
    expect(r).toMatchObject({ status: 409, body: { code: 'held_change_overlap', change_request: { cr_id: crId, number }, paths: ['kortix.yaml'] } });
    expect(String(r.body.error)).toContain(`#${number}`);
    expect((await heldManifest(crId)).default_agent).toBe('narrow');
    expect(fx.headOf(w)).toBe(base);
    expect(await fx.requestsOf(w)).toHaveLength(1);
  });

  test('an agent that may automerge: its write of a path its held change holds joins it (held), never saved past it; a write of another path saves', async () => {
    const { w, writers } = await fx.served({ automerge: true }, { 'docs/a.md': 'A1\n' });
    const { bearer } = await fx.agentSession(w, writers.ownerId, [...ROUTE_GRANT, 'project.agent.write', 'project.config.automerge', 'project.trigger.create']);
    const base = fx.headOf(w);
    // An escalation (check 4: `wide` holds project.skill.write) is held for a person.
    const one = await call(bearer, 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'wide' });
    expect(one).toMatchObject({ status: 202, body: { held: true } });
    const crId = (one.body.change_request as { cr_id: string }).cr_id;

    // A trigger alone needs no person, but it writes kortix.yaml, which the held change holds: it joins.
    const two = await call(bearer, 'POST', `/v1/projects/${w.projectId}/triggers`, { name: 'side-merged', type: 'change_request', prompt_template: 'synthetic merged' });
    expect(two).toMatchObject({ status: 202, body: { held: true, change_request: { cr_id: crId } } });
    expect(fx.headOf(w)).toBe(base);
    const held = await heldManifest(crId);
    expect(held.default_agent).toBe('wide');
    expect((held.triggers ?? []).map((t) => t.slug)).toContain('side-merged');

    // A path the held change does not hold: saved by the agent, as before.
    const saved = await call(bearer, 'POST', configPath(w, '/changes'), { files: [{ path: 'docs/a.md', content: 'A2\n' }], removes: [], base, message: 'synthetic: agent edit' });
    expect(saved).toMatchObject({ status: 200, body: { status: 'applied', noop: false } });
    expect(fx.fileAtHead(w, 'docs/a.md')).toBe('A2\n');
    expect(await fx.requestsOf(w)).toHaveLength(1);
  });

  test('a write built on a held copy that changed since (another write of the session) answers the revision conflict (409), so a manifest writer reads again; the held change keeps the newer write', async () => {
    const { w, writers } = await fx.served();
    const session = await fx.agentSession(w, writers.ownerId, ['project.agent.write']);
    const project = (await loadProjectRow(w.projectId))!;
    const one = await call(session.bearer, 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'narrow' });
    expect(one.status).toBe(202);
    const crId = (one.body.change_request as { cr_id: string }).cr_id;
    // A manifest writer of the session reads kortix.yaml through its held change...
    const read = await loadManifestForEdit(project, undefined, { heldFor: session.writer });
    expect(read.held?.crId).toBe(crId);
    // ...another write of the session changes the held copy...
    const two = await call(session.bearer, 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'wide' });
    expect(two).toMatchObject({ status: 202, body: { change_request: { cr_id: crId } } });
    // ...so the first writer's save, built on the older held copy, reads again.
    const edited = ROSTER.replace('default_agent: worker', 'default_agent: narrow').replace('    kortix_permissions: [project.agent.write]\n', '    kortix_permissions: [project.agent.write, project.file.write]\n');
    const stale = await saveConfigChange(session.writer, project, { files: [{ path: 'kortix.yaml', content: edited }], removes: [], base: fx.headOf(w), message: 'synthetic: stale', heldRead: read.held ?? null }, 'kortix.yaml');
    expect(stale).toMatchObject({ ok: false, status: 409, conflict: true });
    const held = await heldManifest(crId);
    expect(held.default_agent).toBe('wide');
    expect(held.agents.narrow!.kortix_permissions).toEqual(['project.agent.write']);
  });
});

describe('a conflict is resolved by its own session', () => {
  test('two sessions edit one file: the second merge answers MERGE_CONFLICT and overwrites nothing; its session closes the request and pushes the change on the current file; the replacement merges with both edits', async () => {
    const { w, writers } = await fx.served({}, { 'skills/notes/SKILL.md': 'Intro\n' });
    const first = await fx.agentSession(w, writers.ownerId, [...ROUTE_GRANT, 'project.gitops.push']);
    const second = await fx.agentSession(w, writers.ownerId, [...ROUTE_GRANT, 'project.gitops.push']);
    const base = fx.headOf(w);
    const push = (bearer: Workspace, content: string, on: string, message: string) =>
      call(bearer, 'POST', configPath(w, '/changes'), { files: [{ path: 'skills/notes/SKILL.md', content }], removes: [], base: on, message });
    const held = async (r: Promise<{ status: number; body: Record<string, unknown> }>) => {
      const answer = await r;
      expect(answer.status).toBe(202);
      return answer.body.change_request as { cr_id: string; number: number };
    };
    const a = await held(push(first.bearer, 'Intro\nFirst\n', base, 'synthetic: first'));
    const b = await held(push(second.bearer, 'Intro\nSecond\n', base, 'synthetic: second'));
    expect((await call(w, 'POST', fx.changeRequestsPath(w, `/${a.cr_id}/merge`), {})).status).toBe(200);

    // The conflict is real: Review shows it, the merge refuses it, and neither edit is lost.
    expect((await call(w, 'GET', fx.changeRequestsPath(w, `/${b.cr_id}/merge-preview`))).body).toMatchObject({ can_merge: false, conflicts: ['skills/notes/SKILL.md'] });
    expect(await call(w, 'POST', fx.changeRequestsPath(w, `/${b.cr_id}/merge`), {})).toMatchObject({ status: 409, body: { code: 'MERGE_CONFLICT', conflicts: ['skills/notes/SKILL.md'] } });
    expect(fx.fileAtHead(w, 'skills/notes/SKILL.md')).toBe('Intro\nFirst\n');
    expect((await fx.heldFiles(b.cr_id)).map((f) => f.content)).toEqual(['Intro\nSecond\n']);

    // The steps of the recovery prompt (`heldRecoveryPrompt`, packages/sdk): the open request holds the path, so the close comes first.
    const resolved = 'Intro\nFirst\nSecond\n';
    expect((await push(second.bearer, resolved, fx.headOf(w), 'synthetic: second')).body.code).toBe('held_change_overlap');
    expect((await call(second.bearer, 'POST', fx.changeRequestsPath(w, `/${b.cr_id}/close`), {})).status).toBe(200);
    const again = await held(push(second.bearer, resolved, fx.headOf(w), 'synthetic: second'));
    expect(again.cr_id).not.toBe(b.cr_id);

    // The old request names its replacement; the replacement has no conflict left and lands both edits.
    expect((await call(w, 'GET', fx.changeRequestsPath(w, `/${b.cr_id}`))).body.change_request).toMatchObject({ status: 'closed', superseded_by: { cr_id: again.cr_id, number: again.number } });
    expect((await call(w, 'GET', fx.changeRequestsPath(w, `/${again.cr_id}/merge-preview`))).body).toMatchObject({ can_merge: true, conflicts: [] });
    expect((await call(w, 'POST', fx.changeRequestsPath(w, `/${again.cr_id}/merge`), {})).status).toBe(200);
    expect(fx.fileAtHead(w, 'skills/notes/SKILL.md')).toBe(resolved);
  });

  test('an open held change is never listed for a risk rating: it has no branch to rate', async () => {
    const { w, writers } = await fx.served();
    const { bearer } = await fx.agentSession(w, writers.ownerId, ROUTE_GRANT);
    const r = await call(bearer, 'POST', configPath(w, '/changes'), { files: [{ path: 'skills/notes/SKILL.md', content: 'Intro\n' }], removes: [], base: fx.headOf(w), message: 'synthetic' });
    expect(r.status).toBe(202);
    expect(await openChangeRequestsWithOutdatedRisk(w.projectId)).toEqual([]);
  });
});

describe('each held path keeps the base of the write that set it', () => {
  test("a person edits a file after the hold, the session then edits that file on the new head: the merge lands both, no false conflict", async () => {
    const { w, writers } = await fx.served({}, { 'docs/x.md': 'X1\n' });
    const { bearer } = await fx.agentSession(w, writers.ownerId, [...ROUTE_GRANT, 'project.agent.write']);
    const one = await call(bearer, 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'narrow' });
    expect(one.status).toBe(202);
    const crId = (one.body.change_request as { cr_id: string }).cr_id;
    // A person edits docs/x.md: the head moves.
    expect((await call(w, 'POST', configPath(w, '/changes'), { files: [{ path: 'docs/x.md', content: 'X2\n' }], removes: [], base: fx.headOf(w), message: 'synthetic: person edit' })).status).toBe(200);
    const moved = fx.headOf(w);
    // The session read X2 and edits it. Its write also names kortix.yaml with the held bytes, so it joins the held change
    // with a held path beside the new one: docs/x.md takes this write's base, kortix.yaml keeps its own.
    const heldYaml = (await fx.heldFiles(crId)).find((f) => f.path === 'kortix.yaml')!.content!;
    const two = await call(bearer, 'POST', configPath(w, '/changes'), {
      files: [{ path: 'kortix.yaml', content: heldYaml }, { path: 'docs/x.md', content: 'X2\nX3\n' }],
      removes: [],
      base: moved,
      message: 'synthetic: agent edit',
    });
    expect(two).toMatchObject({ status: 202, body: { status: 'held', change_request: { cr_id: crId } } });

    const merged = await call(w, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {});
    expect(merged.status).toBe(200);
    expect(fx.fileAtHead(w, 'docs/x.md')).toBe('X2\nX3\n');
    expect(fx.fileAtHead(w, 'kortix.yaml')).toContain('default_agent: narrow');
  });

  test('a person edits a held path after the hold, the session then writes another path: the merge answers 409 MERGE_CONFLICT naming the held path, nothing saved', async () => {
    const { w, writers } = await fx.served({}, { 'docs/y.md': 'Y1\n' });
    const { bearer } = await fx.agentSession(w, writers.ownerId, [...ROUTE_GRANT, 'project.agent.write']);
    const one = await call(bearer, 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'narrow' });
    const crId = (one.body.change_request as { cr_id: string }).cr_id;
    // A person sets another default agent: kortix.yaml moves after the session held it.
    expect((await call(w, 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'wide' })).status).toBe(200);
    const two = await call(bearer, 'POST', configPath(w, '/changes'), { files: [{ path: 'docs/y.md', content: 'Y2\n' }], removes: [], base: fx.headOf(w), message: 'synthetic: agent edit' });
    expect(two).toMatchObject({ status: 202, body: { change_request: { cr_id: crId } } });
    const head = fx.headOf(w);
    const mark = fake.writes.length;

    const r = await call(w, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {});
    expect(r).toMatchObject({ status: 409, body: { code: 'MERGE_CONFLICT', conflicts: ['kortix.yaml'] } });
    expect(fx.headOf(w)).toBe(head);
    expect(fx.commitsSince(mark)).toEqual([]);
    expect(await statusOf(crId)).toBe('open');
    expect(await fx.heldFiles(crId)).toHaveLength(2);
  });
});

describe('a close and the 7-day expiry respect a live merge claim', () => {
  test('a close while a merge claims the request: 409 CR_HELD_MERGE_BUSY, the request open with its files; after the claim, the close closes it', async () => {
    const { w, writers } = await fx.served();
    const held = await call(fx.as(w, writers.agentToken), 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'narrow' });
    const crId = (held.body.change_request as { cr_id: string }).cr_id;
    await claim(crId, Date.now() + 60_000);

    const busy = await call(w, 'POST', fx.changeRequestsPath(w, `/${crId}/close`), {});
    expect(busy).toMatchObject({ status: 409, body: { code: 'CR_HELD_MERGE_BUSY' } });
    expect(await statusOf(crId)).toBe('open');
    expect(await fx.heldFiles(crId)).toHaveLength(1);

    await claim(crId, Date.now() - 1_000);
    expect(await call(w, 'POST', fx.changeRequestsPath(w, `/${crId}/close`), {})).toMatchObject({ status: 200, body: { status: 'closed' } });
    expect(await fx.heldFiles(crId)).toEqual([]);
  });

  test('the expiry skips a request a live merge claims; it closes it once the claim is gone', async () => {
    const { w, writers } = await fx.served({ lifecycle: true });
    const held = await call(fx.as(w, writers.agentToken), 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'narrow' });
    const crId = (held.body.change_request as { cr_id: string }).cr_id;
    await claim(crId, Date.now() + 60_000);

    await runChangeRequestExpiryTick(new Date(Date.now() + 8 * DAY));
    expect(await statusOf(crId)).toBe('open');
    expect(await fx.heldFiles(crId)).toHaveLength(1);

    await claim(crId, Date.now() - 1_000);
    await runChangeRequestExpiryTick(new Date(Date.now() + 8 * DAY));
    expect(await statusOf(crId)).toBe('closed');
    expect(await fx.heldFiles(crId)).toEqual([]);
  });
});

describe('a held change never puts a file where the config holds a folder (the folder check of P4.8)', () => {
  test('an agent that may not automerge writes a file over a folder: 400 config_path_invalid naming the path, nothing held, no change request', async () => {
    const { w, writers } = await fx.served({}, { 'prompts/notes/one.md': 'one\n' });
    const { bearer } = await fx.agentSession(w, writers.ownerId, ROUTE_GRANT);
    const base = fx.headOf(w);
    const r = await call(bearer, 'POST', configPath(w, '/changes'), { files: [{ path: 'prompts/notes', content: 'a file\n' }], removes: [], base, message: 'synthetic: over a folder' });
    expect(r).toMatchObject({ status: 400, body: { code: 'config_path_invalid', paths: ['prompts/notes'] } });
    expect(fx.headOf(w)).toBe(base);
    expect(await fx.requestsOf(w)).toEqual([]);
  });

  test('a folder lands where a held file waits: the merge answers 409 config_path_invalid and saves nothing, the request stays open with its file, and the folder keeps its file', async () => {
    const { w, writers } = await fx.served();
    const { bearer } = await fx.agentSession(w, writers.ownerId, ROUTE_GRANT);
    const held = await call(bearer, 'POST', configPath(w, '/changes'), { files: [{ path: 'prompts/notes', content: 'a file\n' }], removes: [], base: fx.headOf(w), message: 'synthetic: a file' });
    expect(held).toMatchObject({ status: 202, body: { held: true } });
    const crId = (held.body.change_request as { cr_id: string }).cr_id;
    // The owner makes `prompts/notes` a folder.
    expect((await call(w, 'POST', configPath(w, '/changes'), { files: [{ path: 'prompts/notes/one.md', content: 'one\n' }], removes: [], base: fx.headOf(w), message: 'synthetic: a folder' })).status).toBe(200);
    const head = fx.headOf(w);
    const mark = fake.writes.length;

    const merged = await call(w, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {});
    expect(merged).toMatchObject({ status: 409, body: { code: 'config_path_invalid' } });
    expect(fx.headOf(w)).toBe(head);
    expect(fx.commitsSince(mark)).toEqual([]);
    expect(fx.fileAtHead(w, 'prompts/notes/one.md')).toBe('one\n');
    const [row] = await db.select({ status: changeRequests.status }).from(changeRequests).where(eq(changeRequests.crId, crId));
    expect(row!.status).toBe('open');
    expect((await fx.heldFiles(crId)).map((f) => f.path)).toEqual(['prompts/notes']);
  });
});

describe('the merge runs every check as the merging person', () => {
  test('a person without project.sandbox.write merges a held environment move: 403 naming it, nothing saved, the request open with its files; the owner merges it', async () => {
    const { w, writers } = await fx.served();
    const { bearer } = await fx.agentSession(w, writers.ownerId, ['project.agent.write']);
    const read = await call(w, 'GET', `/v1/projects/${w.projectId}/agents/worker/config`);
    const held = await call(bearer, 'PUT', `/v1/projects/${w.projectId}/agents/worker/config`, { ...(read.body.block as object), environment: 'default' });
    expect(held).toMatchObject({ status: 202, body: { held: true } });
    const crId = (held.body.change_request as { cr_id: string }).cr_id;
    const person = await fx.personWithout(w, ['project.sandbox.write']);
    const base = fx.headOf(w);
    const mark = fake.writes.length;

    const refused = await call(person.bearer, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {});
    expect(refused.status).toBe(403);
    expect(String(refused.body.action)).toMatch(/sandbox\.write$/);
    expect(fx.headOf(w)).toBe(base);
    expect(fx.commitsSince(mark)).toEqual([]);
    expect(await statusOf(crId)).toBe('open');
    expect(await fx.heldFiles(crId)).toHaveLength(1);

    expect((await call(w, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {})).status).toBe(200);
    expect(yamlOf(fx.fileAtHead(w, 'kortix.yaml')).agents.worker!.environment).toBe('default');
  });

  test("an agent's change that adds what looks like a secret is held; a person's merge without allow_secrets: 409 CR_SECRET_DETECTED naming the finding, nothing saved, the request open; with allow_secrets: saved, the person its author", async () => {
    const { w, writers } = await fx.served({}, { 'docs/a.md': 'A1\n' });
    const { bearer } = await fx.agentSession(w, writers.ownerId, ROUTE_GRANT);
    const base = fx.headOf(w);
    const held = await call(bearer, 'POST', configPath(w, '/changes'), { files: [{ path: 'docs/a.md', content: `A2 ${FAKE_TOKEN}\n` }], removes: [], base, message: 'synthetic: a token' });
    expect(held).toMatchObject({ status: 202, body: { held: true } });
    const crId = (held.body.change_request as { cr_id: string }).cr_id;
    const [cr] = await fx.requestsOf(w);
    expect((cr!.metadata as { held_change: { reason: string } }).held_change.reason).toBe('config_secret_detected');
    const person = await fx.personWithout(w, []);
    const mark = fake.writes.length;

    const refused = await call(person.bearer, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {});
    expect(refused).toMatchObject({ status: 409, body: { code: 'CR_SECRET_DETECTED', findings: [{ file: 'docs/a.md', line: 1 }], findings_total: 1 } });
    expect(fx.headOf(w)).toBe(base);
    expect(fx.commitsSince(mark)).toEqual([]);
    expect(await statusOf(crId)).toBe('open');
    expect((await fx.heldFiles(crId)).map((f) => f.path)).toEqual(['docs/a.md']);

    // The person checked the finding: their override saves it, as them.
    const merged = await call(person.bearer, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), { allow_secrets: true });
    expect(merged.status).toBe(200);
    expect(fx.fileAtHead(w, 'docs/a.md')).toBe(`A2 ${FAKE_TOKEN}\n`);
    expect(await fx.authorOf(w, fx.headOf(w))).toMatchObject({ kind: 'person', id: person.userId });
    expect(await statusOf(crId)).toBe('merged');
  });
});

describe('a held write that changes nothing opens no change request', () => {
  test('an agent that may not automerge writes the bytes of the head: 200 noop, no change request; the default-agent route set to the current default: 200, none', async () => {
    const { w, writers } = await fx.served();
    const { bearer } = await fx.agentSession(w, writers.ownerId, [...ROUTE_GRANT, 'project.agent.write']);
    const base = fx.headOf(w);
    const same = await call(bearer, 'POST', configPath(w, '/changes'), { files: [{ path: 'kortix.yaml', content: ROSTER }], removes: [], base, message: 'synthetic: no change' });
    expect(same).toMatchObject({ status: 200, body: { status: 'applied', noop: true, version: { id: base } } });
    const again = await call(bearer, 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'worker' });
    expect(again).toMatchObject({ status: 200, body: { ok: true, default_agent: 'worker' } });
    expect(again.body.held).toBeUndefined();
    expect(await fx.requestsOf(w)).toEqual([]);
    expect(fx.headOf(w)).toBe(base);
  });

  test("a write that equals the head on a path the session's held change holds joins it: the held change takes the head's bytes back", async () => {
    const { w, writers } = await fx.served();
    const agent = fx.as(w, writers.agentToken);
    const one = await call(agent, 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'narrow' });
    const crId = (one.body.change_request as { cr_id: string }).cr_id;
    const back = await call(agent, 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'worker' });
    expect(back).toMatchObject({ status: 202, body: { held: true, change_request: { cr_id: crId } } });
    expect((await fx.heldFiles(crId)).find((f) => f.path === 'kortix.yaml')!.content).toBe(ROSTER);
  });
});

describe('a hold commits only when the request may still answer it', () => {
  test('the request answered first (its claim is refused): nothing held, no change request, no file; a claim that succeeds holds it', async () => {
    const { w, writers } = await fx.served();
    const project = (await loadProjectRow(w.projectId))!;
    const session = await fx.agentSession(w, writers.ownerId, ['project.agent.write']);
    const change = { files: [{ path: 'kortix.yaml', content: ROSTER.replace('default_agent: worker', 'default_agent: narrow') }], removes: [], base: fx.headOf(w), message: 'synthetic: late' };
    const late = async () => ({ ...(await session.writer()), claimAnswer: () => false });
    await expect(saveConfigChange(late, project, change, 'kortix.yaml')).rejects.toThrow();
    expect(await fx.requestsOf(w)).toEqual([]);
    const [files] = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from kortix.config_held_files f join kortix.change_requests c on c.cr_id = f.cr_id where c.project_id = ${w.projectId}`,
    );
    expect(files!.n).toBe(0);

    const inTime = async () => ({ ...(await session.writer()), claimAnswer: () => true });
    expect(await saveConfigChange(inTime, project, change, 'kortix.yaml')).toMatchObject({ held: true, status: 202 });
    expect(await fx.requestsOf(w)).toHaveLength(1);
  });

  test('over HTTP, a writer route and a config version route each claim the answer before the hold commits: a refused claim (the deadline answered) holds nothing', async () => {
    const { w, writers } = await fx.served();
    const { bearer } = await fx.agentSession(w, writers.ownerId, [...ROUTE_GRANT, 'project.agent.write']);
    const base = fx.headOf(w);
    // The deadline answered first: the request's claim comes back false.
    const claimed = spyOn(requestDeadline, 'claimRequestAnswer').mockReturnValue(false);
    try {
      const routed = await call(bearer, 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'narrow' });
      expect(routed.status).not.toBe(202);
      const versioned = await call(bearer, 'POST', configPath(w, '/changes'), {
        files: [{ path: 'kortix.yaml', content: ROSTER.replace('default_agent: worker', 'default_agent: wide') }],
        removes: [],
        base,
        message: 'synthetic: late',
      });
      expect(versioned.status).not.toBe(202);
      expect(claimed).toHaveBeenCalledTimes(2);
    } finally {
      claimed.mockRestore();
    }
    expect(await fx.requestsOf(w)).toEqual([]);
    const [files] = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from kortix.config_held_files f join kortix.change_requests c on c.cr_id = f.cr_id where c.project_id = ${w.projectId}`,
    );
    expect(files!.n).toBe(0);
    expect(fx.headOf(w)).toBe(base);
  });
});
