/**
 * Integration test (real Postgres, the real Drive routes, Platinum faked at
 * `fetch`): sharing a config tree path while `path_access` is on
 * (Drive-style Access Plan A2.5, AD18, T7; A2.7 for `/Project`).
 *
 * `PUT /v1/drives/:id/access` on `/Config/agents`, `/Config/skills`, `/Config` or a path
 * below them writes a config grant (`object_type = 'config'`, never a Files
 * grant) to a person, a team or an agent:
 * - only a principal that manages the path, or a workspace owner or admin;
 *   a writer gets 403, and a session never shares (403 `session_cannot_share`);
 * - the path must exist in the served config (404) and the agent must be
 *   declared (404); the person must reach the workspace and the team be one
 *   of the account (400 `grantee_not_in_workspace`);
 * - `GET …/access` lists the config grants on the path and above it, and the
 *   role rule as `generalAccess`; a principal that cannot see the path gets 404;
 * - `DELETE …/access/:grantId` removes a config grant, the one that gives a
 *   seeded agent its read at the path too (T15 is gone with A5.2: the agent's
 *   running sessions take their narrower view, integration-config-view-revocation).
 * With `path_access` on, `/Project` is shared like any folder; off, it is
 * refused as before. Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { CONFIG, LISTS, pathAccessSeedWorld } = await import('./helpers/path-access-seed-world');
const { call } = await import('./helpers/config-volume-write-refusal');
const { insertIntoView } = await import('./helpers/compat-views');
const { eq, sql } = await import('drizzle-orm');
const { accountGroupMembers, accountGroups, accountMembers, drives, iamRoleActions, iamRoles, projectMembers, projects } = await import('@kortix/db');
const { bustVolumeListCache } = await import('../drives/volumes');
const { clearWorkspaceFacts } = await import('../iam/workspace-facts');
const { db } = await import('../shared/db');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { createAccountToken } = await import('../repositories/account-tokens');
const { ensureProjectDrive } = await import('../drives/service');
const { setConfigGrant, withConfigGrantLock } = await import('../iam/path-access');
const { upsertResourceGrant } = await import('../iam');

const world = pathAccessSeedWorld('kortix-config-share-');
const { fx, operatorPut, workspaceAt, configRows, generalRows } = world;

beforeAll(() => world.setup('integration-config-share-routes'));
afterAll(() => world.teardown());

type Grant = { grantId: string; path: string; inherited: boolean; system: boolean; principalType: string; principalId: string; label: string; level: string };
type General = { grantId: string; path: string; inherited: boolean; principalType: 'workspace' | 'role'; principalId: string | null; label: string; level: string; source: string };
type Access = { path: string; access: string; grantable: boolean; grants: Grant[]; generalAccess?: { action: string; level: string; others: string }; general?: General[] };

/** A person of `w`'s account with a system project role, a custom one of `actions`, or none; their id and bearer. */
async function person(w: Workspace, role: { projectRole: 'manager' | 'member' } | { actions: string[] } | 'none', accountRole: 'member' | 'admin' = 'member') {
  const userId = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${userId}::uuid, ${`share-${userId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, { userId, accountId: w.accountId, accountRole, isSuperAdmin: false });
  if (role !== 'none' && 'projectRole' in role) await insertIntoView(db, projectMembers, { accountId: w.accountId, projectId: w.projectId, userId, projectRole: role.projectRole });
  else if (role !== 'none') {
    const roleId = crypto.randomUUID();
    await db.insert(iamRoles).values({ roleId, accountId: w.accountId, key: `share-${roleId.slice(0, 8)}`, name: 'Synthetic role', scopeType: 'project' });
    await db.insert(iamRoleActions).values(role.actions.map((action) => ({ roleId, action })));
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
      values (${w.accountId}, 'user', ${userId}, ${roleId}, 'project', ${w.projectId})`);
  }
  clearAuthorizeCaches();
  const token = (await createAccountToken({ accountId: w.accountId, userId, name: 'synthetic-share-person' })).secretKey;
  return { userId, w: { ...w, token } as Workspace };
}

/** A seeded workspace (general access stored, A2.12; `seeded-live`: seeded before it) and its Drive. */
async function sharing(state: 'seeded' | 'seeded-live' | 'unseeded' | 'off' = 'seeded', files: Record<string, string> = CONFIG) {
  const w = await workspaceAt(state, files);
  const drive = await ensureProjectDrive(w.accountId, w.projectId);
  const access = `/v1/drives/${drive.driveId}/access`;
  const put = (as: Workspace, body: Record<string, unknown>) => call(as, 'PUT', access, body);
  const get = (as: Workspace, path: string) => call(as, 'GET', `${access}?path=${encodeURIComponent(path)}`);
  const del = (as: Workspace, grantId: string) => call(as, 'DELETE', `${access}/${grantId}`);
  return { w, put, get, del };
}

/**
 * A Files folder that is there: a file in it on the Drive's volume. With
 * `path_access` on, a share names a path that exists (AD98).
 */
async function folder(w: Workspace, path: string): Promise<void> {
  const drive = await ensureProjectDrive(w.accountId, w.projectId);
  const volumeId = drive.platinumVolumeId ?? `vol_drive${drive.driveId.replaceAll('-', '')}`;
  if (!drive.platinumVolumeId) {
    await db.update(drives).set({ platinumVolumeName: volumeId, platinumVolumeId: volumeId }).where(eq(drives.driveId, drive.driveId));
  }
  // The head is version '' in the fake, as a read with no `at` names it.
  const versions = world.fake.volumes.get(volumeId) ?? new Map<string, Map<string, string | Uint8Array>>();
  world.fake.volumes.set(volumeId, versions);
  if (!versions.has('')) versions.set('', new Map());
  versions.get('')!.set(`${path.slice(1)}/notes.md`, 'notes');
  bustVolumeListCache(drive.platinumVolumeName ?? volumeId);
}

/** A config grant stored as the share route stores it. */
const grant = (w: Workspace, path: string, principal: { type: 'user' | 'agent'; id: string }, level: 'read' | 'write' | 'manage') =>
  withConfigGrantLock(w.projectId, () => setConfigGrant({ accountId: w.accountId, projectId: w.projectId, path, principal, level, source: 'manual', grantedBy: w.owner }));

const READS_FILES = ['project.read', 'project.file.read'];

