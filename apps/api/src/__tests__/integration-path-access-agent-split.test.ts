/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * one file per agent (Drive-style Access Plan A1.2, A1.3).
 *
 * - The operator's switch of `path_access` to on (`PUT /v1/admin/api/projects/:id/features`)
 *   first moves every agent, root or imported, into `agents/<name>.yaml` with
 *   its prompt inline, in ONE config volume version authored by Kortix. The
 *   compiled agent config at the new head is the one at the old head.
 * - Turning it off moves nothing back; on again saves no version.
 * - A volume with no head refuses (409 `agent_split_no_volume_head`), through
 *   both `features` routes, and the flag stays off.
 * - While on, an agent the API creates gets its own file with its prompt
 *   inline, and the root is not written. With the flag off the same request
 *   writes the root and `agents/<name>.md`, as before.
 * - A member with `project.agent.write` and no `project.settings.write`
 *   creates the first agent: the root gains `imports: [agents/]`, an agent
 *   write. Any other `imports` change by that member answers 403
 *   `project.settings.write`.
 * - The switch to on deletes the workspace's Drive shares with a person or a
 *   team made before 2026-11-03 (A2.8): never a grant to an agent, never one
 *   Kortix made. A refused switch deletes nothing.
 *
 * Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call, writeRefusalFixtures } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { browserSession } = await import('./helpers/browser-session');
const { insertIntoView } = await import('./helpers/compat-views');
const { and, eq, inArray, sql } = await import('drizzle-orm');
const { accountGroups, accountMembers, configVersionPaths, platformUserRoles, projectMembers, projects, roleAssignments, serviceAccounts } = await import('@kortix/db');
const drives = await import('../drives/service');
const { createAccountToken } = await import('../repositories/account-tokens');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { app } = await import('../index');
const { agentConfigEtag, resolveCompiledAgentConfigForSession } = await import('../projects/lib/compile-agent-config');

const fake = fakePlatinum();
const { workspace, remove } = writeRefusalFixtures(fake, { prefix: 'kortix-path-access-split-' });
const OPERATOR = crypto.randomUUID();
const saved = { configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
let operator: Awaited<ReturnType<typeof browserSession>>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-path-access-agent-split');
  fake.install();
  // The switch copies the files that are no config to `/Project`.
  fake.opensDrives = true;
  fake.storesDriveWrites = true;
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  await db.insert(platformUserRoles).values({ accountId: OPERATOR, role: 'admin' });
  operator = await browserSession(OPERATOR);
});
afterAll(async () => {
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  await db.delete(platformUserRoles).where(eq(platformUserRoles.accountId, OPERATOR));
  await operator?.dispose();
  fake.uninstall();
  remove();
});

/** Two root agents with `.md` prompts and one imported agent; a comment and keys that are not agents. */
const SPLIT_FIXTURE: Record<string, string> = {
  'kortix.yaml': `# Synthetic split fixture.
default_agent: alpha
imports:
  - team/gamma.yaml
skills:
  triage: skills/triage # kept in the root
agents:
  alpha:
    description: Answers questions.
    primary: true
    prompt_file: agents/alpha.md
    skills: [triage]
  beta:
    description: Writes drafts.
    prompt_file: agents/beta.md
`,
  'team/gamma.yaml': `agents:
  gamma:
    description: Reviews drafts.
    prompt_file: prompts/gamma.md
`,
  'agents/alpha.md': '---\nname: alpha\n---\nYou are alpha.\nAnswer in one line.\n',
  'agents/beta.md': 'You are beta.\n',
  'prompts/gamma.md': 'You are gamma.\n',
  'skills/triage/SKILL.md': '---\nname: triage\ndescription: synthetic\n---\n\n# triage\n',
};

const volumeOf = (w: Workspace) => fake.volumes.get(`vol_${w.label.replace(/[^a-z0-9]/g, '')}`)!;
const headOf = (w: Workspace) => [...volumeOf(w).keys()].at(-1)!;
const text = (content: string | Uint8Array | undefined) => (content === undefined || typeof content === 'string' ? content : new TextDecoder().decode(content));
const filesAt = (w: Workspace, version = headOf(w)) => new Map([...volumeOf(w).get(version)!].map(([path, content]) => [path, text(content)!]));

