/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): an agent's skills list with
 * `path_access` on (Drive-style Access Plan A7.5; owner decision M4, user
 * decision AD39).
 *
 * Write on an agent's file changes its skills list: the list is no
 * permission line (AD13 still asks manage for every other one). A change
 * that adds a skill to an agent's list also needs read on that skill, at
 * any level the writer has: a session gets its agent's own skills even where
 * the agent's read on them is none (AD31). Without that read the change is
 * held whole as a suggestion (`skill_not_readable`), and accepting it needs
 * the same read (`requires.reads`). Removing a skill needs write only. With
 * the flag off nothing changes.
 *
 * A split config (the root imports `agents/`) served from its config volume.
 * Skills: `triage`, `notes` (read by the writers below), `vault` (read by
 * none of them). Agents: `worker` (the sessions' agent), `alpha` (lists
 * `triage`), `beta` (no list). Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { heldChangeFixtures } = await import('./helpers/held-change-fixtures');
const { KORTIX_AGENTS_RULE_ENTRY } = await import('./helpers/agent-boundary-rule');
const { allowConfigGrants, personWithId, storeGrant } = await import('./helpers/path-access-fixtures');
const { and, eq } = await import('drizzle-orm');
const { changeRequests, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { upsertResourceGrant } = await import('../iam');
const { ensureProjectDrive } = await import('../drives/service');
const { app } = await import('../index');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');

const fake = fakePlatinum();
const fx = heldChangeFixtures(fake, { prefix: 'kortix-path-skills-' });
const saved = { localDev: process.env.KORTIX_LOCAL_DEV, configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-path-access-agent-skills');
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

const AGENT = 'project.agent.write';
const FILE = 'project.file.write';
const AUTOMERGE = 'project.config.automerge';
const GIT_READ = ['project.read', 'project.gitops.read'];
/** What every agent session reads with: the route asks `project.file.read`, the repository `project.gitops.read`. */
const AGENT_READS = ['project.file.read', 'project.gitops.read'];
/** A session's metadata in view mode (M1), as session create stores it in a seeded workspace: no repository, the view marker. */
const VIEW_SESSION = { repository_access: false, repository_access_view: true };

const ROOT = [
  'default_agent: worker',
  'imports:',
  '  - agents/',
  'skills:',
  '  triage: skills/triage',
  '  notes: skills/notes',
  '  vault: skills/vault',
  'connectors:',
  KORTIX_AGENTS_RULE_ENTRY,
  'project:',
  '  name: Synthetic',
  '',
].join('\n');
const skillMd = (name: string) => `---\nname: ${name}\ndescription: synthetic\n---\n\n# ${name}\n`;

/** One agent file; `skills`: its list as written (absent: no line); `extra`: more lines of its block. */
const agentFile = (name: string, skills?: string, extra = '') =>
  `agents:\n  ${name}:\n    description: Synthetic.\n    tools: "*"\n    kortix_permissions: []\n    connectors: []\n    secrets: []\n${skills === undefined ? '' : `    skills: ${skills}\n`}${extra}`;

const CONFIG: Record<string, string> = {
  'kortix.yaml': ROOT,
  'agents/worker.yaml': agentFile('worker').replace('kortix_permissions: []', `kortix_permissions: [${AGENT}, ${FILE}]`),
  'agents/alpha.yaml': agentFile('alpha', '[triage]'),
  'agents/beta.yaml': agentFile('beta'),
  'skills/triage/SKILL.md': skillMd('triage'),
  'skills/notes/SKILL.md': skillMd('notes'),
  'skills/vault/SKILL.md': skillMd('vault'),
};

/** A workspace with `CONFIG` on git and on its volume, automerge on; `path_access` on unless `off`; `seeded`: the seed marker (A2.3, grants only). */
async function workspace(state: 'on' | 'off' | 'seeded' = 'on', files: Record<string, string> = CONFIG): Promise<Workspace> {
  const w = await fx.workspace('on', { main: files, volume: files });
  const experimental = { config_volume: true, change_request_automerge: true, ...(state === 'off' ? {} : { path_access: true }) };
  const seed = state === 'seeded' ? { path_access_seed: { version: 'synthetic', at: new Date().toISOString() } } : {};
  await db.update(projects).set({ metadata: { experimental, ...seed } }).where(eq(projects.projectId, w.projectId));
  return w;
}

/** A person with `project.read` (and the git read), write on `/Config/agents/alpha.yaml` and read on `/Config/skills/triage` and `/Config/skills/notes` by config grants. */
async function alphaWriter(w: Workspace, label: string) {
  const p = await personWithId(w, { actions: GIT_READ }, label);
  await storeGrant(w, 'config', '/Config/agents/alpha.yaml', { type: 'user', id: p.userId }, 'write');
  for (const skill of ['triage', 'notes']) await storeGrant(w, 'config', `/Config/skills/${skill}`, { type: 'user', id: p.userId }, 'read');
  return p;
}

/** Person `userId` uses agent `alpha` (members use no agent by default): its page and a suggestion that writes it are theirs to read. */
async function usesAlpha(w: Workspace, userId: string) {
  await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'alpha', principalType: 'member', principalId: userId, grantedBy: w.owner });
  clearAuthorizeCaches();
}