describe('sharing a config path', () => {
  test('the owner shares an agent file with a person and an agent; it reads back with the role rule as general access; only config rows (T7)', async () => {
    const { w, put, get } = await sharing();
    const member = await person(w, { actions: READS_FILES });
    const toPerson = await put(w, { path: '/Config/agents/writer.yaml', principalType: 'user', principalId: member.userId, level: 'read' });
    expect(toPerson.status).toBe(200);
    const toAgent = await put(w, { path: '/Config/agents/writer.yaml', principalType: 'agent', principalId: 'drafter', level: 'write' });
    expect(toAgent.status).toBe(200);

    const read = await get(w, '/Config/agents/writer.yaml');
    expect(read.status).toBe(200);
    const body = read.body as unknown as Access;
    expect(body).toMatchObject({ path: '/Config/agents/writer.yaml', access: 'manage', grantable: true, generalAccess: { action: 'project.agent.write', level: 'manage', others: 'read' } });
    const own = body.grants.filter((g) => g.path === '/Config/agents/writer.yaml' && !g.system);
    // writer keeps its own seed row on its own file (AD56), beside its /Config/agents manage.
    expect(own.map((g) => [g.principalType, g.principalType === 'agent' ? g.label : g.principalId, g.level, g.inherited]).sort()).toEqual([
      ['agent', 'drafter', 'write', false],
      ['agent', 'writer', 'read', false],
      ['user', member.userId, 'read', false],
    ]);
    // The seed rows on /Config/agents are inherited.
    expect(body.grants.some((g) => g.path === '/Config/agents' && g.inherited && g.label === 'writer' && g.level === 'manage')).toBe(true);
    expect((toPerson.body as { grantId: string }).grantId).toBe(own.find((g) => g.principalType === 'user')!.grantId);

    // Config rows only, never a Files grant of a config tree path.
    const [files] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from kortix.role_assignments
       where object_type = 'folder' and scope_id::text = ${w.projectId} and split_part(object_id, '/', 2) in ('Agents', 'Skills', 'Config')`);
    expect(files!.n).toBe(0);
    expect((await configRows(w)).filter((r) => r.path === '/Config/agents/writer.yaml' && r.source === 'manual').map((r) => [r.who, r.level]).sort()).toEqual([
      ['agent:drafter', 'write'],
      [`user:${member.userId}`, 'read'],
    ]);

    // A team of the account; /Config's general access is project.file.write at write. A plain member (no
    // project.file.read) reads nothing in /Config and /Config/skills by the role rule: `others` says none there (A2.11).
    // The owner manages /Config: stored general access gives owners and admins manage on every config path (AD43).
    const [team] = await db.insert(accountGroups).values({ accountId: w.accountId, name: 'Synthetic team' }).returning({ groupId: accountGroups.groupId });
    await db.insert(accountGroupMembers).values({ groupId: team!.groupId, userId: member.userId });
    expect((await put(w, { path: '/Config', principalType: 'group', principalId: team!.groupId, level: 'write' })).status).toBe(200);
    expect((await get(w, '/Config')).body).toMatchObject({ access: 'manage', generalAccess: { action: 'project.file.write', level: 'write', others: 'none' } });
    expect((await get(w, '/Config/skills')).body).toMatchObject({ generalAccess: { action: 'project.skill.write', level: 'write', others: 'none' } });
    expect((await get(w, '/Config/agents')).body).toMatchObject({ generalAccess: { action: 'project.agent.write', level: 'manage', others: 'read' } });
  });

  test('who may share: manage there, or an owner or admin; write → 403; a session never shares', async () => {
    const { w, put, get, del } = await sharing();
    const target = await person(w, { actions: READS_FILES });
    const body = (path: string) => ({ path, principalType: 'user', principalId: target.userId, level: 'read' });

    // A manager writes agents: manage on /Config/agents (the role rule); writes /Config only.
    const manager = await person(w, { projectRole: 'manager' });
    expect((await put(manager.w, body('/Config/agents/writer.yaml'))).status).toBe(200);
    expect((await put(manager.w, body('/Config/kortix.yaml'))).status).toBe(403);
    // An account admin with no project role shares everywhere (AD18).
    const admin = await person(w, { actions: ['project.read'] }, 'admin');
    expect((await put(admin.w, body('/Config/kortix.yaml'))).status).toBe(200);
    // The owner writes /Config/kortix.yaml (not manage) and still shares it.
    expect((await put(w, body('/Config/skills/triage'))).status).toBe(200);

    // A shared write is not manage; a shared manage is.
    const writer = await person(w, { actions: READS_FILES });
    const manages = await person(w, { actions: READS_FILES });
    await grant(w, '/Config/agents/drafter.yaml', { type: 'user', id: writer.userId }, 'write');
    await grant(w, '/Config/agents/drafter.yaml', { type: 'user', id: manages.userId }, 'manage');
    const refused = await put(writer.w, body('/Config/agents/drafter.yaml'));
    expect([refused.status, refused.body.message ?? refused.body.error]).toEqual([403, 'You cannot change who has access to this path']);
    // The refusal names one code (share_needs_manage); the rest of the body is as before.
    const REFUSED = { error: true, message: 'You cannot change who has access to this path', status: 403, code: 'share_needs_manage' };
    expect(refused.body).toEqual(REFUSED);
    // Stopping a share below manage: the same refusal.
    const theirs = ((await get(w, '/Config/agents/drafter.yaml')).body as unknown as Access).grants.find((g) => g.principalType === 'user' && g.principalId === manages.userId)!;
    const unshared = await del(writer.w, theirs.grantId);
    expect([unshared.status, unshared.body]).toEqual([403, REFUSED]);
    expect((await put(manages.w, body('/Config/agents/drafter.yaml'))).status).toBe(200);
    // ...on that file only. IAM closes every agent to a member-tier role no agent grant names (the read scope):
    // an agent file no config grant opens to them is not theirs to see (404).
    expect((await put(manages.w, body('/Config/agents/reader.yaml'))).status).toBe(404);

    // project.read only: /Config is not theirs to see; nor is an agent file, until IAM opens the agent to them.
    const viewer = await person(w, { actions: ['project.read'] });
    expect((await get(viewer.w, '/Config/agents/writer.yaml')).status).toBe(404);
    expect((await get(viewer.w, '/Config')).status).toBe(404);
    expect((await put(viewer.w, body('/Config'))).status).toBe(404);
    expect((await put(viewer.w, body('/Config/agents/writer.yaml'))).status).toBe(404);

    // A session never shares, even one whose agent manages /Config/agents.
    const { bearer } = await fx.agentSession(w, w.owner, LISTS.writer!, 'writer');
    const fromSession = await put(bearer, body('/Config/agents/writer.yaml'));
    expect([fromSession.status, fromSession.body.code]).toEqual([403, 'session_cannot_share']);
    const someGrant = ((await get(w, '/Config/agents/drafter.yaml')).body as unknown as Access).grants.find((g) => g.principalType === 'user')!;
    expect((await del(bearer, someGrant.grantId)).body.code).toBe('session_cannot_share');
    const myKortix = await fx.myKortixSession(w, w.owner);
    expect((await put(myKortix.bearer, body('/Config/agents/writer.yaml'))).body.code).toBe('session_cannot_share');

    // IAM opens `writer` to the viewer (an agent grant): its file reads (project.read reads every agent's view), and they still cannot share it.
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'writer', principalType: 'member', principalId: viewer.userId, grantedBy: w.owner });
    clearAuthorizeCaches();
    expect((await get(viewer.w, '/Config/agents/writer.yaml')).body).toMatchObject({ access: 'read' });
    expect((await put(viewer.w, body('/Config/agents/writer.yaml'))).status).toBe(403);
  });

  test('refusals: a path the config does not hold, an unknown agent → 404; an unknown person or team → 400 grantee_not_in_workspace; a Files folder shared with a person → a Files grant, never a config one (A2.10)', async () => {
    const { w, put } = await sharing();
    const member = await person(w, { actions: READS_FILES });
    const share = (path: string, principalType: string, principalId: string) => put(w, { path, principalType, principalId, level: 'read' });
    expect((await share('/Config/agents/nobody.yaml', 'user', member.userId)).status).toBe(404);
    expect((await share('/Config/workflows', 'user', member.userId)).status).toBe(404);
    expect((await share('/Config/skills/nobody', 'user', member.userId)).status).toBe(404);
    expect((await share('/Config/agents/writer.yaml', 'agent', 'nobody')).status).toBe(404);
    for (const type of ['user', 'group'] as const) {
      const unknown = await share('/Config/agents/writer.yaml', type, crypto.randomUUID());
      expect([unknown.status, unknown.body.code]).toEqual([400, 'grantee_not_in_workspace']);
      const notUuid = await share('/Config/agents/writer.yaml', type, 'not-a-uuid');
      expect([notUuid.status, notUuid.body.code]).toEqual([400, 'grantee_not_in_workspace']);
    }
    await folder(w, '/Shared');
    const files = await share('/Shared', 'user', member.userId);
    expect(files.status).toBe(200);
    expect((await configRows(w)).filter((r) => r.source === 'manual')).toEqual([]);
  });
});

describe('AD77: a share with an agent whose rules leave project.file.read out', () => {
  test('in /Config/skills or /Config → 422 agent_cannot_read_files and nothing written, seeded or not; its own file in /Config/agents → 200; an agent that reads files → 200', async () => {
    for (const state of ['seeded', 'unseeded'] as const) {
      const { w, put, del } = await sharing(state);
      for (const path of ['/Config/skills', '/Config/skills/triage', '/Config', '/Config/kortix.yaml']) {
        const refused = await put(w, { path, principalType: 'agent', principalId: 'reader', level: 'read' });
        expect([state, path, refused.status, refused.body.code]).toEqual([state, path, 422, 'agent_cannot_read_files']);
      }
      expect((await configRows(w)).filter((r) => r.who === 'agent:reader' && r.source === 'manual')).toEqual([]);
      const own = await put(w, { path: '/Config/agents/reader.yaml', principalType: 'agent', principalId: 'reader', level: 'write' });
      const reads = await put(w, { path: '/Config/kortix.yaml', principalType: 'agent', principalId: 'drafter', level: 'read' });
      expect([state, own.status, reads.status]).toEqual([state, 200, 200]);
      for (const r of [own, reads]) expect((await del(w, (r.body as { grantId: string }).grantId)).status).toBe(204);
    }
  });
});

describe('a grantee must reach the workspace (400 grantee_not_in_workspace)', () => {
  test("an account member of the account's one workspace reaches it (membership is access): 200, and the grant survives a re-seed; in an account of several workspaces, no role on this one → 400", async () => {
    const { w, put } = await sharing();
    const accountOnly = await person(w, 'none');
    expect((await put(w, { path: '/Config/skills/triage', principalType: 'user', principalId: accountOnly.userId, level: 'read' })).status).toBe(200);
    // The re-seed prunes the grants of whoever no longer reaches the workspace: this member still reaches it.
    expect(await operatorPut(w.projectId, 'path_access', false)).toMatchObject({ status: 200 });
    expect(await operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 200, body: { enabled: true } });
    expect((await configRows(w)).filter((r) => r.who === `user:${accountOnly.userId}`).map((r) => [r.path, r.level, r.source])).toEqual([['/Config/skills/triage', 'read', 'manual']]);

    // An account of several workspaces (split_pending): an account member reaches only a workspace they hold a role on.
    const several = await sharing();
    await db.update(projects).set({ splitPending: true }).where(eq(projects.projectId, several.w.projectId));
    clearWorkspaceFacts();
    clearAuthorizeCaches();
    const elsewhere = await person(several.w, 'none');
    const outside = await several.put(several.w, { path: '/Config/skills/triage', principalType: 'user', principalId: elsewhere.userId, level: 'read' });
    expect([outside.status, outside.body.code, outside.body.message]).toEqual([
      400,
      'grantee_not_in_workspace',
      'This person has no access to this workspace. Add them to the workspace first, then share.',
    ]);
    expect((await configRows(several.w)).filter((r) => r.source === 'manual')).toEqual([]);
  });

  test('a team of another account → 400, no row; a custom role, a team grant and an account admin reach it → 200', async () => {
    const { w, put } = await sharing();
    const share = (principalType: 'user' | 'group', principalId: string) => put(w, { path: '/Config/skills/triage', principalType, principalId, level: 'read' });

    // A team of another account.
    const other = await workspaceAt('seeded');
    const [foreign] = await db.insert(accountGroups).values({ accountId: other.accountId, name: 'Synthetic foreign team' }).returning({ groupId: accountGroups.groupId });
    const team = await share('group', foreign!.groupId);
    expect([team.status, team.body.code]).toEqual([400, 'grantee_not_in_workspace']);
    expect((await configRows(w)).filter((r) => r.source === 'manual')).toEqual([]);

    // A custom project role, and a member of a team with a role on the project, reach it; so does an account admin.
    const custom = await person(w, { actions: READS_FILES });
    expect((await share('user', custom.userId)).status).toBe(200);
    const viaTeam = await person(w, 'none');
    const [own] = await db.insert(accountGroups).values({ accountId: w.accountId, name: 'Synthetic project team' }).returning({ groupId: accountGroups.groupId });
    await db.insert(accountGroupMembers).values({ groupId: own!.groupId, userId: viaTeam.userId });
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
      select ${w.accountId}::uuid, 'group', ${own!.groupId}::uuid, role_id, 'project', ${w.projectId}::uuid
        from kortix.roles where account_id is null and scope_type = 'project' and key = 'member'`);
    expect((await share('user', viaTeam.userId)).status).toBe(200);
    const admin = await person(w, 'none', 'admin');
    expect((await share('user', admin.userId)).status).toBe(200);
    expect((await share('group', own!.groupId)).status).toBe(200);
    expect((await configRows(w)).filter((r) => r.source === 'manual').map((r) => r.who).sort()).toEqual(
      [`group:${own!.groupId}`, `user:${admin.userId}`, `user:${custom.userId}`, `user:${viaTeam.userId}`].sort(),
    );
  });
});

