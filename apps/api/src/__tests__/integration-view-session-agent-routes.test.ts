/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): the workspace and agent routes a session
 * uses in view mode (owner decision M1, Drive-style Access Plan A4.6).
 *
 * M1 makes git admin-only. A route that reads or writes only the config
 * volume head keeps working for a session, at its level: the workspace
 * detail (`kortix agents ls`), an agent's config, the default agent, a skill,
 * every file of a config version, a page at a time (`kortix config pull` of
 * a config past 1,000 files), and its own held change (preview, close). A merge of its own held change
 * answers that a person merges it. Git stays refused with reason
 * `git_needs_manage`: a change request from a branch, GitHub sync. With the
 * flag off a session without repository access is refused, as before.
 *
 * The sessions' agent `worker` holds, by config grants: write on
 * `/Config/agents/b.yaml`, read on `/Config/skills`, nothing on `/Config`.
 * Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { heldChangeFixtures } = await import('./helpers/held-change-fixtures');
const { allowConfigGrants, storeGrant } = await import('./helpers/path-access-fixtures');
const { eq } = await import('drizzle-orm');
const { projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');

const fake = fakePlatinum();
const fx = heldChangeFixtures(fake, { prefix: 'kortix-view-session-agent-' });
const saved = { localDev: process.env.KORTIX_LOCAL_DEV, configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-view-session-agent-routes');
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
});

/** The session metadata session create stores in view mode (M1). */
const VIEW_SESSION = { repository_access: false, repository_access_view: true };
/** The agent's list: every config action, and the git read (view mode refuses git whatever the list holds). */
const LIST = ['project.file.read', 'project.file.write', 'project.agent.read', 'project.agent.write', 'project.skill.read', 'project.skill.write', 'project.config.automerge', 'project.gitops.read'];
/** {@link LIST} and the change request lifecycle (`project.gitops.push`: close). */
const WITH_PUSH = [...LIST, 'project.gitops.push'];

const agentFile = (name: string, description = 'Synthetic.') => `agents:\n  ${name}:\n    description: ${description}\n    tools: "*"\n    kortix_permissions: []\n    connectors: []\n    secrets: []\n`;
const CONFIG: Record<string, string> = {
  'kortix.yaml': 'default_agent: worker\nimports:\n  - agents/\nproject:\n  name: Synthetic\n',
  'agents/worker.yaml': agentFile('worker'),
  'agents/b.yaml': agentFile('b'),
  'skills/triage/SKILL.md': '---\nname: triage\ndescription: synthetic\n---\n\n# triage\n',
};

