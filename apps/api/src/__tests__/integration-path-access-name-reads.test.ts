/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * the reads by agent or skill name with `path_access` on (Drive-style Access
 * Plan A8.3, finding 2 of the security review).
 *
 * A person may run an agent whose file nobody shared with them: they read
 * its file through it, at read (AD83, which replaces AD55 for a person), and
 * nothing else of the config it does not read.
 *
 * - A workspace that started closed: RUNNER (reads files by role, may run
 *   `reader`, no share) gets `reader` in `GET detail` with its path and scope,
 *   no skill, command or tool of the workspace, and no manifest;
 *   `GET …/agents/reader/config` and `/capabilities` answer 200 at read; the
 *   connector access views list it. An agent they may not run answers 404, as
 *   before. A share of the agent's file opens that agent, a share of
 *   `/Config/skills/<name>` that skill, a share of `/Config` the manifest, the
 *   commands and the tools. A skill folder they may use but do not read
 *   answers 403 `list_only`: everyone lists `/Config` (AD82).
 *   What the server derives from the merged manifest follows the same levels
 *   (AD66): its issues, a broken import's text and the default agent's name.
 *   The grant picker and the secrets list say nothing of what such an agent
 *   is given, and no connector view names its own rule set (AD64).
 * - A workspace switched on later keeps what its roles read: the same person
 *   reads the manifest, the skills and the agent's configuration.
 * - An agent's session reads what its own agent can do and, without the edit
 *   right on agents, not what another can (AD56).
 * - A manager whose general access on `/Config/agents` a person lowered sees their
 *   real level on the agent page, not manage (finding 12).
 * - Flag off: the answers are the ones before.
 *
 * Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { LISTS, agentFile, pathAccessSeedWorld } = await import('./helpers/path-access-seed-world');
const { call } = await import('./helpers/config-volume-write-refusal');
const { personWithId, storeGrant } = await import('./helpers/path-access-fixtures');
const { loadConfigPrincipal, setConfigGrant } = await import('../iam/path-access');
const { KORTIX_AGENTS_RULE_ENTRY } = await import('./helpers/agent-boundary-rule');
const { upsertResourceGrant } = await import('../iam');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const { loadProjectRow } = await import('../projects/surface');
const { ensureProjectDrive } = await import('../drives/service');
const { seedPathAccess } = await import('../projects/path-access-seed');
const { readableSync } = await import('../connectors/readable-sync');
const { syncProjectConnectors } = await import('../connectors/sync');
const { actorForUser, tokenCredential } = await import('../iam/actor');
const { createAccountToken } = await import('../repositories/account-tokens');
const { eq, sql } = await import('drizzle-orm');
const { configVolumes, connectorProjectPolicies, projectSessions, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');

const world = pathAccessSeedWorld('kortix-name-reads-');
const { fx, workspaceAt } = world;

beforeAll(() => world.setup('integration-path-access-name-reads'));
afterAll(() => world.teardown());

const CRM = 'synthetic-crm';
const skillMd = (name: string) => `---\nname: ${name}\ndescription: Synthetic ${name}.\n---\n\n# ${name}\n`;
const FILES: Record<string, string> = {
  'kortix.yaml': [
    'default_agent: reader',
    'imports:',
    '  - agents/',
    'skills:',
    '  triage: skills/triage',
    '  vault: skills/vault',
    'tools:',
    '  ledger: tools/ledger.ts',
    'commands:',
    '  report:',
    '    description: Synthetic report.',
    '    prompt_file: commands/report.md',
    'connectors:',
    `  - slug: ${CRM}`,
    '    provider: mcp',
    '    url: http://127.0.0.1:9/mcp',
    KORTIX_AGENTS_RULE_ENTRY,
    '',
  ].join('\n'),
  'agents/reader.yaml': agentFile('reader', LISTS.reader!, 'Reads things.').replace('connectors: []', `connectors: [${CRM}]`),
  'agents/drafter.yaml': agentFile('drafter', LISTS.drafter!, 'Drafts things.'),
  'skills/triage/SKILL.md': skillMd('triage'),
  'skills/vault/SKILL.md': skillMd('vault'),
  'tools/ledger.ts': 'export default {};\n',
  'commands/report.md': 'Write the report.\n',
};

/** What RUNNER's role holds: every read of the workspace, and the connector views. */
const READS = ['project.read', 'project.file.read', 'project.agent.read', 'project.skill.read', 'project.command.read', 'project.session.start', 'project.session.read', 'project.connector.write'];

/** `w` with RUNNER, who may run `reader` and not `drafter` (each names an allowed person, so IAM closes it to the others). */
async function withRunner(w: Workspace) {
  const runner = await personWithId(w, { actions: READS }, 'runner');
  const other = await personWithId(w, { actions: READS }, 'other');
  for (const [agent, userId] of [['reader', runner.userId], ['drafter', other.userId]] as const) {
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: agent, principalType: 'member', principalId: userId, grantedBy: w.owner });
  }
  clearAuthorizeCaches();
  return { w, runner, as: fx.as(w, runner.bearer) };
}

/** A workspace created with `path_access` on: seeded with no general access (AD55), as `startPathAccess` seeds it. */
async function closedWorkspace(files = FILES) {
  const w = await workspaceAt('unseeded', files);
  await seedPathAccess((await loadProjectRow(w.projectId))!, { general: 'none' });
  clearAuthorizeCaches();
  return withRunner(w);
}

const base = (w: Workspace) => `/v1/projects/${w.projectId}`;
const get = (as: Workspace, path: string) => call(as, 'GET', `${base(as)}${path}`);
/** A connector access view. */
const access = (as: Workspace, path: string) => call(as, 'GET', `/v1/connectors/projects/${as.projectId}${path}`);
/** The parts of `GET detail` a share decides. */
async function detail(as: Workspace) {
  const r = await get(as, '/detail');
  expect(r.status).toBe(200);
  const config = r.body.config as {
    agents: Array<Record<string, unknown>>;
    skills: Array<{ name: string }>;
    commands: Array<{ name: string }>;
    manifest_raw: string | null;
    manifest_health: { state: string; errors: number; warnings: number; issues: Array<{ path: string; message: string }> };
    default_agent: string | null;
  };
  return {
    config,
    agent: (name: string) => config.agents.find((a) => a.name === name),
    own: {
      agents: config.agents.map((a) => a.name).sort(),
      skills: config.skills.map((s) => s.name).filter((name) => ['triage', 'vault'].includes(name)).sort(),
      commands: config.commands.map((command) => command.name),
      manifest: config.manifest_raw !== null,
    },
  };
}
const catalogOf = (r: { body: Record<string, unknown> }) => {
  const own = (key: string) => (r.body[key] as Array<{ id: string; group: string }>).filter((entry) => entry.group === 'project').map((entry) => entry.id);
  return { skills: own('skills'), tools: own('tools') };
};