describe('removing a config grant', () => {
  test("a person's grant → 204; the grant that holds a seeded agent's read → 204 (no 409 since A5.2); a write above a read → 204", async () => {
    const { w, put, get, del } = await sharing();
    const member = await person(w, { actions: READS_FILES });
    const { grantId } = (await put(w, { path: '/Config/skills/triage', principalType: 'user', principalId: member.userId, level: 'write' })).body as { grantId: string };
    expect((await del(w, grantId)).status).toBe(204);
    expect((await configRows(w)).some((r) => r.who === `user:${member.userId}`)).toBe(false);

    const grants = ((await get(w, '/Config/skills')).body as unknown as Access).grants;
    const drafterSkills = grants.find((g) => g.path === '/Config/skills' && g.label === 'drafter')!;
    expect(drafterSkills.level).toBe('read');
    // A write on a skill folder above the read goes.
    const raised = (await put(w, { path: '/Config/skills/triage', principalType: 'agent', principalId: 'drafter', level: 'write' })).body as { grantId: string };
    expect((await del(w, raised.grantId)).status).toBe(204);

    // The grant that holds drafter's read on /Config/skills goes too: its running sessions converge onto the narrower view.
    expect((await del(w, drafterSkills.grantId)).status).toBe(204);
    expect((await configRows(w)).some((r) => r.who === 'agent:drafter' && r.path === '/Config/skills')).toBe(false);

    // A person who only writes there cannot remove it.
    const writer = await person(w, { actions: READS_FILES });
    await grant(w, '/Config/skills/triage', { type: 'user', id: writer.userId }, 'write');
    const again = (await put(w, { path: '/Config/skills/triage', principalType: 'user', principalId: member.userId, level: 'read' })).body as { grantId: string };
    expect((await del(writer.w, again.grantId)).status).toBe(403);
  });

  test('not seeded: an agent grant goes (the live rule still reads every path)', async () => {
    const { w, put, del } = await sharing('unseeded');
    const { grantId } = (await put(w, { path: '/Config/skills', principalType: 'agent', principalId: 'drafter', level: 'read' })).body as { grantId: string };
    expect((await del(w, grantId)).status).toBe(204);
  });
});