/** `POST /config/changes` as `token`, on the head. */
async function change(w: Workspace, token: string, files: Record<string, string>) {
  return call({ ...w, token }, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
    base: fx.headOf(w),
    message: 'synthetic: a skills change',
    files: Object.entries(files).map(([path, content]) => ({ path, content })),
    removes: [],
  });
}

/** The agent page's skill toggle as `token`: `GET /agents/alpha/config`, then `PUT` of the whole block it read with `skills`. */
async function agentPage(w: Workspace, token: string, skills: string[]) {
  const read = await call({ ...w, token }, 'GET', `/v1/projects/${w.projectId}/agents/alpha/config`);
  expect(read.status).toBe(200);
  return call({ ...w, token }, 'PUT', `/v1/projects/${w.projectId}/agents/alpha/config`, { ...(read.body.block as Record<string, unknown>), skills });
}

/** A Files save of tree path `/Config/agents/<name>.yaml` as `token` (`PUT /drives/:id/files/content`): status and JSON body. */
async function filesPut(w: Workspace, token: string, name: string, text: string) {
  const drive = await ensureProjectDrive(w.accountId, w.projectId);
  const res = await app.request(`/v1/drives/${drive.driveId}/files/content?path=${encodeURIComponent(`/Config/agents/${name}.yaml`)}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}` },
    body: text,
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** The held change request a 202 names, and its stored record. */
async function heldRecord(w: Workspace, body: Record<string, unknown>) {
  const crId = (body.change_request as { cr_id: string }).cr_id;
  const [cr] = await db.select().from(changeRequests).where(and(eq(changeRequests.projectId, w.projectId), eq(changeRequests.crId, crId)));
  const record = (cr!.metadata as { held_change?: { reason?: string; detail?: string; requires?: Record<string, unknown> } }).held_change!;
  return { cr: cr!, record };
}

const reasonOf = (body: Record<string, unknown>) => body.reason as { code: string; text: string };

describe('A7.5 (M4 + AD39): write changes an agent\'s skills list; adding a skill needs read on it', () => {
  test('a writer of the file adds a skill they read: 200; one they do not read: 202 skill_not_readable naming it, read stored for the accepter; a removal: 200', async () => {
    const w = await workspace();
    const writer = await alphaWriter(w, 'skillwriter');
    const added = await change(w, writer.bearer, { 'agents/alpha.yaml': agentFile('alpha', '[triage, notes]') });
    expect([added.status, added.body.status]).toEqual([200, 'applied']);
    expect(fx.fileAtHead(w, 'agents/alpha.yaml')).toContain('skills: [triage, notes]');

    const head = fx.headOf(w);
    const vault = await change(w, writer.bearer, { 'agents/alpha.yaml': agentFile('alpha', '[triage, notes, vault]') });
    expect(vault.status).toBe(202);
    expect(reasonOf(vault.body).code).toBe('skill_not_readable');
    expect(reasonOf(vault.body).text).toBe(
      'Saving this change needs read on /Config/skills/vault. Its author has no access there. The change adds skill "vault" to agent "alpha".',
    );
    expect(fx.headOf(w)).toBe(head);
    const { cr, record } = await heldRecord(w, vault.body);
    expect([cr.headRef, cr.createdBy, record.reason]).toEqual(['held:person', writer.userId, 'skill_not_readable']);
    expect(record.requires).toEqual({ paths: [{ tree: '/Config/agents/alpha.yaml', need: 'write' }], actions: [], agents: ['alpha'], skills: [], reads: ['/Config/skills/vault'] });

    // Removing a skill needs write only: another writer of the file, who reads no skill at all.
    const remover = await personWithId(w, { actions: GIT_READ }, 'skillremover');
    await storeGrant(w, 'config', '/Config/agents/alpha.yaml', { type: 'user', id: remover.userId }, 'write');
    const removed = await change(w, remover.bearer, { 'agents/alpha.yaml': agentFile('alpha', '[notes]') });
    expect([removed.status, removed.body.status]).toEqual([200, 'applied']);
    expect(fx.fileAtHead(w, 'agents/alpha.yaml')).toContain('skills: [notes]');
  });

  test('the skills list with another permission line: 202 for manage (AD13); a list of every skill: 202 on the first skill the writer does not read', async () => {
    const w = await workspace();
    const writer = await alphaWriter(w, 'lineswriter');
    const lines = await change(w, writer.bearer, { 'agents/alpha.yaml': agentFile('alpha', '[triage, notes]').replace('secrets: []', 'secrets: [ALPHA_KEY]') });
    expect(lines.status).toBe(202);
    expect(reasonOf(lines.body)).toMatchObject({ code: 'config_level_insufficient' });
    expect(reasonOf(lines.body).text).toContain('needs manage on /Config/agents/alpha.yaml. Its author has write there.');

    const every = await personWithId(w, { actions: GIT_READ }, 'everywriter');
    await storeGrant(w, 'config', '/Config/agents/alpha.yaml', { type: 'user', id: every.userId }, 'write');
    for (const skill of ['triage', 'notes', 'vault']) await storeGrant(w, 'config', `/Config/skills/${skill}`, { type: 'user', id: every.userId }, 'read');
    // Read on each registered skill is not read on /Config/skills: `*` gives the agent the skills registered later too.
    const star = await change(w, every.bearer, { 'agents/alpha.yaml': agentFile('alpha', '"*"') });
    expect(star.status).toBe(202);
    expect(reasonOf(star.body)).toMatchObject({ code: 'skill_not_readable' });
    expect(reasonOf(star.body).text).toContain('needs read on /Config/skills. Its author has no access there. The change gives agent "alpha" every skill');
    expect((await heldRecord(w, star.body)).record.requires?.reads).toEqual(['/Config/skills', '/Config/skills/notes', '/Config/skills/vault']);
    // Read on /Config/skills itself: saved.
    const reader = await personWithId(w, { actions: GIT_READ }, 'skillsreader');
    await storeGrant(w, 'config', '/Config/agents/alpha.yaml', { type: 'user', id: reader.userId }, 'write');
    await storeGrant(w, 'config', '/Config/skills', { type: 'user', id: reader.userId }, 'read');
    const saved = await change(w, reader.bearer, { 'agents/alpha.yaml': agentFile('alpha', '"*"') });
    expect([saved.status, saved.body.status]).toEqual([200, 'applied']);
  });

  test('the agent page (PUT /agents/:name/config): a writer adds a skill they read: 200, one they do not: 202; a manager who does not read it: 202 too', async () => {
    const w = await workspace();
    const writer = await alphaWriter(w, 'pagewriter');
    await usesAlpha(w, writer.userId);
    const added = await agentPage(w, writer.bearer, ['triage', 'notes']);
    expect(added.status).toBe(200);
    expect(fx.fileAtHead(w, 'agents/alpha.yaml')).toContain('notes');
    const vault = await agentPage(w, writer.bearer, ['triage', 'notes', 'vault']);
    expect(vault.status).toBe(202);
    expect(vault.body).toMatchObject({ held: true });
    expect((await heldRecord(w, vault.body)).record.reason).toBe('skill_not_readable');
    expect(fx.fileAtHead(w, 'agents/alpha.yaml')).not.toContain('vault');
    // Manage on the file (project.agent.write) does not read a skill: the read check holds at any level.
    const manager = await personWithId(w, { actions: [...GIT_READ, AGENT] }, 'pagemanager');
    await usesAlpha(w, manager.userId);
    const held = await agentPage(w, manager.bearer, ['triage', 'notes', 'vault']);
    expect(held.status).toBe(202);
    expect((await heldRecord(w, held.body)).record.reason).toBe('skill_not_readable');
  });

  test("a file inside a skill folder the skill's own rule closes to them, as the agent's prompt, tool or command: 202 skill_not_readable; of an open skill, saved", async () => {
    const w = await workspace();
    // Reads the config by role, with no share of `/Config/skills`.
    const writer = await personWithId(w, { actions: [...GIT_READ, 'project.file.read'] }, 'insidewriter');
    const other = await personWithId(w, { actions: GIT_READ }, 'skillholder');
    await storeGrant(w, 'config', '/Config/agents/alpha.yaml', { type: 'user', id: writer.userId }, 'manage');
    // The skill is restricted to somebody else: its folder is closed to the writer.
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'skill', resourceId: 'vault', principalType: 'member', principalId: other.userId, grantedBy: w.owner });
    clearAuthorizeCaches();
    const prompted = (skill: string) => change(w, writer.bearer, { 'agents/alpha.yaml': agentFile('alpha', '[triage]', `    prompt_file: skills/${skill}/SKILL.md\n`) });
    expect((await prompted('notes')).status).toBe(200);
    const closed = await prompted('vault');
    expect([closed.status, reasonOf(closed.body)?.code]).toEqual([202, 'skill_not_readable']);
    expect(fx.fileAtHead(w, 'agents/alpha.yaml')).not.toContain('vault');
  });

  test("a skill in a folder below another (`skills/team/review`, id `team/review`) that its own rule closes to them: 202 skill_not_readable, for the skill and for a file in it; one beside it, saved", async () => {
    const nested = {
      'kortix.yaml': ROOT.replace('connectors:', '  review: skills/team/review\n  plan: skills/team/plan\nconnectors:'),
      'skills/team/review/SKILL.md': skillMd('review'),
      'skills/team/plan/SKILL.md': skillMd('plan'),
    };
    const w = await workspace('on', { ...CONFIG, ...nested });
    const other = await personWithId(w, { actions: GIT_READ }, 'reviewholder');
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'skill', resourceId: 'team/review', principalType: 'member', principalId: other.userId, grantedBy: w.owner });
    const prompt = (skill: string) => agentFile('alpha', '[triage]', `    prompt_file: skills/team/${skill}/SKILL.md\n`);
    for (const [file, status] of [[agentFile('alpha', '[triage, plan]'), 200], [prompt('plan'), 200], [agentFile('alpha', '[triage, review]'), 202], [prompt('review'), 202]] as const) {
      // A person's next save joins their open suggestion: each case has its own person.
      const writer = await personWithId(w, { actions: [...GIT_READ, 'project.file.read'] }, 'nestedwriter');
      await storeGrant(w, 'config', '/Config/agents/alpha.yaml', { type: 'user', id: writer.userId }, 'manage');
      clearAuthorizeCaches();
      const r = await change(w, writer.bearer, { 'agents/alpha.yaml': file });
      expect([file, r.status, reasonOf(r.body)?.code ?? 'saved']).toEqual([file, status, status === 202 ? 'skill_not_readable' : 'saved']);
    }
    expect(fx.fileAtHead(w, 'agents/alpha.yaml')).not.toContain('review');
  });

  test('the Files tree (PUT /drives/:id/files/content of /Config/agents/alpha.yaml): the same decision', async () => {
    const w = await workspace();
    const writer = await alphaWriter(w, 'fileswriter');
    expect((await filesPut(w, writer.bearer, 'alpha', agentFile('alpha', '[triage, notes]'))).status).toBe(200);
    expect(fx.fileAtHead(w, 'agents/alpha.yaml')).toContain('skills: [triage, notes]');
    const held = await filesPut(w, writer.bearer, 'alpha', agentFile('alpha', '[triage, notes, vault]'));
    expect(held.status).toBe(202);
    expect(held.body).toMatchObject({ held: true, reason: { code: 'skill_not_readable' } });
    expect(fx.fileAtHead(w, 'agents/alpha.yaml')).not.toContain('vault');
  });

  test('agent X with write on agent B (AD20 unchanged): adds a skill X reads: 200; one X does not read: 202 on its session', async () => {
    const w = await workspace('seeded');
    // Seeded: the agent's config grants decide its paths, not its list (A2.3).
    const worker = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' });
    await storeGrant(w, 'config', '/Config/agents/beta.yaml', { type: 'service_account', id: worker }, 'write');
    await storeGrant(w, 'config', '/Config/skills/triage', { type: 'service_account', id: worker }, 'read');
    const session = async () => fx.agentSession(w, w.owner, [...AGENT_READS, AGENT, FILE, AUTOMERGE], 'worker', VIEW_SESSION);
    const saved = await change(w, (await session()).bearer.token, { 'agents/beta.yaml': agentFile('beta', '[triage]') });
    expect([saved.status, saved.body.status]).toEqual([200, 'applied']);
    const s = await session();
    const held = await change(w, s.bearer.token, { 'agents/beta.yaml': agentFile('beta', '[triage, vault]') });
    expect(held.status).toBe(202);
    expect(reasonOf(held.body)).toMatchObject({ code: 'skill_not_readable' });
    expect(reasonOf(held.body).text).toContain('adds skill "vault" to agent "beta"');
    expect((await heldRecord(w, held.body)).cr.headRef).toBe(`held:${s.sessionId}`);
    expect(fx.fileAtHead(w, 'agents/beta.yaml')).toContain('skills: [triage]\n');
  });

  test('accepting the suggestion needs read on the skill it adds: a manager without it: 403 skill_not_readable; a writer of the file who does not read it: 404; one who reads it: 200', async () => {
    const w = await workspace();
    const writer = await alphaWriter(w, 'suggester');
    const held = await change(w, writer.bearer, { 'agents/alpha.yaml': agentFile('alpha', '[triage, vault]') });
    expect(held.status).toBe(202);
    const { cr } = await heldRecord(w, held.body);
    // With path_access on, an accept names the revision it read (here 1).
    const merge = (token: string) => call({ ...w, token }, 'POST', `/v1/projects/${w.projectId}/change-requests/${cr.crId}/merge`, { expected_revision: 1 });

    const manager = await personWithId(w, { actions: [...GIT_READ, AGENT, 'project.members.manage'] }, 'manager');
    await usesAlpha(w, manager.userId);
    const refused = await merge(manager.bearer);
    expect([refused.status, refused.body.code, refused.body.action]).toEqual([403, 'skill_not_readable', 'project.file.read']);
    expect(refused.body.message).toBe(
      'Accepting this suggestion needs read on /Config/skills/vault. You have no access there. It adds that skill to an agent.',
    );
    // A person who uses alpha and could accept its file, but does not read the skill, does not see the suggestion.
    const agentWriter = await personWithId(w, { actions: [...GIT_READ, AGENT] }, 'agentwriter');
    await usesAlpha(w, agentWriter.userId);
    expect((await merge(agentWriter.bearer)).status).toBe(404);
    expect(fx.fileAtHead(w, 'agents/alpha.yaml')).not.toContain('vault');

    const accepter = await personWithId(w, { actions: [...GIT_READ, AGENT, 'project.file.read'] }, 'accepter');
    await usesAlpha(w, accepter.userId);
    const merged = await merge(accepter.bearer);
    expect(merged.status).toBe(200);
    expect(fx.fileAtHead(w, 'agents/alpha.yaml')).toContain('skills: [triage, vault]');
  });
});