/** A workspace served from its config volume, automerge on; `view`: `path_access` on and seeded (view mode). */
async function workspace(view: boolean, opts: { writes?: string[]; volume?: Record<string, string> } = {}): Promise<Workspace> {
  const w = await fx.workspace('on', { main: CONFIG, volume: { ...CONFIG, ...opts.volume } });
  const experimental = { config_volume: true, change_request_automerge: true, ...(view ? { path_access: true } : {}) };
  const seed = view ? { path_access_seed: { version: 'synthetic', at: new Date().toISOString() } } : {};
  await db.update(projects).set({ metadata: { experimental, ...seed } }).where(eq(projects.projectId, w.projectId));
  const worker = { type: 'service_account' as const, id: await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' }) };
  await storeGrant(w, 'config', '/Config/agents/b.yaml', worker, 'write');
  await storeGrant(w, 'config', '/Config/skills', worker, 'read');
  for (const path of opts.writes ?? []) await storeGrant(w, 'config', path, worker, 'write');
  return w;
}

const request = (w: Workspace, token: string, method: string, path: string, body?: unknown) => call({ ...w, token }, method, `/v1/projects/${w.projectId}/${path}`, body);
const get = (w: Workspace, token: string, path: string) => request(w, token, 'GET', path);
const GIT_NEEDS_MANAGE = [403, 'session_repository_access_denied', 'git_needs_manage'];
const refusalOf = (answer: { status: number; body: Record<string, unknown> }) => [answer.status, answer.body.code, answer.body.reason];

/** A change the session saves at read on `/Config/skills`: its held change request (202). */
async function heldChange(w: Workspace, token: string) {
  const pushed = await request(w, token, 'POST', 'config/changes', {
    base: fx.headOf(w),
    message: 'synthetic: a suggestion',
    files: [{ path: 'skills/triage/SKILL.md', content: '---\nname: triage\ndescription: suggested\n---\n' }],
    removes: [],
  });
  expect([pushed.status, pushed.body.status]).toEqual([202, 'held']);
  return (pushed.body.change_request as { cr_id: string }).cr_id;
}

describe('view mode: a session keeps the config-volume routes at its level (M1)', () => {
  test('GET config/versions/:id/files pages every file the session may read past 1,000; no page and no cursor names a path below read', async () => {
    const skills = Object.fromEntries(Array.from({ length: 1144 }, (_, i) => [`skills/s${String(i).padStart(4, '0')}/SKILL.md`, `---\nname: s${i}\ndescription: synthetic\n---\n`]));
    const w = await workspace(true, { volume: skills });
    const head = fx.headOf(w);
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const pages: Array<{ files: Array<{ path: string; sha256: string | null }>; next_cursor: string | null }> = [];
    for (let cursor: string | null = null, i = 0; i < 5; i++) {
      const page = await get(w, s.bearer.token, `config/versions/${head}/files${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`);
      expect(page.status, JSON.stringify(page.body)).toBe(200);
      pages.push(page.body as (typeof pages)[number]);
      cursor = (page.body as { next_cursor: string | null }).next_cursor;
      if (!cursor) break;
    }
    expect(pages.map((p) => p.files.length)).toEqual([1000, 146]);
    const paths = pages.flatMap((p) => p.files.map((f) => f.path));
    // At read: agents/b.yaml (write) and every skill (read); at none: kortix.yaml and agents/worker.yaml.
    expect(paths).toEqual(['agents/b.yaml', ...Object.keys(skills).sort(), 'skills/triage/SKILL.md'].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))));
    expect(pages[0]!.next_cursor).toBe(paths[999]!);
    expect(pages[1]!.files.every((f) => f.sha256 !== null)).toBe(true);
    // The detail still lists the first 1,000 files (2 of them below read, left out) and says the version holds more.
    const detail = await get(w, s.bearer.token, `config/versions/${head}`);
    expect([detail.status, (detail.body.files as unknown[]).length, detail.body.files_truncated]).toEqual([200, 998, true]);
    // A person who manages the workspace reads every file; `limit` sizes a page.
    const owner = await call(w, 'GET', `/v1/projects/${w.projectId}/config/versions/${head}/files?limit=3`);
    expect([owner.status, (owner.body.files as Array<{ path: string }>).map((f) => f.path), owner.body.next_cursor]).toEqual([200, ['agents/b.yaml', 'agents/worker.yaml', 'kortix.yaml'], 'kortix.yaml']);
    const missing = await get(w, s.bearer.token, `config/versions/vc_${'9'.repeat(26)}/files`);
    expect([missing.status, missing.body.code]).toEqual([404, 'config_version_not_found']);
  });

  test('GET /detail answers 200 with the agents (kortix agents ls), no file list, no raw manifest and no repository fields', async () => {
    const w = await workspace(true);
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const detail = await get(w, s.bearer.token, 'detail');
    expect(detail.status).toBe(200);
    const body = detail.body as {
      project: { repo_url: string; git_origin_url: string; default_branch: string };
      git_connection: unknown;
      config: { agents: Array<{ name: string }>; skills: Array<{ name: string }>; manifest_raw: unknown };
      files: unknown[];
      file_count: number;
    };
    expect(body.config.agents.map((agent) => agent.name)).toEqual(expect.arrayContaining(['b', 'worker']));
    expect(body.config.skills.length).toBeGreaterThan(0);
    expect([body.files, body.file_count, body.config.manifest_raw]).toEqual([[], 0, null]);
    expect([body.project.repo_url, body.project.git_origin_url, body.project.default_branch, body.git_connection]).toEqual(['', '', '', null]);
    // My Kortix acts as its person (AD85): the shell loads too.
    const mine = await fx.myKortixSession(w, w.owner);
    const own = await get(w, mine.bearer.token, 'detail');
    expect(own.status).toBe(200);
    expect((own.body.config as { agents: Array<{ name: string }> }).agents.map((agent) => agent.name)).toEqual(expect.arrayContaining(['b', 'worker']));
  });

  test("GET /agents/:name/config reads an agent's file at the session's level: b 200, the agent's own unshared file refused", async () => {
    const w = await workspace(true);
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const b = await get(w, s.bearer.token, 'agents/b/config');
    expect([b.status, b.body.agent, (b.body.block as { behavior?: { description?: string } } | null)?.behavior?.description]).toEqual([200, 'b', 'Synthetic.']);
    const own = await get(w, s.bearer.token, 'agents/worker/config');
    expect([own.status, own.body.code]).toEqual([403, 'agent_config_not_shared']);
  });

  test('GET /agents/:name/config and PUT /default-agent answer an agent whose file the session may not read as a name no agent has', async () => {
    const w = await workspace(true, { volume: { 'agents/c.yaml': agentFile('c') } });
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const answer = async (method: string, path: string, body?: unknown) => {
      const r = await request(w, s.bearer.token, method, path, body);
      return [r.status, JSON.stringify(r.body).replaceAll('nobody', '<name>').replaceAll('"c"', '"<name>"').replace(/\bc\b/g, '<name>')];
    };
    expect(await answer('GET', 'agents/c/config')).toEqual(await answer('GET', 'agents/nobody/config'));
    const hidden = await answer('PUT', 'default-agent', { agent: 'c' });
    const missing = await answer('PUT', 'default-agent', { agent: 'nobody' });
    expect(hidden).toEqual(missing);
    expect(missing[0]).toBe(400);
    expect(fx.fileAtHead(w, 'kortix.yaml')).toBe(CONFIG['kortix.yaml']!);
  });

  test('PUT /default-agent: none on /Config/kortix.yaml holds it (202), write saves it (200), no agent.write in the list refuses it (403, not M1)', async () => {
    const w = await workspace(true);
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const held = await request(w, s.bearer.token, 'PUT', 'default-agent', { agent: 'b' });
    expect([held.status, held.body.held]).toEqual([202, true]);
    expect(fx.fileAtHead(w, 'kortix.yaml')).toBe(CONFIG['kortix.yaml']!);

    const writer = await workspace(true, { writes: ['/Config/kortix.yaml'] });
    const ws = await fx.agentSession(writer, writer.owner, LIST, 'worker', VIEW_SESSION);
    const saved = await request(writer, ws.bearer.token, 'PUT', 'default-agent', { agent: 'b' });
    expect([saved.status, saved.body.default_agent]).toEqual([200, 'b']);
    expect(fx.fileAtHead(writer, 'kortix.yaml')).toContain('default_agent: b');

    const noWrite = await fx.agentSession(writer, writer.owner, LIST.filter((action) => action !== 'project.agent.write'), 'worker', VIEW_SESSION);
    const refused = await request(writer, noWrite.bearer.token, 'PUT', 'default-agent', { agent: 'b' });
    expect(refused.status).toBe(403);
    expect(refused.body.code).not.toBe('session_repository_access_denied');
  });

  test('the forms that take a new name stay refused (M1), the same for a name that is taken, hidden or free: PUT /agents/:name/config, POST /skills, POST /skills/remove', async () => {
    const w = await workspace(true, { volume: { 'agents/c.yaml': agentFile('c'), 'skills/vault/SKILL.md': '---\nname: vault\ndescription: synthetic\n---\n' } });
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const block = { tools: 'all', kortix_permissions: [], connectors: [], secrets: [], behavior: { description: 'Edited by a session.' } };
    const answers = [
      ...(await Promise.all(['b', 'c', 'nobody'].map((name) => request(w, s.bearer.token, 'PUT', `agents/${name}/config`, block)))),
      ...(await Promise.all(['triage', 'vault', 'unknown'].map((name) => request(w, s.bearer.token, 'POST', 'skills', { name, description: 'synthetic' })))),
      ...(await Promise.all(['triage', 'vault', 'unknown'].map((name) => request(w, s.bearer.token, 'POST', 'skills/remove', { folder: `skills/${name}`, confirm: true })))),
    ];
    for (const answer of answers) expect([answer.status, answer.body.code]).toEqual([403, 'session_repository_access_denied']);
    expect(new Set(answers.map((answer) => JSON.stringify(answer.body))).size).toBe(1);
  });

  test("its own held change: merge-preview 200, merge 403 CR_HELD_NEEDS_PERSON, close 200; another session's held change stays git's (M1)", async () => {
    const w = await workspace(true);
    const s = await fx.agentSession(w, w.owner, [...WITH_PUSH, 'project.gitops.merge'], 'worker', VIEW_SESSION);
    const crId = await heldChange(w, s.bearer.token);
    expect((await get(w, s.bearer.token, `change-requests/${crId}/merge-preview`)).status).toBe(200);
    // A person merges an agent's held change, whatever the agent's list holds.
    const merge = await request(w, s.bearer.token, 'POST', `change-requests/${crId}/merge`, {});
    expect([merge.status, merge.body.code]).toEqual([403, 'CR_HELD_NEEDS_PERSON']);

    const other = await fx.agentSession(w, w.owner, WITH_PUSH, 'worker', VIEW_SESSION);
    expect(refusalOf(await get(w, other.bearer.token, `change-requests/${crId}/merge-preview`))).toEqual(GIT_NEEDS_MANAGE);
    expect(refusalOf(await request(w, other.bearer.token, 'POST', `change-requests/${crId}/close`, {}))).toEqual(GIT_NEEDS_MANAGE);

    const closed = await request(w, s.bearer.token, 'POST', `change-requests/${crId}/close`, {});
    expect([closed.status, closed.body.status]).toEqual([200, 'closed']);
  });

  test('git stays refused: a change request from a branch and GitHub sync answer 403 git_needs_manage', async () => {
    const w = await workspace(true);
    const s = await fx.agentSession(w, w.owner, WITH_PUSH, 'worker', VIEW_SESSION);
    expect(refusalOf(await request(w, s.bearer.token, 'POST', 'change-requests', { title: 'synthetic', head_ref: s.sessionId }))).toEqual(GIT_NEEDS_MANAGE);
    expect(refusalOf(await get(w, s.bearer.token, 'git/sync'))).toEqual(GIT_NEEDS_MANAGE);
  });

  test('flag off: a session without repository access is refused the workspace detail and the agent routes, as before', async () => {
    const w = await workspace(false);
    const s = await fx.agentSession(w, w.owner, LIST.filter((action) => action !== 'project.gitops.read'), 'worker', { repository_access: false });
    for (const answer of [await get(w, s.bearer.token, 'detail'), await get(w, s.bearer.token, 'agents/b/config'), await request(w, s.bearer.token, 'PUT', 'default-agent', { agent: 'b' })]) {
      expect([answer.status, answer.body.code, answer.body.reason]).toEqual([403, 'session_repository_access_denied', undefined]);
    }
  });
});