describe('/Project and the flag (A2.7)', () => {
  test('path_access on: /Project is shared like any folder; off: refused, and a config path is a Files path', async () => {
    const on = await sharing();
    expect(((await on.get(on.w, '/Project')).body as unknown as Access).grantable).toBe(true);
    await folder(on.w, '/Project/docs');
    expect((await on.put(on.w, { path: '/Project/docs', principalType: 'agent', principalId: 'writer', level: 'write' })).status).toBe(200);

    const off = await sharing('off');
    expect(((await off.get(off.w, '/Project')).body as unknown as Access).grantable).toBe(false);
    const refused = await off.put(off.w, { path: '/Project/docs', principalType: 'agent', principalId: 'writer', level: 'write' });
    expect([refused.status, refused.body.code]).toEqual([400, 'project_folder_not_shareable']);
    // Off, /Config/agents is no config path: a person is never a Files principal.
    const member = await person(off.w, { actions: READS_FILES });
    expect((await off.put(off.w, { path: '/Config/agents/writer.yaml', principalType: 'user', principalId: member.userId, level: 'read' })).status).toBe(400);
    expect(await configRows(off.w)).toEqual([]);
  });
});

describe('the read scope decides the share routes too (Q4): a path the caller cannot see is 404, and /Config/agents is never theirs to share', () => {
  test('a member with project.agent.write, to whom IAM closes `reader`: 404 on its file for list, share and remove; /Config/agents writes, never manages', async () => {
    // The live role rule (seeded before general access): the member's role, made after the switch, writes agents.
    const { w, put, get, del } = await sharing('seeded-live');
    // `reader` is granted to the owner only: IAM closes it to every other member.
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'reader', principalType: 'member', principalId: w.owner, grantedBy: w.owner });
    clearAuthorizeCaches();
    const member = await person(w, { actions: ['project.read', 'project.file.read', 'project.agent.write'] });
    // IAM opens `writer` to the member (an agent grant); `reader` stays closed to them.
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'writer', principalType: 'member', principalId: member.userId, grantedBy: w.owner });
    clearAuthorizeCaches();
    const self = (path: string) => ({ path, principalType: 'user', principalId: member.userId, level: 'manage' });

    expect((await get(member.w, '/Config/agents/reader.yaml')).status).toBe(404);
    expect((await put(member.w, self('/Config/agents/reader.yaml'))).status).toBe(404);
    const other = await person(w, { actions: READS_FILES });
    const { grantId } = (await put(w, { path: '/Config/agents/reader.yaml', principalType: 'user', principalId: other.userId, level: 'read' })).body as { grantId: string };
    expect((await del(member.w, grantId)).status).toBe(404);
    // An agent IAM opens: its file is the member's to manage (the role rule).
    expect((await get(member.w, '/Config/agents/writer.yaml')).body).toMatchObject({ access: 'manage' });
    // /Config/agents holds `reader`: the role rule gives write there, never manage, so no self-share of the folder.
    expect((await get(member.w, '/Config/agents')).body).toMatchObject({ access: 'write' });
    expect((await put(member.w, self('/Config/agents'))).status).toBe(403);
    expect((await configRows(w)).some((r) => r.who === `user:${member.userId}`)).toBe(false);
    // The owner, whom IAM closes nothing to, still lists and shares it.
    expect((await get(w, '/Config/agents/reader.yaml')).status).toBe(200);
    // A grant that opens the agent to the member opens the path, as on a read.
    await grant(w, '/Config/agents/reader.yaml', { type: 'user', id: member.userId }, 'read');
    expect((await get(member.w, '/Config/agents/reader.yaml')).body).toMatchObject({ access: 'read' });
  });
});

describe('removing a person from the project takes their config grants (item 3)', () => {
  test('a member with manage on /Config/agents, removed and added back as a member: no config row, no manage on /Config/agents', async () => {
    const { w, put, get } = await sharing();
    const member = await person(w, { projectRole: 'member' });
    const shared = await put(w, { path: '/Config/agents', principalType: 'user', principalId: member.userId, level: 'manage' });
    expect(shared.status).toBe(200);
    const { grantId } = shared.body as { grantId: string };
    expect((await get(member.w, '/Config/agents')).body).toMatchObject({ access: 'manage' });

    expect((await call(w, 'DELETE', `/v1/projects/${w.projectId}/access/${member.userId}`)).status).toBe(200);
    expect((await configRows(w)).some((r) => r.who === `user:${member.userId}`)).toBe(false);
    // One audited revoke, by the person who removed them.
    const [revoked] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from kortix.audit_events
       where account_id = ${w.accountId} and action = 'iam.assignment.revoked' and resource_id = ${grantId}`);
    expect(revoked!.n).toBe(1);
    expect((await call(w, 'PUT', `/v1/projects/${w.projectId}/access/${member.userId}`, { role: 'member' })).status).toBe(200);
    clearAuthorizeCaches();
    expect((await get(member.w, '/Config/agents')).body).toMatchObject({ access: 'read' });
    // No grant opens an agent file to them again: a member-tier role sees none (404), and shares none.
    expect((await put(member.w, { path: '/Config/agents/writer.yaml', principalType: 'user', principalId: member.userId, level: 'manage' })).status).toBe(404);
    expect((await put(member.w, { path: '/Config/agents', principalType: 'user', principalId: member.userId, level: 'manage' })).status).toBe(403);
  });
});

describe('a person who stops reaching the workspace through a team loses their config shares (Strix 3)', () => {
  /** An account of several workspaces (split_pending), and a person who reaches `w` only through a new team with the member role on it. */
  async function viaTeamOnly() {
    const s = await sharing();
    await db.update(projects).set({ splitPending: true }).where(eq(projects.projectId, s.w.projectId));
    clearWorkspaceFacts();
    clearAuthorizeCaches();
    const member = await person(s.w, 'none');
    const [team] = await db.insert(accountGroups).values({ accountId: s.w.accountId, name: 'Synthetic reach team' }).returning({ groupId: accountGroups.groupId });
    await db.insert(accountGroupMembers).values({ groupId: team!.groupId, userId: member.userId });
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
      select ${s.w.accountId}::uuid, 'group', ${team!.groupId}::uuid, role_id, 'project', ${s.w.projectId}::uuid
        from kortix.roles where account_id is null and scope_type = 'project' and key = 'member'`);
    clearAuthorizeCaches();
    expect((await s.put(s.w, { path: '/Config/skills/triage', principalType: 'user', principalId: member.userId, level: 'read' })).status).toBe(200);
    const held = async () => (await configRows(s.w)).filter((r) => r.who === `user:${member.userId}`).map((r) => [r.path, r.level]);
    expect(await held()).toEqual([['/Config/skills/triage', 'read']]);
    return { ...s, member, teamId: team!.groupId, held };
  }

  test('removed from the team: the share goes; added back to the team: it does not count again', async () => {
    const { w, member, teamId, held } = await viaTeamOnly();
    const removed = await call(w, 'DELETE', `/v1/accounts/${w.accountId}/iam/groups/${teamId}/members/${member.userId}`);
    expect([removed.status, removed.body.removed]).toEqual([200, true]);
    expect(await held()).toEqual([]);
    await db.insert(accountGroupMembers).values({ groupId: teamId, userId: member.userId });
    clearAuthorizeCaches();
    expect(await held()).toEqual([]);
  });

  test('the team deleted: the share goes', async () => {
    const { w, teamId, held } = await viaTeamOnly();
    const deleted = await call(w, 'DELETE', `/v1/accounts/${w.accountId}/iam/groups/${teamId}`);
    expect([deleted.status, deleted.body.deleted]).toEqual([200, true]);
    expect(await held()).toEqual([]);
  });

  test('removed from a team while a role of their own still reaches the workspace: the share stays', async () => {
    const { w, member, teamId, held } = await viaTeamOnly();
    await insertIntoView(db, projectMembers, { accountId: w.accountId, projectId: w.projectId, userId: member.userId, projectRole: 'member' });
    expect((await call(w, 'DELETE', `/v1/accounts/${w.accountId}/iam/groups/${teamId}/members/${member.userId}`)).status).toBe(200);
    expect(await held()).toEqual([['/Config/skills/triage', 'read']]);
  });
});