describe('A8.3 (security review 4 and 6): the same read for every file a change gives an agent', () => {
  const PRIVATE: Record<string, string> = {
    'private/plan.md': 'A synthetic plan.\n',
    'private/triage/SKILL.md': skillMd('triage'),
    'tools/ledger.ts': 'export default {};\n',
    'commands/report.md': 'A synthetic report.\n',
    'kortix.yaml': ROOT.replace('connectors:', 'tools:\n  ledger: tools/ledger.ts\ncommands:\n  report:\n    prompt_file: commands/report.md\nconnectors:'),
    'agents/alpha.yaml': agentFile('alpha', '[triage]').replace('tools: "*"', 'tools: [bash]'),
  };
  /** The workspace with the files above: `/Config` is read by no one below. */
  const withPrivate = () => workspace('on', { ...CONFIG, ...PRIVATE });
  const alpha = (extra: string, tools = '[bash]') => agentFile('alpha', '[triage]', extra).replace('tools: "*"', `tools: ${tools}`);

  test('a manager of the agent who does not read the file: 202 for a prompt file, a tool and a command, read stored for the accepter; with read on it, or their own new file: 200', async () => {
    const w = await withPrivate();
    const aManager = () => personWithId(w, { actions: [...GIT_READ, AGENT] }, 'filemanager');
    const cases: Array<[string, string, string]> = [
      [alpha('    prompt_file: private/plan.md\n'), '/Config/private/plan.md', 'The change makes it the prompt of agent "alpha".'],
      [alpha('', '[bash, ledger]'), '/Config/tools/ledger.ts', 'The change gives it to agent "alpha" as tool "ledger".'],
      [alpha('    commands: [report]\n'), '/Config/commands/report.md', 'The change gives it to agent "alpha" as command "report".'],
    ];
    const head = fx.headOf(w);
    for (const [file, tree, why] of cases) {
      // A person's next save joins their open suggestion: each case has its own person.
      const held = await change(w, (await aManager()).bearer, { 'agents/alpha.yaml': file });
      expect([tree, held.status, reasonOf(held.body)?.code]).toEqual([tree, 202, 'skill_not_readable']);
      expect(reasonOf(held.body).text).toBe(`Saving this change needs read on ${tree}. Its author has no access there. ${why}`);
      expect((await heldRecord(w, held.body)).record.requires?.reads).toContain(tree);
    }
    expect(fx.headOf(w)).toBe(head);

    const manager = await aManager();
    const own = await change(w, manager.bearer, { 'agents/alpha.yaml': alpha('    prompt_file: agents/alpha.md\n'), 'agents/alpha.md': 'Synthetic.\n' });
    expect([own.status, own.body.status]).toEqual([200, 'applied']);
    await storeGrant(w, 'config', '/Config/private', { type: 'user', id: manager.userId }, 'read');
    const saved = await change(w, manager.bearer, { 'agents/alpha.yaml': alpha('    prompt_file: private/plan.md\n') });
    expect([saved.status, saved.body.status]).toEqual([200, 'applied']);
  });

  test('a person who may register skills points a listed one at a folder they do not read: 202; with read on it: 200', async () => {
    const w = await withPrivate();
    /** A person who may register skills, and reads `trees` of the config. */
    const aRegistrar = async (...trees: string[]) => {
      const person = await personWithId(w, { actions: [...GIT_READ, 'project.skill.write'] }, 'registrar');
      for (const tree of trees) await storeGrant(w, 'config', tree, { type: 'user', id: person.userId }, 'read');
      return person.bearer;
    };
    const pointed = { 'kortix.yaml': PRIVATE['kortix.yaml']!.replace('triage: skills/triage', 'triage: private/triage') };
    const held = await change(w, await aRegistrar('/Config/kortix.yaml'), pointed);
    expect([held.status, reasonOf(held.body)?.code]).toEqual([202, 'skill_not_readable']);
    expect(reasonOf(held.body).text).toBe('Saving this change needs read on /Config/private/triage. Its author has no access there. The change adds skill "triage" to agent "alpha".');
    const saved = await change(w, await aRegistrar('/Config/kortix.yaml', '/Config/private/triage'), pointed);
    expect([saved.status, saved.body.status]).toEqual([200, 'applied']);
  });
});