describe('a workspace that started closed (AD55)', () => {
  test('RUNNER reads the file of the agent they may run, at read (AD83); the manifest, the skills, the commands and the tools stay closed', async () => {
    const { w, as } = await closedWorkspace();
    const seen = await detail(as);
    expect(seen.own).toEqual({ agents: ['reader'], skills: [], commands: [], manifest: false });
    expect(seen.agent('reader')).toMatchObject({ name: 'reader', description: 'Reads things.', path: 'agents/reader.yaml#agents.reader' });
    expect(seen.agent('reader')).toHaveProperty('scope');
    expect(seen.config.manifest_health.state).toBe('restricted');
    // The default agent is one they may run: the composer starts it.
    expect(seen.config.default_agent).toBe('reader');
    // Kortix's own skills are no file of the workspace.
    expect(seen.config.skills.length).toBeGreaterThan(0);

    const config = await get(as, '/agents/reader/config');
    expect([config.status, (config.body.access as { level: string }).level]).toEqual([200, 'read']);
    expect((await get(as, '/agents/reader/capabilities')).status).toBe(200);
    // One they may not run: no word that it exists.
    for (const path of ['/agents/drafter/config', '/agents/drafter/capabilities']) {
      const r = await get(as, path);
      expect([path, r.status, r.body.code]).toEqual([path, 404, 'agent_not_found']);
      expect(String(r.body.error)).toContain('Declared agents: reader.');
    }
    expect(catalogOf(await get(as, '/capabilities'))).toEqual({ skills: [], tools: [] });
    // The owner reads all of it.
    const owner = await detail(w);
    expect(owner.own).toEqual({ agents: ['drafter', 'reader'], skills: ['triage', 'vault'], commands: ['report'], manifest: true });
    expect(owner.agent('reader')).toHaveProperty('scope');
    expect(catalogOf(await get(w, '/capabilities'))).toEqual({ skills: ['triage', 'vault'], tools: ['ledger'] });
  });

  test("a config path shared with an agent: RUNNER reads it through the agent only while the agent's own rules read files (AD77, AD83)", async () => {
    const shareTriage = async (w: Workspace) => {
      const id = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'reader' });
      await storeGrant(w, 'config', '/Config/skills/triage', { type: 'service_account', id }, 'read');
      clearAuthorizeCaches();
    };
    const read = async (as: Workspace, path: string) => {
      const r = await get(as, `/files/content?path=${path}`);
      return [r.status, r.body.code];
    };
    // `reader`'s rules leave project.file.read out (LISTS.reader): the share gives the agent nothing outside
    // /Config/agents, so it gives RUNNER nothing either. The agent's own file stays theirs.
    const closed = await closedWorkspace();
    await shareTriage(closed.w);
    expect(await read(closed.as, 'skills/triage/SKILL.md')).toEqual([403, 'list_only']);
    expect((await read(closed.as, 'agents/reader.yaml'))[0]).toBe(200);
    // The same share, to a `reader` whose rules read files: RUNNER reads the skill, at read.
    const reads = { ...FILES, 'agents/reader.yaml': FILES['agents/reader.yaml']!.replace('[project.read]', '[project.read, project.file.read]') };
    expect(reads['agents/reader.yaml']).toContain('project.file.read');
    const open = await closedWorkspace(reads);
    await shareTriage(open.w);
    expect((await read(open.as, 'skills/triage/SKILL.md'))[0]).toBe(200);
  });

  test("a borrowed session (My Kortix) where AD83, AD82 and AD85 meet: no read passes through an agent to it, it answers list_only by name, and once another person reaches it only the workspace's list rows show", async () => {
    const reads = { ...FILES, 'agents/reader.yaml': FILES['agents/reader.yaml']!.replace('[project.read]', '[project.read, project.file.read]') };
    const { w } = await closedWorkspace(reads);
    const ROLE = ['project.read', 'project.agent.read', 'project.session.start', 'project.session.read'];
    // A member whose role reads no files and who may run `reader`, an agent that reads files and holds a share of `triage`.
    const member = await personWithId(w, { actions: ROLE }, 'member');
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'reader', principalType: 'member', principalId: member.userId, grantedBy: w.owner });
    const id = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'reader' });
    await storeGrant(w, 'config', '/Config/skills/triage', { type: 'service_account', id }, 'read');
    clearAuthorizeCaches();
    const read = async (as: Workspace, path: string) => {
      const r = await get(as, `/files/content?path=${path}`);
      return [r.status, r.body.code];
    };
    const reached = async (launcher: string) => {
      const session = await fx.myKortixSession(w, launcher);
      await db.update(projectSessions).set({ reachedByOthersAt: new Date() }).where(eq(projectSessions.sessionId, session.sessionId));
      return session.bearer;
    };
    expect((await read(fx.as(w, member.bearer), 'skills/triage/SKILL.md'))[0]).toBe(200);
    // AD83 is a person's, never a session's: their own private My Kortix session sees the name and not the content, and so
    // does one another person reaches (AD85: capped at read, nothing at its person's level).
    const own = (await fx.myKortixSession(w, member.userId)).bearer;
    expect(await read(own, 'skills/triage/SKILL.md')).toEqual([403, 'list_only']);
    expect(await read(await reached(member.userId), 'skills/triage/SKILL.md')).toEqual([403, 'list_only']);

    // "Can list" on /Config for one role only (a member who may run no agent holds it): their own session lists by it; a
    // reached one acts for no one person, so it answers as for a name no file has.
    const plain = await personWithId(w, { actions: ROLE }, 'plain');
    const plainOwn = (await fx.myKortixSession(w, plain.userId)).bearer;
    const plainReached = await reached(plain.userId);
    expect(await read(fx.as(w, plain.bearer), 'commands/report.md')).toEqual([403, 'list_only']);
    expect(await read(plainReached, 'commands/report.md')).toEqual([403, 'list_only']);
    await db.execute(sql`
      delete from kortix.role_assignments ra using kortix.roles r
       where r.role_id = ra.role_id and r.key = 'folder-lister' and ra.object_type = 'config' and ra.scope_id::text = ${w.projectId}`);
    const [{ role_id: roleId }] = (await db.execute(sql`
      select ra.role_id::text as role_id from kortix.role_assignments ra
       where ra.principal_id::text = ${plain.userId} and ra.scope_id::text = ${w.projectId} and ra.object_type is null limit 1`)) as unknown as Array<{ role_id: string }>;
    await setConfigGrant({ accountId: w.accountId, projectId: w.projectId, path: '/Config', principal: { type: 'role', id: roleId! }, level: 'list', source: 'manual', grantedBy: w.owner });
    clearAuthorizeCaches();
    expect(await read(fx.as(w, plain.bearer), 'commands/report.md')).toEqual([403, 'list_only']);
    expect(await read(plainOwn, 'commands/report.md')).toEqual([403, 'list_only']);
    expect(await read(plainReached, 'commands/report.md')).toEqual(await read(plainReached, 'commands/synthetic-free.md'));
    // Its access view of /Config names the role's row only to a person and a session that acts for one (AD82, AD85).
    const { driveId } = await ensureProjectDrive(w.accountId, w.projectId);
    const listedFor = async (as: Workspace) => {
      const r = await call(as, 'GET', `/v1/drives/${driveId}/access?path=/Config`);
      expect(r.status).toBe(200);
      return (r.body.general as Array<{ principalId: string | null; level: string }>).filter((g) => g.level === 'list').map((g) => g.principalId);
    };
    expect(await listedFor(w)).toEqual([roleId!]);
    expect(await listedFor((await fx.myKortixSession(w, w.owner)).bearer)).toEqual([roleId!]);
    // A reached one reads nothing at its person's level (AD85): no workspace row reads /Config here, so its view is 404.
    expect((await call(await reached(w.owner), 'GET', `/v1/drives/${driveId}/access?path=/Config`)).status).toBe(404);

    // A role row at read: the person reads and lists by it in Files; a reached session reads by the workspace's rows
    // only (AD85), never by its person's role.
    await setConfigGrant({ accountId: w.accountId, projectId: w.projectId, path: '/Config/commands', principal: { type: 'role', id: roleId! }, level: 'read', source: 'manual', grantedBy: w.owner });
    clearAuthorizeCaches();
    const inFiles = async (as: Workspace) => {
      const content = await call(as, 'GET', `/v1/drives/${driveId}/files/content?path=${encodeURIComponent('/Config/commands/report.md')}`);
      const folder = await call(as, 'GET', `/v1/drives/${driveId}/files?path=${encodeURIComponent('/Config/commands')}`);
      const entries = (folder.body.entries ?? []) as Array<{ path: string; access: string }>;
      return [content.status === 200, entries.filter((e) => e.access === 'read').map((e) => e.path)];
    };
    expect(await inFiles(fx.as(w, plain.bearer))).toEqual([true, ['/Config/commands/report.md']]);
    expect(await inFiles(plainReached)).toEqual([false, []]);
    // A token of theirs that acts for an agent grant, with no session, acts for no one person either: the role row opens nothing to it.
    const agentToken = await createAccountToken({
      accountId: w.accountId,
      userId: plain.userId,
      projectId: w.projectId,
      name: 'synthetic-agent-grant-token',
      agentGrant: { agent: 'reader', permissions: [], connectors: [], env: [], apps: [] },
    });
    expect((await read(fx.as(w, plain.bearer), 'commands/report.md'))[0]).toBe(200);
    expect((await read(fx.as(w, agentToken.secretKey), 'commands/report.md'))[0]).toBe(403);
    const tokenActor = { userId: plain.userId, accountId: w.accountId, credential: await tokenCredential(agentToken.tokenId, w.accountId, null), ctx: {} };
    const facts = await loadConfigPrincipal(tokenActor, w.projectId, { general: true });
    expect([facts.kind, facts.othersReach, facts.general?.rows.some((r) => r.path === '/Config/commands')]).toEqual(['borrowed', true, false]);
    // The access view of that folder, once the workspace row reads it: the owner sees the role's rows; a reached session
    // of the owner sees the workspace's row alone, at the level that row gives.
    await setConfigGrant({ accountId: w.accountId, projectId: w.projectId, path: '/Config/commands', principal: { type: 'project', id: w.projectId }, level: 'read', source: 'manual', grantedBy: w.owner });
    clearAuthorizeCaches();
    const viewOf = async (as: Workspace) => {
      const r = await call(as, 'GET', `/v1/drives/${driveId}/access?path=${encodeURIComponent('/Config/commands')}`);
      expect(r.status).toBe(200);
      const rows = (r.body.general as Array<{ principalType: string; level: string }>).map((g) => `${g.principalType}:${g.level}`).sort();
      return [r.body.access, rows];
    };
    expect(await viewOf(w)).toEqual(['manage', ['role:list', 'role:read', 'workspace:read']]);
    expect(await viewOf(await reached(w.owner))).toEqual(['read', ['workspace:read']]);
  });

  test("a person reads through an agent only what the agent reads under its own rules: a workspace rule that blocks or asks its file read, or the agent turned off, reads nothing through it (AD83)", async () => {
    const reads = { ...FILES, 'agents/reader.yaml': FILES['agents/reader.yaml']!.replace('[project.read]', '[project.read, project.file.read]') };
    const read = async (as: Workspace, path: string) => {
      const r = await get(as, `/files/content?path=${path}`);
      return [r.status, r.body.code];
    };
    /** `files`' workspace with a member who may run `reader`, which holds a read share of `triage`; the member's bearer. */
    const world = async (files: Record<string, string>) => {
      const { w } = await closedWorkspace(files);
      const member = await personWithId(w, { actions: ['project.read', 'project.agent.read'] }, 'member');
      await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'reader', principalType: 'member', principalId: member.userId, grantedBy: w.owner });
      const id = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'reader' });
      await storeGrant(w, 'config', '/Config/skills/triage', { type: 'service_account', id }, 'read');
      // A share inside /Config/agents, which IAM's file read does not gate (the agent's rules do).
      await storeGrant(w, 'config', '/Config/agents/drafter.yaml', { type: 'service_account', id }, 'read');
      clearAuthorizeCaches();
      return { w, as: fx.as(w, member.bearer) };
    };
    const { w, as } = await world(reads);
    expect((await read(as, 'skills/triage/SKILL.md'))[0]).toBe(200);
    expect((await read(as, 'agents/drafter.yaml'))[0]).toBe(200);
    expect((await read(as, 'agents/reader.yaml'))[0]).toBe(200);
    for (const action of ['block', 'require_approval'] as const) {
      const [rule] = await db.insert(connectorProjectPolicies).values({ projectId: w.projectId, match: 'kortix.files.content.get', action, position: 0 }).returning();
      expect([action, await read(as, 'skills/triage/SKILL.md')]).toEqual([action, [403, 'list_only']]);
      // An agent they may not use: its name stays hidden, as with no share at all.
      expect([action, await read(as, 'agents/drafter.yaml')]).toEqual([action, [403, 'project_role_insufficient']]);
      // The file of the agent the person may use is theirs by IAM's agent rule, not read by the agent: it stays.
      expect([action, (await read(as, 'agents/reader.yaml'))[0]]).toEqual([action, 200]);
      await db.delete(connectorProjectPolicies).where(eq(connectorProjectPolicies.policyId, rule!.policyId));
    }
    expect((await read(as, 'skills/triage/SKILL.md'))[0]).toBe(200);
    expect((await read(as, 'agents/drafter.yaml'))[0]).toBe(200);
    // The agent turned off in its file: no session of it reads anything, so nothing is read through it.
    const off = await world({ ...reads, 'agents/reader.yaml': reads['agents/reader.yaml']!.replace('    tools: "*"\n', '    tools: "*"\n    enabled: false\n') });
    expect(await read(off.as, 'skills/triage/SKILL.md')).toEqual([403, 'list_only']);
    // Its own file too: the person may run it no more than the agent runs.
    expect(await read(off.as, 'agents/reader.yaml')).toEqual([403, 'list_only']);
  });

  test('the connector access views list the agent a person reads through running it (AD83), never one they may not run; the owner sees both', async () => {
    const { w, as } = await closedWorkspace();
    const listed = async (who: Workspace) => ((await access(who, '/access')).body.agents as Array<{ agent: string }>).map((row) => row.agent).sort();
    const tab = async (who: Workspace) => {
      const r = await access(who, '/connectors/kortix/access');
      return [r.status, ((r.body.agents ?? []) as Array<{ agent: string }>).map((row) => row.agent).sort()];
    };
    expect(await listed(as)).toEqual(['reader']);
    expect(await tab(as)).toEqual([200, ['reader']]);
    expect((await access(as, '/agents/reader/access')).status).toBe(200);
    expect((await access(as, '/agents/drafter/access')).status).toBe(404);
    expect(await listed(w)).toEqual(['drafter', 'reader']);
    expect(await tab(w)).toEqual([200, ['drafter', 'reader']]);
    expect((await access(w, '/agents/reader/access')).status).toBe(200);
  });

  test("a share opens what it names: the agent's file that agent, a skill's folder that skill, the manifest, commands and tools folders theirs; /Config itself everything (AD81)", async () => {
    const { w, runner, as } = await closedWorkspace();
    const me = { type: 'user' as const, id: runner.userId };
    await storeGrant(w, 'config', '/Config/agents/reader.yaml', me, 'read');
    expect((await detail(as)).agent('reader')).toHaveProperty('scope');
    const config = await get(as, '/agents/reader/config');
    expect([config.status, (config.body.access as { level: string }).level]).toEqual([200, 'read']);
    expect((await get(as, '/agents/reader/capabilities')).status).toBe(200);
    expect((await access(as, '/agents/reader/access')).status).toBe(200);
    expect((await detail(as)).own).toMatchObject({ skills: [], commands: [], manifest: false });

    await storeGrant(w, 'config', '/Config/skills/triage', me, 'read');
    expect((await detail(as)).own).toMatchObject({ skills: ['triage'], commands: [], manifest: false });
    expect(catalogOf(await get(as, '/capabilities'))).toEqual({ skills: ['triage'], tools: [] });

    for (const path of ['/Config/kortix.yaml', '/Config/commands', '/Config/tools']) await storeGrant(w, 'config', path, me, 'read');
    expect((await detail(as)).own).toMatchObject({ agents: ['reader'], skills: ['triage'], commands: ['report'], manifest: true });
    expect(catalogOf(await get(as, '/capabilities'))).toEqual({ skills: ['triage'], tools: ['ledger'] });

    // A grant on /Config covers the whole repository: every agent file and skill folder too.
    await storeGrant(w, 'config', '/Config', me, 'read');
    expect((await detail(as)).own).toMatchObject({ agents: ['drafter', 'reader'], skills: ['triage', 'vault'], commands: ['report'], manifest: true });
  });

  test("what the merged manifest says of a closed agent's file stays closed: its issues and their count, and the default agent's name; a share of the file opens them", async () => {
    const extra = (name: string, more = '') => FILES[`agents/${name}.yaml`]!.replace('tools: "*"', `tools: "*"\n    synthetic_${name}_key: 1\n    environment: synthetic-typo`) + more;
    const { w, runner, as } = await closedWorkspace({
      ...FILES,
      'kortix.yaml': `${FILES['kortix.yaml']!.replace('default_agent: reader', 'default_agent: drafter').replace('  - agents/\n', '  - agents/\n  - machines.yaml\n')}synthetic_root_key: 1\n`,
      'machines.yaml': 'environments:\n  synthetic-machine:\n    image: ubuntu:24.04\n',
      'agents/reader.yaml': extra('reader'),
      // A section of another kind in an agent's file is merged too: its issue names no file.
      'agents/drafter.yaml': extra('drafter', 'connectors:\n  - slug: synthetic-hidden\n    provider: synthetic-nonsense\n'),
    });
    const me = { type: 'user' as const, id: runner.userId };
    const seen = async (who: Workspace) => {
      const { config } = await detail(who);
      const { errors, warnings, issues } = config.manifest_health;
      return { text: JSON.stringify({ ...config, manifest_raw: null }), counted: errors + warnings === issues.length, defaultAgent: config.default_agent, keys: issues.map((issue) => issue.path.split('.').pop()).filter((key) => key!.startsWith('synthetic_')).sort() };
    };
    // No share: RUNNER may run `reader`, and does not learn which agent is the default.
    expect(await seen(as)).toMatchObject({ defaultAgent: null, keys: [] });
    const closed = /drafter|synthetic-hidden|synthetic-nonsense/;
    expect((await seen(as)).text).not.toMatch(closed);
    // The issue of an agent they read lists no name of a file they do not.
    const friend = await personWithId(w, { actions: READS }, 'friend');
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'reader', principalType: 'member', principalId: friend.userId, grantedBy: w.owner });
    for (const path of ['/Config/agents/reader.yaml', '/Config/kortix.yaml']) await storeGrant(w, 'config', path, { type: 'user', id: friend.userId }, 'read');
    const typo = (await detail(fx.as(w, friend.bearer))).config.manifest_health.issues.filter((issue) => issue.message.includes('synthetic-typo'));
    expect(typo).toHaveLength(1);
    expect(JSON.stringify(typo)).not.toContain('synthetic-machine');

    for (const path of ['/Config/kortix.yaml', '/Config/machines.yaml']) await storeGrant(w, 'config', path, me, 'read');
    // RUNNER may run `reader`, so they read its file (AD83): its issue shows beside the manifest's.
    const reader = await seen(as);
    expect(reader).toMatchObject({ counted: true, defaultAgent: null, keys: ['synthetic_reader_key', 'synthetic_root_key'] });
    expect(reader.text).not.toMatch(closed);

    await storeGrant(w, 'config', '/Config/agents/reader.yaml', me, 'read');
    const shared = await seen(as);
    expect(shared).toMatchObject({ counted: true, defaultAgent: null, keys: ['synthetic_reader_key', 'synthetic_root_key'] });
    expect(shared.text).not.toMatch(closed);
    expect((await get(as, '/agents/reader/config')).body).toMatchObject({ agent: 'reader', default_agent: null });

    await storeGrant(w, 'config', '/Config/agents/drafter.yaml', me, 'read');
    expect(await seen(as)).toMatchObject({ defaultAgent: 'drafter', keys: ['synthetic_drafter_key', 'synthetic_reader_key', 'synthetic_root_key'] });
    // The owner reads every issue, the misplaced section's too.
    const owner = await seen(w);
    expect(owner).toMatchObject({ defaultAgent: 'drafter', keys: ['synthetic_drafter_key', 'synthetic_reader_key', 'synthetic_root_key'] });
    expect(owner.text).toContain('synthetic-nonsense');
    expect((await get(w, '/agents/reader/config')).body.default_agent).toBe('drafter');
  });

  test("the grant picker and the secrets list give no line of an agent's file to a manager nobody shared it with; a share opens that agent's", async () => {
    const granted = (name: string) => FILES[`agents/${name}.yaml`]!.replace('secrets: []', 'secrets: [SYNTHETIC_TOKEN]');
    const { w } = await closedWorkspace({ ...FILES, 'agents/reader.yaml': granted('reader'), 'agents/drafter.yaml': granted('drafter') });
    expect((await call(w, 'POST', `${base(w)}/secrets`, { name: 'SYNTHETIC_TOKEN', value: 'synthetic-value' })).status).toBeLessThan(300);
    const person = await personWithId(w, { projectRole: 'manager' }, 'grants-manager');
    const manager = fx.as(w, person.bearer);
    const seen = async (who: Workspace) => {
      const [picker, secrets] = [await get(who, '/resource-grants'), await get(who, '/secrets')];
      expect([picker.status, secrets.status]).toEqual([200, 200]);
      const { agents, skills } = picker.body.resources as { agents: Array<{ id: string; declares?: unknown }>; skills: Array<{ id: string }> };
      const item = (secrets.body.items as Array<{ identifier: string; agents: string[] | null; delivery_blocked_reason: unknown }>).find((row) => row.identifier === 'SYNTHETIC_TOKEN')!;
      return { agents: agents.map((a) => a.id).sort(), skills: skills.map((s) => s.id).filter((id) => ['triage', 'vault'].includes(id)).sort(), declares: Object.fromEntries(agents.filter((a) => a.declares).map((a) => [a.id, a.declares])), holders: item.agents, blocked: item.delivery_blocked_reason };
    };
    const reader = { secrets: ['SYNTHETIC_TOKEN'], connectors: [CRM] };
    // The names stay: a manager gives people access to an agent by its name. Unknown holders are null, never "none".
    expect(await seen(manager)).toEqual({ agents: ['drafter', 'reader'], skills: [], declares: {}, holders: null, blocked: null });
    await storeGrant(w, 'config', '/Config/skills/triage', { type: 'user', id: person.userId }, 'read');
    await storeGrant(w, 'config', '/Config/agents/reader.yaml', { type: 'user', id: person.userId }, 'read');
    expect(await seen(manager)).toEqual({ agents: ['drafter', 'reader'], skills: ['triage'], declares: { reader }, holders: ['reader'], blocked: null });
    expect(await seen(w)).toEqual({ agents: ['drafter', 'reader'], skills: ['triage', 'vault'], declares: { reader, drafter: { secrets: ['SYNTHETIC_TOKEN'], connectors: [] } }, holders: ['drafter', 'reader'], blocked: null });
  });

  test("an agent's own rule set (`@<agent>`) is lines of its file: no connector view names it or says its rules, for a disabled agent too; a share of the file opens it", async () => {
    const own = (name: string, more = '') => FILES[`agents/${name}.yaml`]!.replace('tools: "*"', `tools: "*"${more}\n    policy_sets:\n      ${CRM}:\n        description: Synthetic ${name} set.\n        policies:\n          - match: synthetic_${name}_*\n            action: block`);
    const { w } = await closedWorkspace({
      ...FILES,
      'kortix.yaml': FILES['kortix.yaml']!.replace('    url: http://127.0.0.1:9/mcp\n', '    url: http://127.0.0.1:9/mcp\n    policy_sets:\n      shared:\n        policies: []\n'),
      'agents/reader.yaml': own('reader'),
      'agents/drafter.yaml': own('drafter'),
      'agents/retired.yaml': own('drafter', '\n    enabled: false').replaceAll('drafter', 'retired'),
    });
    await syncProjectConnectors(w.projectId, w.accountId);
    const person = await personWithId(w, { projectRole: 'manager' }, 'sets-manager');
    const manager = fx.as(w, person.bearer);
    const seen = async (who: Workspace) => {
      const [sets, tab, view] = [await access(who, `/connectors/${CRM}/policy-sets`), await access(who, `/connectors/${CRM}/access`), await access(who, '/access')];
      expect([sets.status, tab.status, view.status]).toEqual([200, 200, 200]);
      const inView = (view.body.connectors as Array<{ slug: string; policy_sets: string[] }>).find((row) => row.slug === CRM)!.policy_sets;
      expect(tab.body.policy_sets).toEqual(inView);
      const listed = (sets.body.sets as Array<{ name: string }>).map((set) => set.name).sort();
      expect(inView).toEqual(listed);
      return { listed, text: JSON.stringify([sets.body, tab.body, view.body]) };
    };
    const rules = async (who: Workspace, agent: string) => {
      const r = await access(who, `/connectors/${CRM}/policies?policy_set=@${agent}`);
      return [r.status, (r.body.policies as Array<{ match: string }> | undefined)?.map((rule) => rule.match) ?? r.body.code];
    };
    const closed = await seen(manager);
    expect(closed.listed).toEqual(['shared']);
    expect(closed.text).not.toMatch(/drafter|reader|retired/);
    // `reader` and `drafter` name who may run them: to this manager they do not exist. `retired` names nobody.
    expect([await rules(manager, 'reader'), await rules(manager, 'drafter'), await rules(manager, 'retired')]).toEqual([[404, 'agent_not_found'], [404, 'agent_not_found'], [403, 'agent_config_not_shared']]);

    await storeGrant(w, 'config', '/Config/agents/reader.yaml', { type: 'user', id: person.userId }, 'read');
    const shared = await seen(manager);
    expect(shared.listed).toEqual(['@reader', 'shared']);
    expect(shared.text).not.toMatch(/drafter|retired/);
    expect(await rules(manager, 'reader')).toEqual([200, ['synthetic_reader_*']]);

    expect((await seen(w)).listed).toEqual(['@drafter', '@reader', '@retired', 'shared']);
    expect(await rules(w, 'retired')).toEqual([200, ['synthetic_retired_*']]);
  });

  test("a sync answers no error of a file closed to the caller: whoever edits connectors learns that one is there; a share of the file opens its errors", async () => {
    const { w, runner, as } = await closedWorkspace({
      ...FILES,
      'kortix.yaml': `${FILES['kortix.yaml']!}  - slug: synthetic-root-broken\n    provider: synthetic-nonsense\n`,
      'agents/drafter.yaml': `${FILES['agents/drafter.yaml']!.replace('tools: "*"', 'tools: "*"\n    policy_sets:\n      email: { policies: [] }\n      kortix_email: { policies: [] }')}connectors:\n  - slug: synthetic-hidden\n    provider: synthetic-nonsense\n`,
    });
    const me = { type: 'user' as const, id: runner.userId };
    const errors = async (who: Workspace) => {
      const r = await call(who, 'POST', `/v1/connectors/projects/${w.projectId}/connectors/sync`);
      expect(r.status).toBe(200);
      const rows = r.body.errors as Array<{ slug: string; error: string }>;
      for (const row of rows) expect(Object.keys(row).sort()).toEqual(['error', 'slug']);
      return { slugs: rows.map((row) => row.slug).filter((slug) => slug !== CRM).sort(), text: JSON.stringify(rows) };
    };
    const closed = await errors(as);
    expect(closed.slugs).toEqual(['(config)']);
    expect(closed.text).toContain('is not shared with you');
    expect(closed.text).not.toMatch(/drafter|synthetic-hidden|synthetic-root-broken|synthetic-nonsense/);
    await storeGrant(w, 'config', '/Config/kortix.yaml', me, 'read');
    expect((await errors(as)).slugs).toEqual(['(config)', 'synthetic-root-broken']);
    await storeGrant(w, 'config', '/Config/agents/drafter.yaml', me, 'read');
    const whole = ['kortix_email', 'synthetic-hidden', 'synthetic-root-broken'];
    expect((await errors(as)).slugs).toEqual(whole);
    expect((await errors(w)).slugs).toEqual(whole);
  });

  test('a credential stored on a connector answers the sync it runs the same way: no error, slug or path of a closed file', async () => {
    const { w, as } = await closedWorkspace({ ...FILES, 'kortix.yaml': `${FILES['kortix.yaml']!}  - slug: synthetic-root-broken\n    provider: synthetic-nonsense\n` });
    const stored = async (who: Workspace) => {
      const r = await call(who, 'PUT', `/v1/connectors/projects/${w.projectId}/connectors/${CRM}/credential`, { value: 'synthetic-inert' });
      expect(r.status).toBe(200);
      const { errors } = r.body.sync as { errors: Array<{ slug: string; error: string }> };
      for (const row of errors) expect(Object.keys(row).sort()).toEqual(['error', 'slug']);
      return errors.map((row) => row.slug).filter((slug) => slug !== CRM);
    };
    expect((await call(w, 'POST', `/v1/connectors/projects/${w.projectId}/connectors/sync`)).status).toBe(200);
    expect(await stored(w)).toEqual(['synthetic-root-broken']);
    expect(await stored(as)).toEqual(['(config)']);
  });

  test('a skill registered outside skills/, and a command and a tool of an imported file, go with the file that holds them', async () => {
    const { w, runner, as } = await closedWorkspace({
      ...FILES,
      'kortix.yaml': FILES['kortix.yaml']!.replace('  - agents/\n', '  - agents/\n  - shared/ops.yaml\n').replace('  vault: skills/vault\n', '  vault: skills/vault\n  pdf: vendor/pdf\n'),
      'vendor/pdf/SKILL.md': skillMd('pdf'),
      'shared/ops.yaml': ['commands:', '  rollout:', '    description: Synthetic closed text.', '  audit:', '    description: Synthetic closed text.', '    prompt_file: commands/report.md', 'tools:', '  probe: tools/ledger.ts', ''].join('\n'),
    });
    const me = { type: 'user' as const, id: runner.userId };
    const seen = async (who: Workspace) => {
      const { config } = await detail(who);
      const catalog = await get(who, '/capabilities');
      const commands = (config as unknown as { commands: Array<Record<string, unknown>> }).commands;
      for (const command of commands) expect(Object.keys(command).sort()).toEqual(['description', 'name', 'path']);
      return { skills: config.skills.map((s) => s.name).filter((name) => ['triage', 'vault', 'pdf'].includes(name)).sort(), commands: commands.map((command) => command.name), catalog: catalogOf(catalog) };
    };
    const every = { skills: ['pdf', 'triage', 'vault'], commands: ['audit', 'report', 'rollout'] };
    expect(await seen(w)).toMatchObject({ ...every, catalog: { tools: ['ledger', 'probe'] } });

    // Reads the skills folder, the root manifest and the files the entries run; neither `shared/ops.yaml` nor `vendor/pdf`.
    for (const path of ['/Config/skills', '/Config/kortix.yaml', '/Config/tools', '/Config/commands']) await storeGrant(w, 'config', path, me, 'read');
    // `pdf` is a skill they may use: everyone lists `/Config`, so its file names the request to send (AD82).
    const pdf = await get(as, '/files/content?path=vendor/pdf/SKILL.md');
    expect([pdf.status, pdf.body.code]).toEqual([403, 'list_only']);
    const closed = await seen(as);
    expect(closed).toMatchObject({ skills: ['triage', 'vault'], commands: ['report'], catalog: { tools: ['ledger'] } });
    expect(closed.catalog.skills).not.toContain('pdf');

    await storeGrant(w, 'config', '/Config/shared/ops.yaml', me, 'read');
    await storeGrant(w, 'config', '/Config/vendor', me, 'read');
    expect(await seen(as)).toMatchObject({ ...every, catalog: { tools: ['ledger', 'probe'] } });
  });

  test("a sync error of a connector the list shows keeps its name and reads as the list shows it; the name of its secret goes with its file", async () => {
    const { w, runner } = await closedWorkspace();
    const sync = {
      synced: 1,
      errors: [
        { slug: CRM, error: 'fetch https://synthetic:hunter2@example.test/spec.json?token=synthetic failed' },
        { slug: CRM, error: 'auth.secret SYNTHETIC_LOGIN is a website login', file: 'kortix.yaml' },
        { slug: 'synthetic-app', error: 'memory_gb 999 is over the limit', file: 'kortix.yaml' },
      ],
    };
    const seen = await readableSync(sync, w.projectId, async () => actorForUser(runner.userId, w.accountId));
    expect(seen.errors).toEqual([{ slug: CRM, error: 'fetch https://[REDACTED]@example.test/spec.json?[REDACTED] failed' }, { slug: '(config)', error: expect.stringContaining('is not shared with you') }]);
  });

  test('a space of a closed kortix.yaml keeps its name in the sidebar, without its tabs, for a role that reads no files too; a share of /Config opens them', async () => {
    const { w, runner, as } = await closedWorkspace({ ...FILES, 'kortix.yaml': `${FILES['kortix.yaml']!}spaces:\n  launch:\n    label: Launch\n    description: Synthetic space.\n    order: 1\n    header: [agents]\n    tabs:\n      - type: link\n        label: Synthetic plan\n        url: https://synthetic.example.test/plan\n      - type: board\n        blocks:\n          - type: text\n            text: Synthetic closed text.\n` });
    const noFiles = fx.as(w, (await personWithId(w, { actions: READS.filter((action) => action !== 'project.file.read') }, 'spaces-no-files')).bearer);
    const spaces = async (who: Workspace) => ((await detail(who)).config as unknown as { spaces: Array<Record<string, unknown>> }).spaces;
    const named = { name: 'launch', label: 'Launch', description: 'Synthetic space.', order: 1 };
    expect([await spaces(as), await spaces(noFiles)]).toEqual([[named], [named]]);
    const [whole] = await spaces(w);
    expect(whole).toMatchObject({ ...named, header: ['agents'], tabs: [{ type: 'link', url: 'https://synthetic.example.test/plan' }, { type: 'board', blocks: [{ type: 'text', text: 'Synthetic closed text.' }] }] });
    await storeGrant(w, 'config', '/Config', { type: 'user', id: runner.userId }, 'read');
    expect(await spaces(as)).toEqual([whole!]);
  });

  test('a closed agent file that breaks the import: the reader of /Config learns that an import is broken, not which file or its text', async () => {
    const w = await workspaceAt('unseeded', FILES);
    await seedPathAccess((await loadProjectRow(w.projectId))!, { general: 'none' });
    const { runner, as } = await withRunner(w);
    await storeGrant(w, 'config', '/Config', { type: 'user', id: runner.userId }, 'read');
    const broken = 'vc_00000000000000000000000002';
    fx.volumeOf(w).set(broken, new Map([...fx.volumeOf(w).get(fx.headOf(w))!, ['agents/drafter.yaml', 'agents: {drafter: [synthetic-secret-line\n']]));
    await db.update(configVolumes).set({ headVersionId: broken }).where(eq(configVolumes.projectId, w.projectId));
    const health = async (who: Workspace) => (await detail(who)).config.manifest_health;
    // The root's own text alone names an agent no file declares now: whoever reads the root sees that one.
    const imports = async (who: Workspace) => {
      const { state, errors, issues } = await health(who);
      expect({ state, errors, paths: issues.map((issue) => issue.path) }).toEqual({ state: 'issues', errors: 2, paths: ['imports', 'default_agent'] });
      return issues[0]!.message;
    };
    expect(await imports(w)).toContain('agents/drafter.yaml');
    expect(await imports(as)).toBe('An import of the manifest does not resolve. A workspace admin sees which file and why.');
    expect(JSON.stringify(await detail(as))).not.toMatch(/drafter|synthetic-secret-line/);
  });

  test('a later seed keeps the workspace closed', async () => {
    const { w, as } = await closedWorkspace();
    await seedPathAccess((await loadProjectRow(w.projectId))!);
    clearAuthorizeCaches();
    expect((await world.metadataOf(w)).path_access_seed).toMatchObject({ general: true, closed: true });
    expect((await detail(as)).own).toEqual({ agents: ['reader'], skills: [], commands: [], manifest: false });
  });
});