describe("a prompt in the agents folder takes its agent file's access (item 2)", () => {
  test('/Config/agents/writer.md lists the access of /Config/agents/writer.yaml; a share of it is 400 naming that file', async () => {
    const { w, put, get } = await sharing('seeded', { ...CONFIG, 'agents/writer/prompt.md': 'Synthetic prompt.\n' });
    const member = await person(w, { actions: READS_FILES });
    const listed = await get(w, '/Config/agents/writer/prompt.md');
    expect(listed.status).toBe(200);
    const agentFile = (await get(w, '/Config/agents/writer.yaml')).body as unknown as Access;
    const prompt = listed.body as unknown as Access;
    expect(prompt.access).toBe(agentFile.access);
    expect(prompt.generalAccess).toEqual(agentFile.generalAccess);
    expect(prompt.grants.map((g) => g.grantId).sort()).toEqual(agentFile.grants.map((g) => g.grantId).sort());
    const refused = await put(w, { path: '/Config/agents/writer/prompt.md', principalType: 'user', principalId: member.userId, level: 'read' });
    expect([refused.status, refused.body.code, refused.body.message]).toEqual([400, 'config_path_follows_agent', 'Access to /Config/agents/writer/prompt.md follows /Config/agents/writer.yaml: share that instead.']);
    expect((await configRows(w)).some((r) => r.who === `user:${member.userId}`)).toBe(false);
  });
});

// The route's answer before config shares: the zod 400 of a schema whose principal is an agent only.
const BEFORE = {
  error: true,
  message: 'Validation failed',
  status: 400,
  issues: [{ code: 'invalid_value', values: ['agent'], path: ['principalType'], message: 'Invalid input: expected "agent"' }],
};

describe('path_access off: a share with a person answers as before config shares (item 7)', () => {

  test('a Files folder: the same 400 body, with no caller loaded (a Drive that does not exist answers it too)', async () => {
    const { w, put } = await sharing('off');
    const member = await person(w, { actions: READS_FILES });
    const body = { path: '/Sales', principalType: 'user', principalId: member.userId, level: 'read' };
    expect(await put(w, body)).toMatchObject({ status: 400, body: BEFORE });
    // Only the Drive's flag is read: an unknown Drive gives the validation answer, not a 404.
    expect(await call(w, 'PUT', `/v1/drives/${crypto.randomUUID()}/access`, body)).toMatchObject({ status: 400, body: BEFORE });
    expect(await call(w, 'PUT', `/v1/drives/${crypto.randomUUID()}/access`, { ...body, principalType: 'group' })).toMatchObject({ status: 400 });
  });

  test('a person outside the workspace (another account): the same 400 body, flag off or on, never the 404 of the Drive', async () => {
    const off = await sharing('off');
    const on = await sharing();
    const stranger = await workspaceAt('off');
    for (const { w, put } of [off, on]) {
      const drive = await ensureProjectDrive(w.accountId, w.projectId);
      for (const path of ['/Config/agents/writer.yaml', '/Config', '/Sales']) {
        const body = { path, principalType: 'user', principalId: stranger.owner, level: 'read' };
        expect(await call(stranger, 'PUT', `/v1/drives/${drive.driveId}/access`, body)).toMatchObject({ status: 400, body: BEFORE });
      }
      // A team too.
      expect(await put(stranger, { path: '/Config/agents/writer.yaml', principalType: 'group', principalId: crypto.randomUUID(), level: 'read' })).toMatchObject({ status: 400 });
    }
  });

  test('a config tree path with the flag off: the same 400 body; on, a person on a Files folder: a Files share (A2.10), never a config grant', async () => {
    const off = await sharing('off');
    const member = await person(off.w, { actions: READS_FILES });
    expect(await off.put(off.w, { path: '/Config/agents/writer.yaml', principalType: 'user', principalId: member.userId, level: 'read' })).toMatchObject({ status: 400, body: BEFORE });
    const on = await sharing();
    const onMember = await person(on.w, { actions: READS_FILES });
    await folder(on.w, '/Sales');
    expect(await on.put(on.w, { path: '/Sales', principalType: 'user', principalId: onMember.userId, level: 'read' })).toMatchObject({ status: 200 });
    expect((await configRows(on.w)).some((r) => r.who === `user:${onMember.userId}`)).toBe(false);
  });
});

describe('removing a person while the flag is off takes their config grants too (a seeded workspace)', () => {
  test('flag off: the config grant goes, the Drive share with them stays; added back with the flag on again, no manage on /Config/agents', async () => {
    const { w, get } = await sharing();
    const member = await person(w, { projectRole: 'member' });
    await grant(w, '/Config/agents', { type: 'user', id: member.userId }, 'manage');
    expect((await get(member.w, '/Config/agents')).body).toMatchObject({ access: 'manage' });
    expect(await operatorPut(w.projectId, 'path_access', false)).toMatchObject({ status: 200 });

    expect((await call(w, 'DELETE', `/v1/projects/${w.projectId}/access/${member.userId}`)).status).toBe(200);
    expect((await configRows(w)).some((r) => r.who === `user:${member.userId}`)).toBe(false);

    expect((await call(w, 'PUT', `/v1/projects/${w.projectId}/access/${member.userId}`, { role: 'member' })).status).toBe(200);
    expect(await operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 200, body: { enabled: true } });
    clearAuthorizeCaches();
    expect((await get(member.w, '/Config/agents')).body).toMatchObject({ access: 'read' });
  });
});