async function versionRecord(w: Workspace, versionId: string) {
  const [row] = await db
    .select({ kind: configVersionPaths.authorKind, label: configVersionPaths.authorLabel, message: configVersionPaths.message })
    .from(configVersionPaths)
    .where(and(eq(configVersionPaths.projectId, w.projectId), eq(configVersionPaths.versionId, versionId)));
  return row ?? null;
}

async function storedOverrides(projectId: string) {
  const [row] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, projectId));
  return (row?.metadata as { experimental?: Record<string, unknown> } | null)?.experimental;
}

/** The operator route: the status and JSON body. */
async function operatorPut(projectId: string, feature: string, enabled: boolean | null) {
  const res = await app.request(`/v1/admin/api/projects/${projectId}/features`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${operator.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ feature, enabled }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** The compiled agent config of `w` at `version`, as a session at that version gets it. */
async function compiledAt(w: Workspace, version: string) {
  const [row] = await db.select().from(projects).where(eq(projects.projectId, w.projectId));
  return resolveCompiledAgentConfigForSession({ projectId: w.projectId, repoUrl: row!.repoUrl!, defaultBranch: row!.defaultBranch, manifestPath: 'kortix.yaml', gitAuthToken: null }, version);
}

describe('turning path_access on moves every agent into its own file', () => {
  test('one version by Kortix: each agent in agents/<name>.yaml with its prompt inline, the old files gone, the compiled config unchanged', async () => {
    const w = await workspace('on', { volume: SPLIT_FIXTURE });
    const base = headOf(w);
    const compiledBefore = await compiledAt(w, base);

    const on = await operatorPut(w.projectId, 'path_access', true);
    expect(on).toMatchObject({ status: 200, body: { feature: 'path_access', override: true, enabled: true } });
    expect(await storedOverrides(w.projectId)).toEqual({ config_volume: true, path_access: true });

    // One version on top of the import.
    expect(volumeOf(w).size).toBe(2);
    const head = headOf(w);
    expect(head).not.toBe(base);
    expect(await versionRecord(w, head)).toEqual({ kind: 'system', label: 'Kortix', message: 'Move each agent into its own file' });

    const files = filesAt(w);
    expect(files.get('kortix.yaml')).toBe(`# Synthetic split fixture.
default_agent: alpha
imports:
  - agents/
skills:
  triage: skills/triage # kept in the root
`);
    expect(files.get('agents/alpha.yaml')).toBe(`agents:
  alpha:
    description: Answers questions.
    primary: true
    prompt: |
      You are alpha.
      Answer in one line.
    skills:
      - triage
    tools: "*"
`);
    expect(files.get('agents/beta.yaml')).toContain('    prompt: |\n      You are beta.\n');
    expect(files.get('agents/gamma.yaml')).toContain('    prompt: |\n      You are gamma.\n');
    for (const gone of ['agents/alpha.md', 'agents/beta.md', 'prompts/gamma.md', 'team/gamma.yaml']) expect(files.has(gone)).toBe(false);
    expect(files.has('skills/triage/SKILL.md')).toBe(true);

    // The agents compile at the new head exactly as at the old one: same JSON, same etag.
    const compiledAfter = await compiledAt(w, head);
    expect(JSON.parse(compiledAfter!).agent).toEqual(JSON.parse(compiledBefore!).agent);
    expect(agentConfigEtag(compiledAfter)).toBe(agentConfigEtag(compiledBefore));
    expect(Object.keys(JSON.parse(compiledAfter!).agent)).toEqual(expect.arrayContaining(['alpha', 'beta', 'gamma']));
    expect(JSON.parse(compiledAfter!).agent.alpha.prompt).toBe('You are alpha.\nAnswer in one line.\n');
  });

  test('off moves nothing back; on again saves no version', async () => {
    const w = await workspace('on', { volume: SPLIT_FIXTURE });
    expect((await operatorPut(w.projectId, 'path_access', true)).status).toBe(200);
    const split = headOf(w);
    const after = filesAt(w);

    expect((await operatorPut(w.projectId, 'path_access', false)).status).toBe(200);
    expect(headOf(w)).toBe(split);
    expect((await operatorPut(w.projectId, 'path_access', true)).status).toBe(200);
    expect(headOf(w)).toBe(split);
    expect(filesAt(w)).toEqual(after);
  });

  test('an agent file that declares another agent, or two: 409 agent_file_invalid naming each file, nothing saved, the flag stays off; fixed with the flag off, the switch splits', async () => {
    const misfiled: Record<string, string> = {
      'kortix.yaml': 'imports:\n  - agents/\nagents:\n  alpha:\n    description: Answers questions.\n',
      'agents/b.yaml': 'agents:\n  c:\n    description: Declared in the file of b.\n',
      'agents/pair.yaml': 'agents:\n  d:\n    description: One of two.\n  e:\n    description: Two of two.\n',
    };
    const w = await workspace('on', { volume: misfiled });
    const base = headOf(w);

    const refused = await operatorPut(w.projectId, 'path_access', true);
    expect(refused).toMatchObject({ status: 409, body: { code: 'agent_file_invalid', paths: ['agents/b.yaml', 'agents/pair.yaml'] } });
    expect(String(refused.body.error)).toContain('agents/b.yaml');
    expect(String(refused.body.error)).toContain('agents/pair.yaml');
    expect(headOf(w)).toBe(base);
    expect(volumeOf(w).size).toBe(1);
    expect(await storedOverrides(w.projectId)).toEqual({ config_volume: true });

    // The operator fixes the files with the flag off: each agent in the file of its name.
    const fixed = await call(w, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
      base,
      message: 'synthetic: one agent per file',
      files: [
        { path: 'agents/c.yaml', content: misfiled['agents/b.yaml']! },
        { path: 'agents/d.yaml', content: 'agents:\n  d:\n    description: One of two.\n' },
        { path: 'agents/e.yaml', content: 'agents:\n  e:\n    description: Two of two.\n' },
      ],
      removes: ['agents/b.yaml', 'agents/pair.yaml'],
    });
    expect(fixed.status).toBe(200);

    const on = await operatorPut(w.projectId, 'path_access', true);
    expect(on).toMatchObject({ status: 200, body: { feature: 'path_access', enabled: true } });
    expect(await storedOverrides(w.projectId)).toEqual({ config_volume: true, path_access: true });
    const files = filesAt(w);
    for (const name of ['alpha', 'c', 'd', 'e']) expect(files.get(`agents/${name}.yaml`)).toContain(`  ${name}:\n`);
    expect(files.has('agents/b.yaml')).toBe(false);
  });

  test('no volume head and no repository to bring one from: 409 agent_split_no_volume_head on both routes, and the flag stays off', async () => {
    const w = await workspace('off');
    await db.update(projects).set({ repoUrl: '', metadata: { experimental: { config_volume: true } } }).where(eq(projects.projectId, w.projectId));

    const refused = await operatorPut(w.projectId, 'path_access', true);
    expect(refused).toMatchObject({ status: 409, body: { code: 'agent_split_no_volume_head' } });
    expect(await storedOverrides(w.projectId)).toEqual({ config_volume: true });

    // The project route, as the operator acting in the workspace.
    await insertIntoView(db, accountMembers, { userId: OPERATOR, accountId: w.accountId, accountRole: 'owner' });
    const res = await app.request(`/v1/projects/${w.projectId}/features`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${operator.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ feature: 'path_access', enabled: true }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'agent_split_no_volume_head' });
    expect(await storedOverrides(w.projectId)).toEqual({ config_volume: true });
  });

  test('an agent name that is not a file stem: 409 agent_name_not_file_stem, nothing saved, the flag stays off', async () => {
    const w = await workspace('on', { volume: { 'kortix.yaml': 'agents:\n  Bad.Name:\n    prompt: Hi.\n' } });
    const base = headOf(w);
    const refused = await operatorPut(w.projectId, 'path_access', true);
    expect(refused).toMatchObject({ status: 409, body: { code: 'agent_name_not_file_stem', agents: ['Bad.Name'] } });
    expect(headOf(w)).toBe(base);
    expect(await storedOverrides(w.projectId)).toEqual({ config_volume: true });
  });
});

