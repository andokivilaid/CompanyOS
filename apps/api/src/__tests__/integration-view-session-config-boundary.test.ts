/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): the agent boundary of a session's config
 * write in view mode (`path_access` on and seeded). Owner decision
 * (Drive-style access, 2026-12-05): write on a path saves it directly, read
 * makes it a suggestion, none answers 404, and a write that changes an agent
 * the caller may not configure becomes a change request for a person who may,
 * not a refusal.
 *
 * A config write names the agents it configures by its paths
 * (projects/lib/agent-boundary-targets.ts `configPathTargets`): a skill file,
 * the agents that hold the skill; an agent file, that agent; any other path,
 * every agent. It goes through `POST /config/changes` (`kortix config push`)
 * and through Files (`kortix drive put` and `drive rm` in `/Config`).
 *
 * The session's agent `worker` holds the skills `solo`, `shared` and `notes`;
 * agent `b` holds `shared`. A person shared `/Config/skills/solo` and
 * `/Config/skills/shared` with `worker` at write and `/Config/skills` at read,
 * and nothing on `/Config/agents/b.yaml`. No person allowed "Configure other
 * agents". A person's write share on a skill is enough to save its Markdown
 * files, whoever else holds the skill (AD100). Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { heldChangeFixtures } = await import('./helpers/held-change-fixtures');