describe('A8.3 (security review 9): a file belongs to the skill and the agent that declare it, wherever it is', () => {
  /** Reads the config by role, and manages agent `alpha`. Skill `pdf` and agent `reviewer_v2` are restricted to somebody else. */
  async function closedWorld(extra: Record<string, string> = {}) {
    const w = await workspace('on', {
      ...CONFIG,
      'kortix.yaml': ROOT.replace('connectors:', '  pdf: vendor/pdf\n  open: vendor/open\nconnectors:'),
      'vendor/pdf/SKILL.md': skillMd('pdf'),
      'vendor/pdf/guide.md': 'A synthetic guide.\n',
      'vendor/open/SKILL.md': skillMd('open'),
      'agents/reviewer_v2.yaml': agentFile('reviewer_v2', '[triage]', '    prompt_file: agents/reviewer.v2.md\n'),
      'agents/reviewer.v2.md': 'A synthetic prompt.\n',
      'agents/reviewer.yaml': agentFile('reviewer', '[triage]'),
      ...extra,
    });
    const other = await personWithId(w, { actions: GIT_READ }, 'holder');
    const restrict = (resourceType: 'agent' | 'skill', resourceId: string, userId: string) =>
      upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType, resourceId, principalType: 'member', principalId: userId, grantedBy: w.owner });
    await restrict('skill', 'pdf', other.userId);
    await restrict('agent', 'reviewer_v2', other.userId);
    /** A new person each time: a person's next save joins their open suggestion. */
    const aWriter = async (...actions: string[]) => {
      const writer = await personWithId(w, { actions: [...GIT_READ, 'project.file.read', ...actions] }, 'ownerwriter');
      await storeGrant(w, 'config', '/Config/agents/alpha.yaml', { type: 'user', id: writer.userId }, 'manage');
      await restrict('agent', 'reviewer', writer.userId);
      clearAuthorizeCaches();
      return writer;
    };
    return { w, aWriter };
  }
  const prompted = (file: string) => ({ 'agents/alpha.yaml': agentFile('alpha', '[triage]', `    prompt_file: ${file}\n`) });

  test("a file of a closed skill registered outside `skills/`, and a closed agent's prompt, as another agent's prompt: 202 skill_not_readable, naming the file and not its owner; of an open one, saved", async () => {
    const { w, aWriter } = await closedWorld();
    for (const [file, tree, owner, reads] of [
      ['vendor/pdf/SKILL.md', '/Config/vendor/pdf/SKILL.md', '/Config/skills/pdf', ['/Config/skills/pdf', '/Config/vendor/pdf/SKILL.md']],
      ['vendor/pdf/guide.md', '/Config/vendor/pdf/guide.md', '/Config/skills/pdf', ['/Config/skills/pdf', '/Config/vendor/pdf/guide.md']],
      ['agents/reviewer.v2.md', '/Config/agents/reviewer.yaml', 'reviewer_v2', ['/Config/agents/reviewer.yaml', '/Config/agents/reviewer_v2.yaml']],
    ] as const) {
      const held = await change(w, (await aWriter()).bearer, prompted(file));
      expect([file, held.status, reasonOf(held.body)?.code]).toEqual([file, 202, 'skill_not_readable']);
      expect(reasonOf(held.body).text).toContain(`needs read on ${tree}. Its author has no access there.`);
      expect(reasonOf(held.body).text).not.toContain(owner);
      // The person who accepts it reads the owner too.
      expect((await heldRecord(w, held.body)).record.requires?.reads).toEqual([...reads]);
    }
    expect((await change(w, (await aWriter()).bearer, prompted('vendor/open/SKILL.md'))).status).toBe(200);
  });

  test('an extension whose folder holds a closed skill: 202 skill_not_readable', async () => {
    const packed = ROOT.replace('connectors:', '  inner: extensions/packed/inner\nextensions:\n  packed: { pi: { source: extensions/packed } }\nconnectors:');
    const { w, aWriter } = await closedWorld({ 'kortix.yaml': packed, 'extensions/packed/index.ts': 'export default () => {};\n', 'extensions/packed/package.json': '{"name":"packed","pi":{"extensions":["./index.ts"]}}\n', 'extensions/packed/inner/SKILL.md': skillMd('inner') });
    const other = await personWithId(w, { actions: GIT_READ }, 'innerholder');
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'skill', resourceId: 'inner', principalType: 'member', principalId: other.userId, grantedBy: w.owner });
    const held = await change(w, (await aWriter()).bearer, { 'agents/alpha.yaml': agentFile('alpha', '[triage]', '    extensions: [packed]\n') });
    expect([held.status, reasonOf(held.body)?.code]).toEqual([202, 'skill_not_readable']);
  });

  test('a change that takes a closed skill out of the registry, renames it or points it elsewhere, its files kept: 403, nothing saved, the skill not named; an open one, saved', async () => {
    const { w, aWriter } = await closedWorld();
    const writer = await aWriter('project.skill.write', AGENT, FILE);
    const head = fx.headOf(w);
    const root = fx.fileAtHead(w, 'kortix.yaml')!;
    for (const pdf of ['', '  document: vendor/pdf\n', '  pdf: vendor/open\n']) {
      const refused = await change(w, writer.bearer, { 'kortix.yaml': root.replace('  pdf: vendor/pdf\n', pdf) });
      expect([pdf, refused.status, refused.body.code]).toEqual([pdf, 403, 'config_level_insufficient']);
      expect(JSON.stringify(refused.body)).not.toContain('pdf');
    }
    expect(fx.headOf(w)).toBe(head);
    expect((await change(w, writer.bearer, { 'kortix.yaml': root.replace('  open: vendor/open\n', '') })).status).toBe(200);
  });
});

describe('path_access off: the skills list saves as today', () => {
  test('the agent page: a person with project.agent.write and no file read adds a skill: 200, no hold, no read check', async () => {
    const w = await workspace('off');
    const manager = await personWithId(w, { actions: ['project.read', AGENT] }, 'offmanager');
    await usesAlpha(w, manager.userId);
    const saved = await agentPage(w, manager.bearer, ['triage', 'vault']);
    expect(saved.status).toBe(200);
    expect(saved.body).not.toHaveProperty('held');
    expect(fx.fileAtHead(w, 'agents/alpha.yaml')).toContain('vault');
    // A person who reads the agent but may not write agents: refused as today.
    const reader = await personWithId(w, { actions: ['project.read'] }, 'offreader');
    await usesAlpha(w, reader.userId);
    expect((await agentPage(w, reader.bearer, ['triage'])).status).toBe(403);
  });
});