describe('while path_access is on, the agent writers keep one file per agent', () => {
  const NEW_AGENT = { tools: 'all', behavior: { description: 'Synthetic new agent.', prompt: 'You are delta.\n' } };

  test('a new agent goes to agents/<name>.yaml with its prompt inline; the root is not written; no .md is made', async () => {
    const w = await workspace('on', { volume: SPLIT_FIXTURE });
    expect((await operatorPut(w.projectId, 'path_access', true)).status).toBe(200);
    const before = filesAt(w);

    const created = await call(w, 'PUT', `/v1/projects/${w.projectId}/agents/delta/config`, NEW_AGENT);
    expect(created.status).toBe(200);
    const after = filesAt(w);
    expect(after.get('agents/delta.yaml')).toBe('agents:\n  delta:\n    description: Synthetic new agent.\n    prompt: |\n      You are delta.\n    tools: "*"\n');
    expect(after.get('kortix.yaml')).toBe(before.get('kortix.yaml'));
    expect(after.has('agents/delta.md')).toBe(false);
    expect(await versionRecord(w, headOf(w))).toMatchObject({ kind: 'person' });

    // A prompt edit writes the prompt inline in the agent's own file.
    const edited = await call(w, 'PUT', `/v1/projects/${w.projectId}/agents/alpha/config`, { tools: 'all', skills: ['triage'], behavior: { primary: true, description: 'Answers questions.', prompt: 'You are alpha, edited.\n' } });
    expect(edited.status).toBe(200);
    const final = filesAt(w);
    expect(final.get('agents/alpha.yaml')).toContain('    prompt: |\n      You are alpha, edited.\n');
    expect(final.get('kortix.yaml')).toBe(before.get('kortix.yaml'));
    expect([...final.keys()].filter((path) => path.endsWith('.md') && path.startsWith('agents/'))).toEqual([]);
  });

  test('flag off: the same request writes the root and agents/<name>.md, as before', async () => {
    const w = await workspace('on', { volume: SPLIT_FIXTURE });
    const created = await call(w, 'PUT', `/v1/projects/${w.projectId}/agents/delta/config`, NEW_AGENT);
    expect(created.status).toBe(200);
    const after = filesAt(w);
    expect(after.get('agents/delta.md')).toBe('You are delta.\n');
    expect(after.get('kortix.yaml')).toContain('  delta:\n    description: Synthetic new agent.\n    prompt_file: agents/delta.md\n');
    expect(after.has('agents/delta.yaml')).toBe(false);
  });
});