describe('stored general access on the share routes (A2.12, AD40)', () => {
  /** The general rows of an access view as `audience path level source inherited`, sorted. */
  const rowsOf = (access: Access) =>
    (access.general ?? []).map((r) => `${r.principalType === 'role' ? `role:${r.label}` : 'workspace'} ${r.path} ${r.level} ${r.source}${r.inherited ? ' inherited' : ''}`).sort();

  test('GET lists the general rows on the path and above it, each with its id, label and source; the deprecated generalAccess is derived from them', async () => {
    const { w, get } = await sharing();
    const agents = (await get(w, '/Config/agents')).body as unknown as Access;
    // The Manager role's /Config row is above /Config/agents (AD81): inherited there.
    // The workspace's "Can list" row on /Config (AD82) is inherited there too.
    expect(rowsOf(agents)).toEqual(['role:Manager /Config write seed inherited', 'role:Manager /Config/agents manage seed', 'workspace /Config list seed inherited', 'workspace /Config/agents read seed']);
    expect(agents.general!.find((r) => r.principalType === 'workspace')).toMatchObject({ principalId: null, label: 'Everyone in the workspace' });
    expect(agents.generalAccess).toEqual({ action: 'project.agent.write', level: 'manage', others: 'read' });
    // Below an area folder: the same rows, inherited.
    expect(rowsOf((await get(w, '/Config/agents/writer.yaml')).body as unknown as Access)).toEqual([
      'role:Manager /Config write seed inherited',
      'role:Manager /Config/agents manage seed inherited',
      'workspace /Config list seed inherited',
      'workspace /Config/agents read seed inherited',
    ]);
    // /Config: the workspace row is "Can list" (AD82: a plain member sees the names and opens nothing there), `others` none.
    const cfg = (await get(w, '/Config')).body as unknown as Access;
    expect(rowsOf(cfg)).toEqual(['role:Manager /Config write seed', 'workspace /Config list seed']);
    expect(cfg.generalAccess).toMatchObject({ others: 'none' });
    // Seeded before general access: no `general`, the role rule as before.
    const live = await sharing('seeded-live');
    expect('general' in ((await live.get(live.w, '/Config/agents')).body as Record<string, unknown>)).toBe(false);
  });

  test('the owner sets everyone to write on /Config/agents (no principal id): 200, a manual row in place of the seed one; a plain member then writes there; DELETE takes it, and the member no longer opens /Config/agents', async () => {
    const { w, put, get, del } = await sharing();
    // IAM's agent scope closes each agent file to a plain member (no agent grant): the member reads the folder.
    const member = await person(w, { projectRole: 'member' });
    expect((await get(member.w, '/Config/agents')).body).toMatchObject({ access: 'read' });
    const set = await put(w, { path: '/Config/agents', principalType: 'workspace', level: 'write' });
    expect(set.status).toBe(200);
    const { grantId } = set.body as { grantId: string };
    expect(rowsOf((await get(w, '/Config/agents')).body as unknown as Access)).toEqual([
      'role:Manager /Config write seed inherited',
      'role:Manager /Config/agents manage seed',
      'workspace /Config list seed inherited',
      'workspace /Config/agents write manual',
    ]);
    expect((await get(member.w, '/Config/agents')).body).toMatchObject({ access: 'write' });
    // A workspace row below an area folder: any config path takes one (make one agent workspace-wide).
    expect((await put(w, { path: '/Config/skills/triage', principalType: 'workspace', level: 'read' })).status).toBe(200);
    expect((await get(member.w, '/Config/skills/triage')).body).toMatchObject({ access: 'read' });
    expect((await get(member.w, '/Config/skills')).status).toBe(404);
    expect((await del(w, grantId)).status).toBe(204);
    expect((await get(member.w, '/Config/agents')).status).toBe(404);
    expect(rowsOf((await get(w, '/Config/agents')).body as unknown as Access)).toEqual(['role:Manager /Config write seed inherited', 'role:Manager /Config/agents manage seed', 'workspace /Config list seed inherited']);
  });

  test("a role row by key or id on /Config or an area folder: 200, the role's holders get it at once; deeper → 400 general_role_top_folder_only; an unknown role → 404; a system role other than manager → 404", async () => {
    const { w, put, get } = await sharing();
    const reader = await person(w, { actions: READS_FILES });
    const [custom] = await db.execute<{ role_id: string; key: string }>(sql`
      select r.role_id, r.key from kortix.role_assignments ra join kortix.roles r on r.role_id = ra.role_id
       where ra.principal_type = 'user' and ra.principal_id = ${reader.userId} and r.account_id is not null`);
    // A role made after the switch gets the workspace's general access (none in /Config/skills) until a row of its own: by its key.
    expect((await get(reader.w, '/Config/skills/triage')).status).toBe(404);
    expect((await put(w, { path: '/Config/skills', principalType: 'role', principalId: custom!.key, level: 'write' })).status).toBe(200);
    expect((await get(reader.w, '/Config/skills/triage')).body).toMatchObject({ access: 'write' });
    // By id: the system Manager role to read on /Config.
    const [manager] = await db.execute<{ role_id: string }>(sql`select role_id from kortix.roles where account_id is null and scope_type = 'project' and key = 'manager'`);
    expect((await put(w, { path: '/Config', principalType: 'role', principalId: manager!.role_id, level: 'read' })).status).toBe(200);
    // Beside the workspace's "Can list" row (AD82).
    expect((await generalRows(w)).filter((r) => r.path === '/Config')).toEqual([
      { who: 'role:manager', path: '/Config', level: 'read', source: 'manual' },
      { who: 'workspace', path: '/Config', level: 'list', source: 'seed' },
    ]);
    // The refusals: below an area folder; an unknown key; a system role a row may not name; nothing written.
    const before = await generalRows(w);
    expect(await put(w, { path: '/Config/skills/triage', principalType: 'role', principalId: custom!.key, level: 'write' })).toMatchObject({ status: 400, body: { code: 'general_role_top_folder_only' } });
    expect((await put(w, { path: '/Config/skills', principalType: 'role', principalId: 'no-such-role', level: 'write' })).status).toBe(404);
    const [member] = await db.execute<{ role_id: string }>(sql`select role_id from kortix.roles where account_id is null and scope_type = 'project' and key = 'member'`);
    expect((await put(w, { path: '/Config/skills', principalType: 'role', principalId: member!.role_id, level: 'write' })).status).toBe(404);
    expect((await put(w, { path: '/Config/skills', principalType: 'role', principalId: 'member', level: 'write' })).status).toBe(404);
    // A role of another account.
    const other = await sharing();
    const outsider = await person(other.w, { actions: READS_FILES });
    const [foreign] = await db.execute<{ role_id: string }>(sql`
      select ra.role_id from kortix.role_assignments ra join kortix.roles r on r.role_id = ra.role_id
       where ra.principal_type = 'user' and ra.principal_id = ${outsider.userId} and r.account_id is not null`);
    expect((await put(w, { path: '/Config/skills', principalType: 'role', principalId: foreign!.role_id, level: 'write' })).status).toBe(404);
    expect(await generalRows(w)).toEqual(before);
  });

  test("a role audience is the system Manager role or a custom role of this account: every other system role, by id or key → 404; another account's custom role → 404 by id, whatever its key (this account's, or manager), and a shared key names this account's role", async () => {
    const { w, put } = await sharing();
    /** The role a manual role row on `path` names. */
    const roleRow = (path: string) =>
      db.execute<{ principal_id: string }>(sql`
        select principal_id::text from kortix.role_assignments
         where principal_type = 'role' and object_type = 'config' and scope_id::text = ${w.projectId} and object_id = ${path} and source = 'manual'`);
    const before = await generalRows(w);
    // Every system role but the project Manager role: by id, and by key (the account owner, admin and member roles, the
    // project member, agent-user and folder roles).
    const system = await db.execute<{ role_id: string; key: string; scope_type: string }>(sql`
      select role_id::text, key, scope_type from kortix.roles where account_id is null order by scope_type, key`);
    const others = system.filter((r) => !(r.scope_type === 'project' && r.key === 'manager'));
    expect(others.map((r) => `${r.scope_type}:${r.key}`)).toContain('project:member');
    for (const r of others) {
      const byId = (await put(w, { path: '/Config/skills', principalType: 'role', principalId: r.role_id, level: 'write' })).status;
      const byKey = r.key === 'manager' ? 404 : (await put(w, { path: '/Config/skills', principalType: 'role', principalId: r.key, level: 'write' })).status;
      expect(`${r.scope_type}:${r.key} ${byId} ${byKey}`).toBe(`${r.scope_type}:${r.key} 404 404`);
    }
    // A custom role of this account, and one of another account with the same key; and one only the other account has.
    const mine = await person(w, { actions: READS_FILES });
    const [own] = await db.execute<{ role_id: string; key: string }>(sql`
      select r.role_id::text, r.key from kortix.role_assignments ra join kortix.roles r on r.role_id = ra.role_id
       where ra.principal_type = 'user' and ra.principal_id = ${mine.userId} and r.account_id is not null`);
    const other = await sharing();
    const twin = crypto.randomUUID();
    const alone = crypto.randomUUID();
    const foreignManager = crypto.randomUUID();
    await db.insert(iamRoles).values([
      { roleId: twin, accountId: other.w.accountId, key: own!.key, name: 'Synthetic twin role', scopeType: 'project' },
      { roleId: alone, accountId: other.w.accountId, key: `other-${alone.slice(0, 8)}`, name: 'Synthetic foreign role', scopeType: 'project' },
      // A custom role of another account whose key is the system Manager role's: still another account's role.
      { roleId: foreignManager, accountId: other.w.accountId, key: 'manager', name: 'Synthetic foreign manager', scopeType: 'project' },
    ]);
    expect((await put(w, { path: '/Config/skills', principalType: 'role', principalId: twin, level: 'write' })).status).toBe(404);
    expect((await put(w, { path: '/Config/skills', principalType: 'role', principalId: foreignManager, level: 'write' })).status).toBe(404);
    expect((await put(w, { path: '/Config/skills', principalType: 'role', principalId: alone, level: 'write' })).status).toBe(404);
    expect((await put(w, { path: '/Config/skills', principalType: 'role', principalId: `other-${alone.slice(0, 8)}`, level: 'write' })).status).toBe(404);
    expect(await generalRows(w)).toEqual(before);
    // The shared key names this account's role only.
    expect((await put(w, { path: '/Config/skills', principalType: 'role', principalId: own!.key, level: 'write' })).status).toBe(200);
    expect((await roleRow('/Config/skills')).map((r) => r.principal_id)).toEqual([own!.role_id]);
    // The system Manager role, by key and by id.
    const manager = system.find((r) => r.scope_type === 'project' && r.key === 'manager')!;
    expect((await put(w, { path: '/Config', principalType: 'role', principalId: 'manager', level: 'read' })).status).toBe(200);
    expect((await put(w, { path: '/Config/agents', principalType: 'role', principalId: manager.role_id, level: 'write' })).status).toBe(200);
    expect((await roleRow('/Config')).map((r) => r.principal_id)).toEqual([manager.role_id]);
  });

  test('who may set it: manage there or an owner or admin; write → 403 share_needs_manage; a session → 403; a key outside its scope → 403; seeded before general access → 409', async () => {
    const { w, put } = await sharing();
    const body = { path: '/Config/agents', principalType: 'workspace', level: 'write' };
    const before = await generalRows(w);
    // A plain member reads /Config/agents; a person with a write grant on /Config/skills writes it, never manages it.
    expect(await put((await person(w, { projectRole: 'member' })).w, body)).toMatchObject({ status: 403, body: { code: 'share_needs_manage' } });
    const writer = await person(w, { projectRole: 'member' });
    await grant(w, '/Config/skills', { type: 'user', id: writer.userId }, 'write');
    expect(await put(writer.w, { ...body, path: '/Config/skills' })).toMatchObject({ status: 403, body: { code: 'share_needs_manage' } });
    // A session never sets it, the owner's own included.
    const { bearer } = await fx.agentSession(w, w.owner, LISTS.writer!, 'writer');
    expect(await put(bearer, body)).toMatchObject({ status: 403, body: { code: 'session_cannot_share' } });
    expect(await put((await fx.myKortixSession(w, w.owner)).bearer, body)).toMatchObject({ status: 403, body: { code: 'session_cannot_share' } });
    // The owner's workspace key whose scope lacks the path's write action (it writes files, not agents).
    const scoped = { ...w, token: (await createAccountToken({ accountId: w.accountId, userId: w.owner, projectId: w.projectId, name: 'synthetic-scoped', scopes: { permissions: ['project.read', 'project.file.read', 'project.file.write'] } })).secretKey } as Workspace;
    expect(await put(scoped, body)).toMatchObject({ status: 403, body: { code: 'key_scope_insufficient' } });
    expect(await generalRows(w)).toEqual(before);
    // An account admin with no project role and a project manager on /Config/agents (the Manager row): 200.
    expect((await put((await person(w, 'none', 'admin')).w, body)).status).toBe(200);
    expect((await put((await person(w, { projectRole: 'manager' })).w, { ...body, level: 'read' })).status).toBe(200);
    // Seeded before general access: nothing stored to edit.
    const live = await sharing('seeded-live');
    expect(await live.put(live.w, body)).toMatchObject({ status: 409, body: { code: 'general_access_not_stored' } });
    expect(await generalRows(live.w)).toEqual([]);
  });

  test('a workspace or role body on a Files folder, or with the flag off: the 400 of the agent-only schema (principalType; principalId when absent), nothing written', async () => {
    const { w, put } = await sharing();
    // No principalId: the agent-only schema also names it (as it did before config shares).
    const issuesOf = (r: { status: number; body: Record<string, unknown> }) => [r.status, (r.body.issues as Array<{ path: string[]; values?: string[] }>).map((i) => [i.path[0], i.values ?? null])];
    const agentOnly = [400, [['principalType', ['agent']], ['principalId', null]]];
    expect(issuesOf(await put(w, { path: '/Sales', principalType: 'workspace', level: 'read' }))).toEqual(agentOnly);
    const off = await sharing('off');
    expect(issuesOf(await off.put(off.w, { path: '/Config/agents', principalType: 'workspace', level: 'read' }))).toEqual(agentOnly);
    expect(await off.put(off.w, { path: '/Config/agents', principalType: 'role', principalId: 'manager', level: 'read' })).toMatchObject({ status: 400, body: BEFORE });
    expect(await generalRows(off.w)).toEqual([]);
  });

  test('the account IAM listing names no role row: a general access row is no principal there', async () => {
    const { w } = await sharing();
    expect((await generalRows(w)).some((r) => r.who.startsWith('role:'))).toBe(true);
    const listed = await call(w, 'GET', `/v1/accounts/${w.accountId}/iam/assignments`);
    expect(listed.status).toBe(200);
    const assignments = (listed.body.assignments ?? []) as Array<{ principal_type: string }>;
    expect(assignments.length).toBeGreaterThan(0);
    expect(assignments.some((a) => a.principal_type === 'role')).toBe(false);
  });
});