describe('a workspace switched on later keeps what its roles read (AD11, AD38)', () => {
  test('the same person reads the agent, the manifest, the skills, the commands and the tools; a role without project.file.read keeps the names it lists', async () => {
    const { w, as } = await withRunner(await workspaceAt('off', FILES));
    const noFiles = await personWithId(w, { actions: READS.filter((action) => action !== 'project.file.read') }, 'no-files');
    expect(await world.operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 200, body: { enabled: true } });
    clearAuthorizeCaches();
    const before = await detail(as);
    expect(before.own).toEqual({ agents: ['reader'], skills: ['triage', 'vault'], commands: ['report'], manifest: true });
    expect(before.agent('reader')).toHaveProperty('scope');
    expect((await get(as, '/agents/reader/config')).status).toBe(200);
    expect(catalogOf(await get(as, '/capabilities'))).toEqual({ skills: ['triage', 'vault'], tools: ['ledger'] });

    expect((await detail(fx.as(w, noFiles.bearer))).own).toEqual({ agents: [], skills: ['triage', 'vault'], commands: ['report'], manifest: false });
  });

  test('a person took the general access on every path of /Config but /Config/agents away: who read them by role lists no command, tool or skill of theirs; a role that never read them keeps the names', async () => {
    const { w, as } = await withRunner(await workspaceAt('off', FILES));
    const noFiles = fx.as(w, (await personWithId(w, { actions: READS.filter((action) => action !== 'project.file.read') }, 'names-only')).bearer);
    expect(await world.operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 200, body: { enabled: true } });
    await db.execute(sql`
      delete from kortix.role_assignments
       where object_type = 'config' and object_id <> '/Config/agents' and object_id not like '/Config/agents/%' and scope_id::text = ${w.projectId} and principal_type not in ('user', 'service_account', 'group')`);
    clearAuthorizeCaches();
    expect((await detail(as)).own).toEqual({ agents: ['reader'], skills: [], commands: [], manifest: false });
    expect(catalogOf(await get(as, '/capabilities'))).toEqual({ skills: [], tools: [] });
    expect((await detail(noFiles)).own).toEqual({ agents: [], skills: ['triage', 'vault'], commands: ['report'], manifest: false });
  });

  test("an agent's session reads what its own agent can do, never another agent's (AD56), until that file is shared with it", async () => {
    const w = await workspaceAt('seeded', FILES);
    const { bearer } = await fx.agentSession(w, w.owner, [...LISTS.drafter!, 'project.agent.read'], 'drafter');
    expect((await get(bearer, '/agents/drafter/capabilities')).status).toBe(200);
    const other = await get(bearer, '/agents/reader/capabilities');
    expect([other.status, other.body.code]).toEqual([403, 'agent_config_not_shared']);

    const id = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'drafter' });
    await storeGrant(w, 'config', '/Config/agents/reader.yaml', { type: 'service_account', id }, 'read');
    expect((await get(bearer, '/agents/reader/capabilities')).status).toBe(200);
  });

  test('a manager whose general access on /Config/agents and /Config was lowered to read reads that level on the agent page; untouched, manage', async () => {
    const w = await workspaceAt('seeded', FILES);
    const manager = fx.as(w, (await personWithId(w, { projectRole: 'manager' }, 'manager')).bearer);
    const level = async () => ((await get(manager, '/agents/reader/config')).body.access as { level: string }).level;
    expect(await level()).toBe('manage');
    await db.execute(sql`
      update kortix.role_assignments set role_id = (select role_id from kortix.roles where account_id is null and key = 'folder-reader')
       where object_type = 'config' and object_id = '/Config/agents' and scope_id::text = ${w.projectId} and principal_type = 'role'`);
    clearAuthorizeCaches();
    // The role's row on /Config (write) still covers /Config/agents: a level is the best row that reaches the path (AD81).
    expect(await level()).toBe('write');
    await db.execute(sql`
      update kortix.role_assignments set role_id = (select role_id from kortix.roles where account_id is null and key = 'folder-reader')
       where object_type = 'config' and object_id = '/Config' and scope_id::text = ${w.projectId} and principal_type = 'role'`);
    clearAuthorizeCaches();
    expect(await level()).toBe('read');
  });
});

describe('flag off: the answers are the ones before', () => {
  test('a closed workspace switched off: RUNNER reads the agent they may run, the manifest, the skills, the commands and the tools by role', async () => {
    const { w, as } = await closedWorkspace();
    await db
      .update(projects)
      .set({ metadata: sql`jsonb_set(${projects.metadata}, '{experimental,path_access}', 'false')` })
      .where(eq(projects.projectId, w.projectId));
    clearAuthorizeCaches();
    const seen = await detail(as);
    expect(seen.own).toEqual({ agents: ['reader'], skills: ['triage', 'vault'], commands: ['report'], manifest: true });
    expect(seen.agent('reader')).toHaveProperty('scope');
    expect((await get(as, '/agents/reader/config')).status).toBe(200);
    expect((await get(as, '/agents/drafter/config')).status).toBe(404);
    expect(((await access(as, '/access')).body.agents as unknown[]).length).toBe(2);
  });
});