/**
 * A project member of `w` whose custom project role adds only `project.agent.write`, `project.file.read`
 * and `project.gitops.push` (the direct config write route asks the last two): no `project.settings.write`.
 * Its request to `/v1/projects/<id><path>`: the status and the JSON body.
 */
async function agentWriter(w: Workspace) {
  const userId = crypto.randomUUID();
  const roleId = crypto.randomUUID();
  await insertIntoView(db, accountMembers, { userId, accountId: w.accountId, accountRole: 'member', isSuperAdmin: false });
  await insertIntoView(db, projectMembers, { accountId: w.accountId, projectId: w.projectId, userId, projectRole: 'member' });
  await db.execute(sql`insert into kortix.roles (role_id, account_id, key, name, scope_type, is_system) values (${roleId}, ${w.accountId}, ${`agent-writer-${roleId.slice(0, 8)}`}, 'Agent writer', 'project', false)`);
  for (const action of ['project.agent.write', 'project.file.read', 'project.gitops.push']) {
    await db.execute(sql`insert into kortix.role_permissions (role_id, action) values (${roleId}, ${action})`);
  }
  await db.execute(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id) values (${w.accountId}, 'user', ${userId}, ${roleId}, 'project', ${w.projectId})`);
  clearAuthorizeCaches();
  const token = (await createAccountToken({ accountId: w.accountId, userId, projectId: w.projectId, name: 'synthetic-agent-writer' })).secretKey;
  return async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`/v1/projects/${w.projectId}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
}