describe('the account IAM assignment routes and a config row (Strix review 2)', () => {
  /** Every config row of `w` on `path`: the general access rows (`project`, `role`) and the config grants. */
  const rowsOn = (w: Workspace, path: string) =>
    db.execute<{ assignment_id: string; principal_type: string; source: string }>(sql`
      select assignment_id::text, principal_type, source from kortix.role_assignments
       where object_type = 'config' and scope_id::text = ${w.projectId} and object_id = ${path} order by principal_type, assignment_id`);
  const stored = async (id: string) =>
    (await db.execute<{ n: number }>(sql`select count(*)::int as n from kortix.role_assignments where assignment_id = ${id}::uuid`))[0]!.n === 1;
  const revoke = (as: Workspace, id: string) => call(as, 'DELETE', `/v1/accounts/${as.accountId}/iam/assignments/${id}`);
  const REFUSED = { status: 403, body: { code: 'config_access_via_drive' } };

  test('a project Manager: DELETE of a general access row or a config grant → 403 config_access_via_drive and the row stays, where it writes (/Config/skills, /Config) and where it manages (/Config/agents); the Drive route decides as before', async () => {
    const { w, put, del } = await sharing();
    const manager = await person(w, { projectRole: 'manager' });
    const member = await person(w, { actions: READS_FILES });
    await grant(w, '/Config', { type: 'user', id: member.userId }, 'read');
    expect((await put(w, { path: '/Config/skills', principalType: 'agent', principalId: 'drafter', level: 'read' })).status).toBe(200);
    await grant(w, '/Config/agents/writer.yaml', { type: 'user', id: member.userId }, 'read');
    const general = (rows: Awaited<ReturnType<typeof rowsOn>>) => rows.filter((r) => r.principal_type === 'project' || r.principal_type === 'role');
    const onConfig = await rowsOn(w, '/Config');
    const onSkills = await rowsOn(w, '/Config/skills');
    const onAgents = await rowsOn(w, '/Config/agents');
    // The seed stored general access on /Config and /Config/agents; /Config/skills takes none of its own: the Manager
    // role's /Config write covers it (AD81). The config grants above are on the paths.
    expect(general(onConfig).length).toBeGreaterThan(0);
    expect(general(onSkills)).toEqual([]);
    expect(general(onAgents).length).toBeGreaterThan(0);
    const personOnConfig = onConfig.find((r) => r.principal_type === 'user')!;
    const agentOnSkills = onSkills.find((r) => r.principal_type === 'service_account')!;
    const [personOnAgentFile] = (await rowsOn(w, '/Config/agents/writer.yaml')).filter((r) => r.principal_type === 'user');
    const before = await generalRows(w);
    for (const row of [...general(onConfig), ...general(onSkills), ...general(onAgents), personOnConfig, agentOnSkills, personOnAgentFile!]) {
      expect(await revoke(manager.w, row.assignment_id)).toMatchObject(REFUSED);
      expect(await stored(row.assignment_id)).toBe(true);
    }
    expect(await generalRows(w)).toEqual(before);
    // The Drive route: manage on /Config/agents removes the grant there; write on /Config does not (403 share_needs_manage).
    expect((await del(manager.w, personOnAgentFile!.assignment_id)).status).toBe(204);
    expect(await stored(personOnAgentFile!.assignment_id)).toBe(false);
    expect(await del(manager.w, general(onConfig)[0]!.assignment_id)).toMatchObject({ status: 403, body: { code: 'share_needs_manage' } });
    expect(await del(manager.w, personOnConfig.assignment_id)).toMatchObject({ status: 403, body: { code: 'share_needs_manage' } });
    expect(await generalRows(w)).toEqual(before);
  });

  test('the owner: DELETE of a config row → 403 config_access_via_drive, the Drive route removes it; a row that is no config row is revoked as before', async () => {
    const { w, del } = await sharing();
    const member = await person(w, { actions: READS_FILES });
    await grant(w, '/Config', { type: 'user', id: member.userId }, 'read');
    const personOnConfig = (await rowsOn(w, '/Config')).find((r) => r.principal_type === 'user')!;
    // /Config's general access: the Manager role row (everyone else is at none there, so no workspace row).
    const generalOnConfig = (await rowsOn(w, '/Config')).find((r) => r.principal_type === 'project' || r.principal_type === 'role')!;
    for (const row of [personOnConfig, generalOnConfig]) {
      expect(await revoke(w, row.assignment_id)).toMatchObject(REFUSED);
      expect(await stored(row.assignment_id)).toBe(true);
    }
    expect((await del(w, personOnConfig.assignment_id)).status).toBe(204);
    expect((await del(w, generalOnConfig.assignment_id)).status).toBe(204);
    expect(await stored(personOnConfig.assignment_id)).toBe(false);
    expect(await stored(generalOnConfig.assignment_id)).toBe(false);
    // The member's custom project role: no config row, the route revokes it.
    const [custom] = await db.execute<{ assignment_id: string }>(sql`
      select ra.assignment_id::text from kortix.role_assignments ra join kortix.roles r on r.role_id = ra.role_id
       where ra.principal_type = 'user' and ra.principal_id = ${member.userId} and r.account_id is not null`);
    const revoked = await revoke(w, custom!.assignment_id);
    expect(revoked.status).toBe(200);
    expect(revoked.body).toMatchObject({ revoked: true, assignment: { assignment_id: custom!.assignment_id } });
    expect(await stored(custom!.assignment_id)).toBe(false);
  });

  test('no generic route writes a config row: POST with object_type config → 400; the policy routes do not find one (404, bulk-delete 0)', async () => {
    const { w } = await sharing();
    const member = await person(w, { actions: READS_FILES });
    await grant(w, '/Config', { type: 'user', id: member.userId }, 'read');
    const before = await rowsOn(w, '/Config');
    const personOnConfig = before.find((r) => r.principal_type === 'user')!;
    const created = await call(w, 'POST', `/v1/accounts/${w.accountId}/iam/assignments`, {
      principal_type: 'user',
      principal_id: member.userId,
      role_key: 'folder-manager',
      scope_type: 'project',
      scope_id: w.projectId,
      object_type: 'config',
      object_id: '/Config',
    });
    expect(created.status).toBe(400);
    expect(await call(w, 'DELETE', `/v1/accounts/${w.accountId}/iam/policies/${personOnConfig.assignment_id}`)).toMatchObject({ status: 404 });
    expect(await call(w, 'POST', `/v1/accounts/${w.accountId}/iam/policies:bulk-delete`, { policy_ids: before.map((r) => r.assignment_id) })).toMatchObject({ status: 200, body: { deleted: 0 } });
    expect(await rowsOn(w, '/Config')).toEqual(before);
  });
});