const { allowConfigGrants, storeGrant } = await import('./helpers/path-access-fixtures');
const { and, eq, inArray } = await import('drizzle-orm');
const { connectorPolicies, connectors, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { app } = await import('../index');
const { config } = await import('../config');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const { ensureProjectDrive } = await import('../drives/service');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');
const { KORTIX_CONNECTOR_SLUG } = await import('../iam/kortix-rules');

const fake = fakePlatinum();
const fx = heldChangeFixtures(fake, { prefix: 'kortix-view-session-boundary-' });
const saved = { localDev: process.env.KORTIX_LOCAL_DEV, configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-view-session-config-boundary');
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
const LIST = ['project.file.read', 'project.file.write', 'project.agent.read', 'project.agent.write', 'project.skill.read', 'project.skill.write', 'project.config.automerge', 'project.gitops.read'];

const agentFile = (name: string, skills: string) => `agents:\n  ${name}:\n    description: Synthetic.\n    tools: "*"\n    skills: ${skills}\n    kortix_permissions: []\n    connectors: []\n    secrets: []\n`;
const skillFile = (name: string, description = 'synthetic') => `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;
const CONFIG: Record<string, string> = {
  'kortix.yaml': 'default_agent: worker\nimports:\n  - agents/\nskills:\n  solo: skills/solo\n  shared: skills/shared\n  notes: skills/notes\nproject:\n  name: Synthetic\n',
  'agents/worker.yaml': agentFile('worker', '[solo, shared, notes]'),
  'agents/b.yaml': agentFile('b', '[shared]'),
  'skills/solo/SKILL.md': skillFile('solo'),
  'skills/shared/SKILL.md': skillFile('shared'),
  'skills/notes/SKILL.md': skillFile('notes'),
};

/** A workspace served from its config volume; `view`: `path_access` on and seeded. No "Configure other agents" rule. */
async function workspace(view: boolean, extra: Record<string, string> = {}, opts: { sharedSource?: 'manual' | 'seed' } = {}): Promise<Workspace> {
  const files = { ...CONFIG, ...extra };
  const w = await fx.workspace('on', { main: files, volume: files });
  const experimental = { config_volume: true, change_request_automerge: true, ...(view ? { path_access: true } : {}) };
  const seed = view ? { path_access_seed: { version: 'synthetic', at: new Date().toISOString() } } : {};
  await db.update(projects).set({ metadata: { experimental, ...seed } }).where(eq(projects.projectId, w.projectId));
  // The fixtures allow every agent to configure the others; this suite tests the boundary, so it takes that rule away.
  const kortix = await db.select({ id: connectors.connectorId }).from(connectors).where(eq(connectors.projectId, w.projectId));
  if (kortix.length) await db.delete(connectorPolicies).where(and(inArray(connectorPolicies.connectorId, kortix.map((k) => k.id)), eq(connectorPolicies.match, '@agents')));
  const worker = { type: 'service_account' as const, id: await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' }) };
  await storeGrant(w, 'config', '/Config/skills/solo', worker, 'write');
  await storeGrant(w, 'config', '/Config/skills/shared', worker, 'write', opts.sharedSource);
  await storeGrant(w, 'config', '/Config/skills', worker, 'read');
  return w;
}

const push = (w: Workspace, token: string, files: Array<{ path: string; content: string }>, removes: string[] = []) =>
  call({ ...w, token }, 'POST', `/v1/projects/${w.projectId}/config/changes`, { base: fx.headOf(w), message: 'synthetic: a session edit', files, removes });

/** `kortix drive put <text> /Config/<path>`: the Files write of one config file. */
async function drivePut(w: Workspace, token: string, treePath: string, text: string) {
  const drive = await ensureProjectDrive(w.accountId, w.projectId);
  const res = await app.request(`/v1/drives/${drive.driveId}/files/content?path=${encodeURIComponent(treePath)}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/markdown' },
    body: text,
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

/** `kortix drive rm /Config/<path>`. */
async function driveRm(w: Workspace, token: string, treePath: string) {
  const drive = await ensureProjectDrive(w.accountId, w.projectId);
  const res = await app.request(`/v1/drives/${drive.driveId}/files?path=${encodeURIComponent(treePath)}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

/** A person's rule on the workspace's Kortix connector, for example `@agents.b: block`. */
async function personRule(w: Workspace, match: string, action: 'block' | 'always_run' | 'require_approval') {
  let [row] = await db
    .select({ connectorId: connectors.connectorId })
    .from(connectors)
    .where(and(eq(connectors.projectId, w.projectId), eq(connectors.slug, KORTIX_CONNECTOR_SLUG)));
  row ??= (
    await db
      .insert(connectors)
      .values({ accountId: w.accountId, projectId: w.projectId, slug: KORTIX_CONNECTOR_SLUG, name: 'Kortix', providerType: 'mcp', config: {}, status: 'active' })
      .returning({ connectorId: connectors.connectorId })
  )[0];
  await db.insert(connectorPolicies).values({ connectorId: row!.connectorId, match, action });
}

/** The reason a change the agent boundary's default holds waits: it names no agent. */
const BOUNDARY_HOLD_TEXT = 'This change changes other agents\' config. A person who may configure them accepts it, or allows this agent under "Configure other agents" on its Kortix page.';

/** A 202 held answer: [status, held status, why it waits]. */
const heldOf = (answer: { status: number; body: Record<string, unknown> }) => [answer.status, answer.body.status ?? (answer.body.held ? 'held' : undefined), (answer.body.reason as { code?: string } | undefined)?.code];

describe('view mode: a session config write configures the agents its paths name', () => {
  test('write on a skill only its agent holds: kortix config push and drive put save directly; drive rm also needs write on agents/ (a remove in skills/ edits the agents that name it): held by the level', async () => {
    const w = await workspace(true);
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const pushed = await push(w, s.bearer.token, [{ path: 'skills/solo/guide.md', content: 'pushed\n' }]);
    expect([pushed.status, pushed.body.status], JSON.stringify(pushed.body)).toEqual([200, 'applied']);
    expect(fx.fileAtHead(w, 'skills/solo/guide.md')).toBe('pushed\n');
    const put = await drivePut(w, s.bearer.token, '/Config/skills/solo/probe.md', 'put\n');
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(fx.fileAtHead(w, 'skills/solo/probe.md')).toBe('put\n');
    const removed = await driveRm(w, s.bearer.token, '/Config/skills/solo/probe.md');
    expect(heldOf(removed), JSON.stringify(removed.body)).toEqual([202, 'held', 'config_level_insufficient']);
    expect(fx.fileAtHead(w, 'skills/solo/probe.md')).toBe('put\n');
  });

  test('a person\'s write share on a skill another agent holds too: kortix config push and drive put save directly (AD100)', async () => {
    const w = await workspace(true);
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const pushed = await push(w, s.bearer.token, [{ path: 'skills/shared/SKILL.md', content: skillFile('shared', 'edited') }]);
    expect([pushed.status, pushed.body.status], JSON.stringify(pushed.body)).toEqual([200, 'applied']);
    const put = await drivePut(w, s.bearer.token, '/Config/skills/shared/probe.md', 'put\n');
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect([fx.fileAtHead(w, 'skills/shared/SKILL.md'), fx.fileAtHead(w, 'skills/shared/probe.md')]).toEqual([skillFile('shared', 'edited'), 'put\n']);
    expect(await fx.requestsOf(w)).toEqual([]);
  });

  test('write the switch derived (a seed grant), no person\'s share: a skill another agent holds is held for a person (agent_boundary), never a 403', async () => {
    const w = await workspace(true, {}, { sharedSource: 'seed' });
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const pushed = await push(w, s.bearer.token, [{ path: 'skills/shared/SKILL.md', content: skillFile('shared', 'edited') }]);
    expect(heldOf(pushed), JSON.stringify(pushed.body)).toEqual([202, 'held', 'agent_boundary']);
    const put = await drivePut(w, s.bearer.token, '/Config/skills/shared/probe.md', 'put\n');
    expect(heldOf(put), JSON.stringify(put.body)).toEqual([202, 'held', 'agent_boundary']);
    expect([fx.fileAtHead(w, 'skills/shared/SKILL.md'), fx.fileAtHead(w, 'skills/shared/probe.md')]).toEqual([skillFile('shared'), null]);
    // The reason reaches the session and its held change: it names no agent (the session may not see every agent).
    expect([(pushed.body.reason as { text?: string }).text, (put.body.reason as { text?: string }).text]).toEqual([BOUNDARY_HOLD_TEXT, BOUNDARY_HOLD_TEXT]);
    const requests = await fx.requestsOf(w);
    expect(requests.length).toBeGreaterThan(0);
    for (const text of [pushed.body.message, put.body.message, ...requests.flatMap((r) => [r.title, r.description])]) expect(String(text)).not.toMatch(/\bb\b/);
  });

  test('one change with a shared skill and another agent\'s own file: the share covers the skill alone, so the whole change is held', async () => {
    const w = await workspace(true);
    const worker = { type: 'service_account' as const, id: await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' }) };
    await storeGrant(w, 'config', '/Config/agents/b.yaml', worker, 'write');
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const pushed = await push(w, s.bearer.token, [
      { path: 'skills/shared/SKILL.md', content: skillFile('shared', 'edited') },
      { path: 'agents/b.yaml', content: `${agentFile('b', '[shared]')}# edited\n` },
    ]);
    expect(heldOf(pushed), JSON.stringify(pushed.body)).toEqual([202, 'held', 'agent_boundary']);
    expect([fx.fileAtHead(w, 'skills/shared/SKILL.md'), fx.fileAtHead(w, 'agents/b.yaml')]).toEqual([skillFile('shared'), agentFile('b', '[shared]')]);
  });

  test('an undo is decided as the save it undoes: revert of its own shared-skill save saves directly; a seed grant, a Block rule and a version with another agent\'s file do not', async () => {
    const revert = (w: Workspace, token: string, version: string) => call({ ...w, token }, 'POST', `/v1/projects/${w.projectId}/config/versions/${version}/revert`, {});
    const edit = [{ path: 'skills/shared/SKILL.md', content: skillFile('shared', 'edited') }];
    const w = await workspace(true);
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    expect((await push(w, s.bearer.token, edit)).status).toBe(200);
    const undone = await revert(w, s.bearer.token, fx.headOf(w));
    expect([undone.status, undone.body.status], JSON.stringify(undone.body)).toEqual([200, 'applied']);
    expect(fx.fileAtHead(w, 'skills/shared/SKILL.md')).toBe(skillFile('shared'));
    expect(await fx.requestsOf(w)).toEqual([]);

    // A person's version that also changed b's file: the share covers the skill alone.
    const worker = { type: 'service_account' as const, id: await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' }) };
    await storeGrant(w, 'config', '/Config/agents/b.yaml', worker, 'write');
    expect((await push(w, w.token, [...edit, { path: 'agents/b.yaml', content: `${agentFile('b', '[shared]')}# edited\n` }])).status).toBe(200);
    const mixed = await revert(w, s.bearer.token, fx.headOf(w));
    expect(heldOf(mixed), JSON.stringify(mixed.body)).toEqual([202, 'held', 'agent_boundary']);
    expect(fx.fileAtHead(w, 'skills/shared/SKILL.md')).toBe(skillFile('shared', 'edited'));

    const seeded = await workspace(true, {}, { sharedSource: 'seed' });
    const t = await fx.agentSession(seeded, seeded.owner, LIST, 'worker', VIEW_SESSION);
    expect((await push(seeded, seeded.token, edit)).status).toBe(200);
    expect(heldOf(await revert(seeded, t.bearer.token, fx.headOf(seeded)))).toEqual([202, 'held', 'agent_boundary']);

    const blocked = await workspace(true);
    await personRule(blocked, '@agents.b', 'block');
    const u = await fx.agentSession(blocked, blocked.owner, LIST, 'worker', VIEW_SESSION);
    expect((await push(blocked, blocked.token, edit)).status).toBe(200);
    expect((await revert(blocked, u.bearer.token, fx.headOf(blocked))).status).toBe(403);
    expect(fx.fileAtHead(blocked, 'skills/shared/SKILL.md')).toBe(skillFile('shared', 'edited'));
  });

  test('a script in a shared skill stays every agent\'s: held for a person, the share covers Markdown only', async () => {
    const w = await workspace(true);
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const pushed = await push(w, s.bearer.token, [{ path: 'skills/shared/run.sh', content: 'echo synthetic\n' }]);
    expect(heldOf(pushed), JSON.stringify(pushed.body)).toEqual([202, 'held', 'agent_boundary']);
    expect(fx.fileAtHead(w, 'skills/shared/run.sh')).toBeNull();
  });

  test('a path the change plan normalizes names the agents of the path it saves: skills/./shared, skills//shared → held (b holds shared)', async () => {
    for (const path of ['skills/./shared/SKILL.md', 'skills//shared/SKILL.md']) {
      const w = await workspace(true, {}, { sharedSource: 'seed' });
      const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
      const pushed = await push(w, s.bearer.token, [{ path, content: skillFile('shared', 'edited') }]);
      expect(heldOf(pushed), `${path}: ${JSON.stringify(pushed.body)}`).toEqual([202, 'held', 'agent_boundary']);
      expect(fx.fileAtHead(w, 'skills/shared/SKILL.md'), path).toBe(skillFile('shared'));
    }
  });

  test('./agents/b.yaml and agents/./b.yaml name b: with @agents.b: always_run (b only) the write saves directly', async () => {
    for (const path of ['./agents/b.yaml', 'agents/./b.yaml']) {
      const w = await workspace(true);
      await personRule(w, '@agents.b', 'always_run');
      const worker = { type: 'service_account' as const, id: await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' }) };
      await storeGrant(w, 'config', '/Config/agents/b.yaml', worker, 'write');
      const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
      const edited = `${agentFile('b', '[shared]')}# edited\n`;
      const pushed = await push(w, s.bearer.token, [{ path, content: edited }]);
      expect([pushed.status, pushed.body.status], `${path}: ${JSON.stringify(pushed.body)}`).toEqual([200, 'applied']);
      expect(fx.fileAtHead(w, 'agents/b.yaml'), path).toBe(edited);
    }
  });

  test('a person\'s explicit Block on the other agent (@agents.b: block): 403 agent_boundary, nothing saved or held', async () => {
    const w = await workspace(true);
    await personRule(w, '@agents.b', 'block');
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const before = fx.headOf(w);
    const pushed = await push(w, s.bearer.token, [{ path: 'skills/shared/SKILL.md', content: skillFile('shared', 'edited') }]);
    expect([pushed.status, pushed.body.code], JSON.stringify(pushed.body)).toEqual([403, 'agent_boundary']);
    const put = await drivePut(w, s.bearer.token, '/Config/skills/shared/probe.md', 'put\n');
    expect([put.status, put.body.code], JSON.stringify(put.body)).toEqual([403, 'agent_boundary']);
    expect([fx.headOf(w), fx.fileAtHead(w, 'skills/shared/SKILL.md'), fx.fileAtHead(w, 'skills/shared/probe.md')]).toEqual([before, skillFile('shared'), null]);
    expect(await fx.requestsOf(w)).toEqual([]);
    // The rule names b only: a skill only the worker holds still saves directly.
    const solo = await push(w, s.bearer.token, [{ path: 'skills/solo/guide.md', content: 'pushed\n' }]);
    expect([solo.status, solo.body.status], JSON.stringify(solo.body)).toEqual([200, 'applied']);
  });

  test('a person\'s write share on a skill a skills: all agent holds: saved directly', async () => {
    const w = await workspace(true, { 'agents/wide.yaml': agentFile('wide', 'all') });
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const pushed = await push(w, s.bearer.token, [{ path: 'skills/solo/guide.md', content: 'pushed\n' }]);
    expect([pushed.status, pushed.body.status], JSON.stringify(pushed.body)).toEqual([200, 'applied']);
    expect(fx.fileAtHead(w, 'skills/solo/guide.md')).toBe('pushed\n');
  });

  test('a file in a skill folder that another agent names (b\'s prompt_file: skills/solo/prompt.md): held for a person, b\'s prompt stays', async () => {
    const bWithPrompt = agentFile('b', '[shared]').replace('    tools: "*"\n', '    prompt_file: skills/solo/prompt.md\n    tools: "*"\n');
    const w = await workspace(true, { 'agents/b.yaml': bWithPrompt, 'skills/solo/prompt.md': 'B prompt.\n' });
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const pushed = await push(w, s.bearer.token, [{ path: 'skills/solo/prompt.md', content: 'Changed by worker.\n' }]);
    expect(heldOf(pushed), JSON.stringify(pushed.body)).toEqual([202, 'held', 'agent_boundary']);
    const put = await drivePut(w, s.bearer.token, '/Config/skills/solo/prompt.md', 'Changed by worker.\n');
    expect(heldOf(put), JSON.stringify(put.body)).toEqual([202, 'held', 'agent_boundary']);
    expect(fx.fileAtHead(w, 'skills/solo/prompt.md')).toBe('B prompt.\n');
    // A file of the same skill that no other entry names still saves directly.
    const sibling = await push(w, s.bearer.token, [{ path: 'skills/solo/guide.md', content: 'pushed\n' }]);
    expect([sibling.status, sibling.body.status], JSON.stringify(sibling.body)).toEqual([200, 'applied']);
  });

  test('a tool module in a skill folder (tools.probe: skills/solo/probe.ts) is every agent\'s: held for a person', async () => {
    const root = CONFIG['kortix.yaml']!.replace('project:\n', 'tools:\n  probe: skills/solo/probe.ts\nproject:\n');
    const w = await workspace(true, { 'kortix.yaml': root, 'skills/solo/probe.ts': 'export default {};\n' });
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const pushed = await push(w, s.bearer.token, [{ path: 'skills/solo/probe.ts', content: 'export default { changed: true };\n' }]);
    expect(heldOf(pushed), JSON.stringify(pushed.body)).toEqual([202, 'held', 'agent_boundary']);
    expect(fx.fileAtHead(w, 'skills/solo/probe.ts')).toBe('export default {};\n');
  });

  test('an agent file is its agent\'s only while it holds `agents:` alone: worker\'s own file saves; with a `skills:` key too it is every agent\'s (held)', async () => {
    const w = await workspace(true, { 'vendor/pdf/SKILL.md': skillFile('pdf') });
    const worker = { type: 'service_account' as const, id: await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' }) };
    await storeGrant(w, 'config', '/Config/agents/worker.yaml', worker, 'write');
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const own = `${agentFile('worker', '[solo, shared, notes]')}# edited\n`;
    const saved = await push(w, s.bearer.token, [{ path: 'agents/worker.yaml', content: own }]);
    expect([saved.status, saved.body.status], JSON.stringify(saved.body)).toEqual([200, 'applied']);
    const widened = `${own}skills:\n  pdf: vendor/pdf\n`;
    const pushed = await push(w, s.bearer.token, [{ path: 'agents/worker.yaml', content: widened }]);
    expect(heldOf(pushed), JSON.stringify(pushed.body)).toEqual([202, 'held', 'agent_boundary']);
    expect(fx.fileAtHead(w, 'agents/worker.yaml')).toBe(own);
  });

  test('a trigger file with a top-level key besides `triggers:` is every agent\'s: held for a person', async () => {
    const root = CONFIG['kortix.yaml']!.replace('  - agents/\n', '  - agents/\n  - triggers/\n');
    const w = await workspace(true, { 'kortix.yaml': root, 'triggers/daily.yaml': 'triggers: []\n', 'vendor/pdf/SKILL.md': skillFile('pdf') });
    const worker = { type: 'service_account' as const, id: await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' }) };
    await storeGrant(w, 'config', '/Config/triggers/daily.yaml', worker, 'write');
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const pushed = await push(w, s.bearer.token, [{ path: 'triggers/daily.yaml', content: 'triggers: []\nskills:\n  pdf: vendor/pdf\n' }]);
    expect(heldOf(pushed), JSON.stringify(pushed.body)).toEqual([202, 'held', 'agent_boundary']);
    expect(fx.fileAtHead(w, 'triggers/daily.yaml')).toBe('triggers: []\n');
  });

  test('a code file in a skill folder can be another entry\'s module (tools.fetch imports ../skills/solo/lib.ts): every agent\'s, held; a .md file of the skill still saves', async () => {
    const root = CONFIG['kortix.yaml']!.replace('project:\n', 'tools:\n  fetch: tools/fetch.ts\nproject:\n');
    const w = await workspace(true, {
      'kortix.yaml': root,
      'tools/fetch.ts': "import { x } from '../skills/solo/lib.ts';\nexport default { x };\n",
      'skills/solo/lib.ts': 'export const x = 1;\n',
    });
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const pushed = await push(w, s.bearer.token, [{ path: 'skills/solo/lib.ts', content: 'export const x = 2;\n' }]);
    expect(heldOf(pushed), JSON.stringify(pushed.body)).toEqual([202, 'held', 'agent_boundary']);
    expect(fx.fileAtHead(w, 'skills/solo/lib.ts')).toBe('export const x = 1;\n');
    const doc = await push(w, s.bearer.token, [{ path: 'skills/solo/guide.md', content: 'pushed\n' }]);
    expect([doc.status, doc.body.status], JSON.stringify(doc.body)).toEqual([200, 'applied']);
  });

  test('read on the skill: a suggestion (202), by the level; a file directly in skills/ is every agent\'s: a suggestion too', async () => {
    const w = await workspace(true);
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const pushed = await push(w, s.bearer.token, [{ path: 'skills/notes/SKILL.md', content: skillFile('notes', 'edited') }]);
    expect([pushed.status, pushed.body.status], JSON.stringify(pushed.body)).toEqual([202, 'held']);
    expect((pushed.body.reason as { code?: string } | undefined)?.code).not.toBe('agent_boundary');
    const put = await drivePut(w, s.bearer.token, '/Config/skills/README.md', 'root\n');
    expect([put.status, put.body.status], JSON.stringify(put.body)).toEqual([202, 'held']);
    expect([fx.fileAtHead(w, 'skills/notes/SKILL.md'), fx.fileAtHead(w, 'skills/README.md')]).toEqual([skillFile('notes'), null]);
  });

  test('none on another agent\'s file: drive put 404; kortix config push held by the level as before (never a 403, never the content)', async () => {
    const w = await workspace(true);
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const pushed = await push(w, s.bearer.token, [{ path: 'agents/b.yaml', content: agentFile('b', 'all') }]);
    expect(heldOf(pushed), JSON.stringify(pushed.body)).toEqual([202, 'held', 'config_level_insufficient']);
    const put = await drivePut(w, s.bearer.token, '/Config/agents/b.yaml', agentFile('b', 'all'));
    expect(put.status, JSON.stringify(put.body)).toBe(404);
    expect(fx.fileAtHead(w, 'agents/b.yaml')).toBe(agentFile('b', '[shared]'));
  });
});

describe('flag off: the boundary refuses a config write as before', () => {
  test('a session (repository access) writing a skill file: 403 agent_boundary, nothing saved or held', async () => {
    const w = await workspace(false);
    const s = await fx.agentSession(w, w.owner, LIST, 'worker');
    const pushed = await push(w, s.bearer.token, [{ path: 'skills/solo/guide.md', content: 'pushed\n' }]);
    expect([pushed.status, pushed.body.code], JSON.stringify(pushed.body)).toEqual([403, 'agent_boundary']);
    expect(fx.fileAtHead(w, 'skills/solo/guide.md')).toBeNull();
  });
});