describe('a member who may write agents but not settings, path_access on', () => {
  const ROOT = '# No agent yet.\nskills:\n  triage: skills/triage\n';

  test('creates the first agent: 200, agents/<name>.yaml written, the root gains `imports: [agents/]`; another import entry: their suggestion (PR4), not saved', async () => {
    const w = await workspace('on', { volume: { 'kortix.yaml': ROOT, 'skills/triage/SKILL.md': SPLIT_FIXTURE['skills/triage/SKILL.md']! } });
    // The writer's role exists at the switch: the switch stores its general access, manage on /Agents (A2.12, AD38).
    // A role made after it gets the workspace's general access until a person with manage sets its own.
    const asWriter = await agentWriter(w);
    // No agent: the switch saves no version.
    const base = headOf(w);
    expect((await operatorPut(w.projectId, 'path_access', true)).status).toBe(200);
    expect(headOf(w)).toBe(base);

    const created = await asWriter('PUT', '/agents/delta/config', { tools: 'all', behavior: { prompt: 'You are delta.\n' } });
    expect([created.status, created.body.agent]).toEqual([200, 'delta']);
    const after = filesAt(w);
    expect(after.get('kortix.yaml')).toBe(`${ROOT}imports:\n  - agents/\n`);
    expect(after.get('agents/delta.yaml')).toBe('agents:\n  delta:\n    prompt: |\n      You are delta.\n    tools: "*"\n');
    expect(await versionRecord(w, headOf(w))).toMatchObject({ kind: 'person' });

    // Any other `imports` change stays a settings write: here an entry for a file the folder already imports.
    // PR4 (A3.1, T1): without project.settings.write the person's change is their suggestion (202), not a 403.
    const head = headOf(w);
    const refused = await asWriter('POST', '/config/changes', {
      base: head,
      message: 'synthetic: one more import entry',
      files: [{ path: 'kortix.yaml', content: `${ROOT}imports:\n  - agents/\n  - agents/delta.yaml\n` }],
      removes: [],
    });
    expect(refused.status).toBe(202);
    expect(refused.body).toMatchObject({ status: 'held', reason: { code: 'project_role_insufficient' } });
    expect(headOf(w)).toBe(head);
  });
});

/**
 * Drive shares with a person or a team made before 2026-11-03 never count
 * (decision AD16). With `path_access` on a share with a person counts again,
 * so the switch deletes those first (Drive-style Access Plan A2.8), after the
 * split and before the flag is written.
 */
describe('turning path_access on deletes the Drive shares with people made before 2026-11-03', () => {
  const { ensureProjectDrive, setFolderGrant } = drives;
  const BEFORE = new Date('2026-10-01T12:00:00.000Z');

  /** In `w`'s Drive: an old and a new manual share with a person and a team, an old agent grant, an old system grant. */
  async function shares(w: Workspace) {
    const drive = await ensureProjectDrive(w.accountId, w.projectId);
    const teamId = crypto.randomUUID();
    await db.insert(accountGroups).values({ groupId: teamId, accountId: w.accountId, name: 'Synthetic team' });
    const agent = crypto.randomUUID();
    await db.insert(serviceAccounts).values({ serviceAccountId: agent, accountId: w.accountId, projectId: w.projectId, agentName: 'alpha', name: 'alpha', secretHash: `split-${agent}`, publicPrefix: 'kortix_sa_split' });
    const grant = (path: string, principal: { type: 'user' | 'group' | 'agent'; id: string }, source: 'manual' | 'system' = 'manual') =>
      setFolderGrant({ drive, path, principal, level: 'read', grantedBy: w.owner, source });
    const ids = {
      oldUser: await grant('/Old/person', { type: 'user', id: w.owner }),
      oldTeam: await grant('/Old/team', { type: 'group', id: teamId }),
      oldAgent: await grant('/Old/agent', { type: 'agent', id: agent }),
      oldSystem: await grant('/Old/system', { type: 'user', id: w.owner }, 'system'),
      newUser: await grant('/New/person', { type: 'user', id: w.owner }),
      newTeam: await grant('/New/team', { type: 'group', id: teamId }),
    };
    await db.update(roleAssignments).set({ createdAt: BEFORE }).where(inArray(roleAssignments.assignmentId, [ids.oldUser, ids.oldTeam, ids.oldAgent, ids.oldSystem]));
    return ids;
  }
  async function live(ids: Record<string, string>): Promise<string[]> {
    const rows = await db.select({ id: roleAssignments.assignmentId }).from(roleAssignments).where(inArray(roleAssignments.assignmentId, Object.values(ids)));
    const alive = new Set(rows.map((r) => r.id));
    return Object.entries(ids).filter(([, id]) => alive.has(id)).map(([name]) => name).sort();
  }

  test('the switch deletes the old shares with a person and a team; the agent grant, the system grant and the new shares stay', async () => {
    const w = await workspace('on', { volume: SPLIT_FIXTURE });
    const ids = await shares(w);
    expect((await operatorPut(w.projectId, 'path_access', true)).status).toBe(200);
    expect(await live(ids)).toEqual(['newTeam', 'newUser', 'oldAgent', 'oldSystem']);
  });

  test('a switch that refuses (no volume head) deletes nothing, and the flag stays off', async () => {
    const w = await workspace('off');
    await db.update(projects).set({ repoUrl: '', metadata: { experimental: { config_volume: true } } }).where(eq(projects.projectId, w.projectId));
    const ids = await shares(w);
    expect((await operatorPut(w.projectId, 'path_access', true)).status).toBe(409);
    expect(await live(ids)).toEqual(Object.keys(ids).sort());
    expect(await storedOverrides(w.projectId)).toEqual({ config_volume: true });
  });

  test('a delete that fails: an error answer on both routes, not 200; the flag stays off; the next switch deletes the old shares', async () => {
    const w = await workspace('on', { volume: SPLIT_FIXTURE });
    const ids = await shares(w);
    // The failure, injected at the database: it refuses to delete the old share with the team.
    await db.execute(sql.raw(`create or replace function public.split_suite_refuse_delete() returns trigger language plpgsql as $$ begin raise exception 'synthetic: delete refused'; end $$`));
    await db.execute(sql.raw(`create trigger split_suite_refuse_delete before delete on kortix.role_assignments for each row when (old.assignment_id = '${ids.oldTeam}') execute function public.split_suite_refuse_delete()`));
    try {
      const refused = await operatorPut(w.projectId, 'path_access', true);
      expect(refused.status).toBe(500);
      expect(await storedOverrides(w.projectId)).toEqual({ config_volume: true });
      // The project route, as the operator acting in the workspace.
      await insertIntoView(db, accountMembers, { userId: OPERATOR, accountId: w.accountId, accountRole: 'owner' });
      const res = await app.request(`/v1/projects/${w.projectId}/features`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${operator.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ feature: 'path_access', enabled: true }),
      });
      expect(res.status).toBe(500);
      expect(await storedOverrides(w.projectId)).toEqual({ config_volume: true });
      expect(await live(ids)).toContain('oldTeam');
    } finally {
      await db.execute(sql.raw('drop trigger if exists split_suite_refuse_delete on kortix.role_assignments'));
      await db.execute(sql.raw('drop function if exists public.split_suite_refuse_delete()'));
    }
    expect((await operatorPut(w.projectId, 'path_access', true)).status).toBe(200);
    expect(await storedOverrides(w.projectId)).toEqual({ config_volume: true, path_access: true });
    expect(await live(ids)).toEqual(['newTeam', 'newUser', 'oldAgent', 'oldSystem']);
  });

  test('a write that leaves path_access off deletes nothing', async () => {
    const w = await workspace('on', { volume: SPLIT_FIXTURE });
    const ids = await shares(w);
    expect((await operatorPut(w.projectId, 'path_access', false)).status).toBe(200);
    expect(await live(ids)).toEqual(Object.keys(ids).sort());
  });
});
