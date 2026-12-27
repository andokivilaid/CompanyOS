/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): sharing a plain Files folder with a
 * person or a team while `path_access` is on (Drive-style Access Plan A2.10;
 * decisions AD1, AD12, AD18, AD22, AD37, AD81).
 *
 * `PUT /v1/drives/:id/access` takes `user` and `group` on a Files folder,
 * and on a Bot folder (`/Agents/<agent>`, a Drive folder), at read, write or
 * manage:
 * - only a principal with manage there (an owner or admin has it): 403
 *   `share_needs_manage`; a session never shares (403 `session_cannot_share`);
 * - the person must reach the workspace and the team be one of the account
 *   (400 `grantee_not_in_workspace`), the rule config shares use;
 * - the grant counts for its person or team at once (reads, writes,
 *   "shared with me", the access view), never for a session of theirs
 *   (AD12): not through its credential, not in its mount plan;
 * - stopping the share, an expiry, a rename, a delete and the person leaving
 *   the workspace each end or move it, as for an agent's grant;
 * - `GET …/principals` lists the people who reach the workspace.
 * A write below write answers 403 `level_insufficient`, flag on or off.
 * With `path_access` off every person or team share answers the validation
 * 400 it answered before, and no row is written.
 *
 * Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { heldChangeFixtures } = await import('./helpers/held-change-fixtures');
const { KORTIX_AGENTS_RULE_ENTRY } = await import('./helpers/agent-boundary-rule');
const { insertIntoView } = await import('./helpers/compat-views');
const { eq, sql } = await import('drizzle-orm');
const { accountGroupMembers, accountGroups, accountMembers, accounts, drivePathLeases, drives, iamRoleActions, iamRoles, platformUserRoles, projectMembers, projectSessions, projects, roleAssignments, sessionSandboxes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { app } = await import('../index');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { clearWorkspaceFacts } = await import('../iam/workspace-facts');
const { createAccountToken } = await import('../repositories/account-tokens');
const { ensurePersonalFolder, ensureProjectDrive, getDrive, planSessionDrives, setFolderGrant } = await import('../drives/service');
const { PEOPLE_GRANTS_FROM } = await import('../drives/folders');
const { bustVolumeListCache } = await import('../drives/volumes');
const { upsertResourceGrant } = await import('../iam');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');
const { browserSession } = await import('./helpers/browser-session');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('drive-people-shares');
const fx = heldChangeFixtures(fake, { prefix: 'kortix-people-shares-' });
const saved = { localDev: process.env.KORTIX_LOCAL_DEV, configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-drive-people-shares');
  fake.install();
  // As Platinum: a listing names the folders too. A Drive write, delete and move land on the Drive's head.
  fake.pagesListings = true;
  fake.storesDriveWrites = true;
  process.env.KORTIX_LOCAL_DEV = '1';
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  setNoticeBatchHoldForTests(60_000);
});
afterAll(() => {
  if (saved.localDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = saved.localDev;
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  sleep.mockRestore();
  fake.uninstall();
  cache.remove();
  fx.remove();
});

const agentFile = (name: string, extra = '') => `agents:\n  ${name}:\n    description: A synthetic agent.\n${extra}    tools: "*"\n    kortix_permissions: []\n    connectors: []\n    secrets: []\n`;
const ROOT = ['default_agent: worker', 'imports:', '  - agents/', 'connectors:', KORTIX_AGENTS_RULE_ENTRY, ''].join('\n');
/** A split config: `worker` (the default agent) and `alpha` (a primary agent: a Bot, with its own folder). */
const CONFIG: Record<string, string> = { 'kortix.yaml': ROOT, 'agents/worker.yaml': agentFile('worker'), 'agents/alpha.yaml': agentFile('alpha', '    primary: true\n') };
const NOTES = 'Synthetic research notes.\n';
/** The 403 of a Files write below write, flag on or off. */
const VIEW_ONLY = { error: true, message: 'You can only view this folder', status: 403, code: 'level_insufficient' };
/** The route's answer to a person or a team on a Files folder with the flag off: the validation 400 of a schema whose principal is an agent. */
const BEFORE = {
  error: true,
  message: 'Validation failed',
  status: 400,
  issue_count: 1,
  issues: [{ code: 'invalid_value', values: ['agent'], path: ['principalType'], message: 'Invalid input: expected "agent"' }],
};

/** A workspace with `CONFIG` on git and its volume, `config_volume` on, `path_access` and `kortix_v2_ux` as given, and its Drive holding `files`. */
async function peopleWorkspace(flags: { pathAccess: boolean; kortixBot?: boolean }, files: Record<string, string> = { 'Research/a.md': NOTES, 'Sales/a.md': NOTES }) {
  const w = await fx.workspace('on', { main: CONFIG, volume: CONFIG });
  await db
    .update(projects)
    .set({ metadata: { experimental: { config_volume: true, path_access: flags.pathAccess, kortix_v2_ux: flags.kortixBot === true } } })
    .where(eq(projects.projectId, w.projectId));
  const drive = await ensureProjectDrive(w.accountId, w.projectId);
  const volume = `vol_drive${w.label.replace(/[^a-z0-9]/g, '')}`;
  await db.update(drives).set({ platinumVolumeName: volume, platinumVolumeId: volume }).where(eq(drives.driveId, drive.driveId));
  fake.volumes.set(volume, new Map([['', new Map<string, string | Uint8Array>(Object.entries(files))]]));
  bustVolumeListCache(volume);
  return { w, driveId: drive.driveId, volume };
}

/** A person of `w`'s account (a project member unless `projectRole: null`) with a synthetic address, and their bearer. */
async function person(w: Workspace, opts: { projectRole?: 'member' | null; accountId?: string } = {}) {
  const userId = crypto.randomUUID();
  const email = `people-${userId.slice(0, 8)}@example.test`;
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${userId}::uuid, ${email}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  const accountId = opts.accountId ?? w.accountId;
  await insertIntoView(db, accountMembers, { userId, accountId, accountRole: 'member', isSuperAdmin: false });
  if (opts.projectRole !== null && accountId === w.accountId) await insertIntoView(db, projectMembers, { accountId, projectId: w.projectId, userId, projectRole: 'member' });
  clearAuthorizeCaches();
  return { userId, email, token: (await createAccountToken({ accountId, userId, name: 'synthetic-people-share' })).secretKey };
}

/** A team of `accountId` holding `members`. */
async function team(accountId: string, members: string[], name = 'Synthetic team'): Promise<string> {
  const [row] = await db.insert(accountGroups).values({ accountId, name }).returning({ groupId: accountGroups.groupId });
  for (const userId of members) await db.insert(accountGroupMembers).values({ groupId: row!.groupId, userId });
  clearAuthorizeCaches();
  return row!.groupId;
}

/** One Drive request: status and the body (JSON, else `{}`). */
async function files(token: string, method: string, path: string, json?: unknown, body?: string) {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (json !== undefined) headers['content-type'] = 'application/json';
  const res = await app.request(`/v1/drives/${path}`, { method, headers, ...(json !== undefined ? { body: JSON.stringify(json) } : body !== undefined ? { body } : {}) });
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  return { status: res.status, json: parsed, text };
}

const q = encodeURIComponent;
type Grant = { grantId: string; path: string; inherited: boolean; system: boolean; principalType: string; principalId: string; label: string; level: string };

/** The calls one suite makes on a Drive. */
function on(driveId: string) {
  return {
    share: (token: string, path: string, principalType: string, principalId: string, level: string) => files(token, 'PUT', `${driveId}/access`, { path, principalType, principalId, level }),
    unshare: (token: string, grantId: string) => files(token, 'DELETE', `${driveId}/access/${grantId}`),
    access: async (token: string, path: string) => files(token, 'GET', `${driveId}/access?path=${q(path)}`),
    list: (token: string, path: string) => files(token, 'GET', `${driveId}/files?path=${q(path)}`),
    read: async (token: string, path: string) => (await files(token, 'GET', `${driveId}/files/content?path=${q(path)}`)).status,
    write: (token: string, path: string) => files(token, 'PUT', `${driveId}/files/content?path=${q(path)}`, undefined, 'Synthetic edit.\n'),
    move: (token: string, from: string, to: string) => files(token, 'POST', `${driveId}/files/move`, { from, to }),
    remove: (token: string, path: string) => files(token, 'DELETE', `${driveId}/files?path=${q(path)}&recursive=true`),
  };
}

/** The manual Files grants of `w`'s project: who, where, which role, by whom, made when. */
async function folderShares(w: Workspace) {
  const rows = (await db.execute(sql`
    select ra.principal_type, ra.principal_id, ra.object_id, r.key as role, ra.granted_by, ra.created_at
      from kortix.role_assignments ra join kortix.roles r on r.role_id = ra.role_id
     where ra.scope_type = 'project' and ra.scope_id = ${w.projectId} and ra.object_type = 'folder' and ra.source = 'manual'
     order by ra.created_at`)) as unknown as Array<{ principal_type: string; principal_id: string; object_id: string; role: string; granted_by: string | null; created_at: Date | string }>;
  return rows.map((r) => ({ who: `${r.principal_type}:${r.principal_id}`, path: r.object_id, role: r.role, by: r.granted_by, at: new Date(r.created_at) }));
}

const sharedWithMe = async (token: string, w: Workspace) => {
  const res = await app.request(`/v1/drives?projectId=${w.projectId}`, { headers: { Authorization: `Bearer ${token}` } });
  const [drive] = ((await res.json()) as { drives: Array<{ sharedWithMe?: Array<{ path: string; access: string }> }> }).drives;
  return drive?.sharedWithMe ?? [];
};

describe('path_access on: a Files folder is shared with a person or a team (A2.10)', () => {
  test('read: the person lists and reads it, cannot write it (403 level_insufficient) or share it (403 share_needs_manage); the access view names them; another member gets 404', async () => {
    const { w, driveId } = await peopleWorkspace({ pathAccess: true });
    const d = on(driveId);
    const [ana, ben] = [await person(w), await person(w)];
    expect(await d.read(ana.token, '/Research/a.md')).toBe(404);

    const shared = await d.share(w.token, '/Research', 'user', ana.userId, 'read');
    expect([shared.status, typeof shared.json.grantId, 'pendingSessions' in shared.json]).toEqual([200, 'string', false]);

    const listed = await d.list(ana.token, '/Research');
    expect([listed.status, listed.json.access, (listed.json.entries as Array<{ path: string }>).map((e) => e.path)]).toEqual([200, 'read', ['/Research/a.md']]);
    expect(await d.read(ana.token, '/Research/a.md')).toBe(200);
    const write = await d.write(ana.token, '/Research/b.md');
    expect([write.status, write.json]).toEqual([403, VIEW_ONLY]);
    const reshare = await d.share(ana.token, '/Research', 'user', ben.userId, 'read');
    expect([reshare.status, reshare.json.code]).toEqual([403, 'share_needs_manage']);
    expect(await sharedWithMe(ana.token, w)).toEqual([{ path: '/Research', access: 'read' }]);
    expect([await d.read(ben.token, '/Research/a.md'), await d.read(ana.token, '/Sales/a.md')]).toEqual([404, 404]);

    const view = await d.access(w.token, '/Research');
    expect((view.json.grants as Grant[]).map((g) => [g.principalType, g.principalId, g.label, g.level, g.inherited, g.system])).toEqual([['user', ana.userId, ana.email, 'read', false, false]]);
    // One row: the person, read, by the owner, dated now (it counts: AD16).
    const rows = await folderShares(w);
    expect(rows.map((r) => [r.who, r.path, r.role, r.by])).toEqual([[`user:${ana.userId}`, '/Research', 'folder-reader', w.owner]]);
    expect(rows[0]!.at.getTime()).toBeGreaterThanOrEqual(PEOPLE_GRANTS_FROM.getTime());
  });

  test('write lets the person write; manage lets them share with a team, whose members read through it and cannot write', async () => {
    const { w, driveId } = await peopleWorkspace({ pathAccess: true });
    const d = on(driveId);
    const [ana, cy] = [await person(w), await person(w)];
    const crew = await team(w.accountId, [cy.userId]);

    expect((await d.share(w.token, '/Research', 'user', ana.userId, 'write')).status).toBe(200);
    expect((await d.write(ana.token, '/Research/b.md')).status).toBe(200);
    expect((await d.share(ana.token, '/Research', 'group', crew, 'read')).json.code).toBe('share_needs_manage');

    expect((await d.share(w.token, '/Research', 'user', ana.userId, 'manage')).status).toBe(200);
    // Sharing again changes the level: one row for the person.
    expect((await folderShares(w)).map((r) => [r.who, r.role])).toEqual([[`user:${ana.userId}`, 'folder-manager']]);
    expect((await d.share(ana.token, '/Research', 'group', crew, 'read')).status).toBe(200);
    expect(await d.read(cy.token, '/Research/a.md')).toBe(200);
    expect((await d.write(cy.token, '/Research/c.md')).json).toEqual(VIEW_ONLY);

    const view = await d.access(ana.token, '/Research');
    expect([view.status, view.json.access]).toEqual([200, 'manage']);
    expect((view.json.grants as Grant[]).map((g) => [g.principalType, g.label, g.level])).toEqual([
      ['user', ana.email, 'manage'],
      ['group', 'Synthetic team', 'read'],
    ]);
  });

  test('refused with 400 grantee_not_in_workspace: a person of another account, an unknown id, an account member who does not reach the workspace, a team of another account; no row is written', async () => {
    const { w, driveId } = await peopleWorkspace({ pathAccess: true });
    const d = on(driveId);
    // An account of several workspaces: an account member reaches this one only through a role on it.
    await db.update(projects).set({ splitPending: true }).where(eq(projects.projectId, w.projectId));
    clearWorkspaceFacts();
    clearAuthorizeCaches();
    const outsider = await person(w, { projectRole: null });
    const otherAccount = crypto.randomUUID();
    await db.insert(accounts).values({ accountId: otherAccount, name: 'synthetic-other-account' });
    const stranger = await person(w, { accountId: otherAccount });
    const theirTeam = await team(otherAccount, [stranger.userId], 'Synthetic other team');

    const refusals = [];
    for (const [type, id] of [
      ['user', stranger.userId],
      ['user', crypto.randomUUID()],
      ['user', outsider.userId],
      ['user', 'not-an-id'],
      ['group', theirTeam],
      ['group', crypto.randomUUID()],
    ] as const) {
      const r = await d.share(w.token, '/Research', type, id, 'read');
      refusals.push([type, r.status, r.json.code]);
    }
    expect(refusals).toEqual([
      ['user', 400, 'grantee_not_in_workspace'],
      ['user', 400, 'grantee_not_in_workspace'],
      ['user', 400, 'grantee_not_in_workspace'],
      ['user', 400, 'grantee_not_in_workspace'],
      ['group', 400, 'grantee_not_in_workspace'],
      ['group', 400, 'grantee_not_in_workspace'],
    ]);
    expect(await folderShares(w)).toEqual([]);
    // Not a folder a grant may name, as for an agent: 400; a reserved top-level name: 409.
    const member = await person(w);
    expect((await d.share(w.token, '/', 'user', member.userId, 'read')).status).toBe(400);
    expect((await d.share(w.token, '/Users', 'user', member.userId, 'read')).status).toBe(400);
    expect((await d.share(w.token, '/config', 'user', member.userId, 'read')).json.code).toBe('files_reserved_name_taken');
    expect(await folderShares(w)).toEqual([]);
  });

  test('the principals the share dialog lists: the people who reach the workspace and the account\'s teams; the agents', async () => {
    const { w, driveId } = await peopleWorkspace({ pathAccess: true });
    await db.update(projects).set({ splitPending: true }).where(eq(projects.projectId, w.projectId));
    clearWorkspaceFacts();
    clearAuthorizeCaches();
    const [ana, outsider] = [await person(w), await person(w, { projectRole: null })];
    const crew = await team(w.accountId, [ana.userId]);
    const listed = await files(w.token, 'GET', `${driveId}/principals`);
    expect(listed.status).toBe(200);
    const people = (listed.json.people as Array<{ id: string; label: string }>).map((p) => p.id);
    expect([people.includes(ana.userId), people.includes(w.owner), people.includes(outsider.userId)]).toEqual([true, true, false]);
    expect(listed.json.teams).toEqual([{ id: crew, label: 'Synthetic team' }]);
    expect((listed.json.agents as Array<{ id: string }>).map((a) => a.id)).toEqual(['alpha', 'worker']);
  });

  test('a session never shares, and a share with its person never reaches it: not its credential, not its mount plan (AD12)', async () => {
    const { w, driveId } = await peopleWorkspace({ pathAccess: true });
    const d = on(driveId);
    const ana = await person(w);
    // A governed session of hers refuses to share (any session does).
    const governed = await fx.agentSession(w, ana.userId, ['project.file.read', 'project.file.write'], 'worker');
    const fromSession = await d.share(governed.bearer.token, '/Research', 'user', ana.userId, 'read');
    expect([fromSession.status, fromSession.json.code]).toEqual([403, 'session_cannot_share']);
    expect(await folderShares(w)).toEqual([]);

    // Her own private session of `worker`, with a live box (a session token needs one).
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({ sessionId, accountId: w.accountId, projectId: w.projectId, branchName: `session-${sessionId.slice(0, 8)}`, createdBy: ana.userId, visibility: 'private', origin: 'user', agentName: 'worker' });
    await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: w.accountId, projectId: w.projectId, status: 'active', externalId: `people-${sessionId.slice(0, 8)}` });
    const own = (await createAccountToken({ accountId: w.accountId, userId: ana.userId, projectId: w.projectId, sessionId, name: 'synthetic-people-session' })).secretKey;

    expect((await d.share(w.token, '/Research', 'user', ana.userId, 'write')).status).toBe(200);
    expect((await d.share(w.token, '/Sales', 'agent', 'worker', 'read')).status).toBe(200);
    expect(await d.read(ana.token, '/Research/a.md')).toBe(200);
    expect([await d.read(own, '/Research/a.md'), await d.read(own, '/Sales/a.md')]).toEqual([404, 200]);
    expect((await sharedWithMe(own, w)).map((f) => f.path)).toEqual(['/Sales']);
    const plan = await planSessionDrives({ accountId: w.accountId, projectId: w.projectId, sessionId, bootingUserId: ana.userId, agentName: 'worker', slots: 16 });
    const mounted = plan.mounts.map((m) => m.path);
    expect([mounted.includes('/Sales'), mounted.includes('/Research')]).toEqual([true, false]);
  });

  test('stopping the share, an expiry, and the person leaving the workspace each end it on the next request; a writer cannot stop another\'s share (403 share_needs_manage)', async () => {
    const { w, driveId } = await peopleWorkspace({ pathAccess: true });
    const d = on(driveId);
    const [ana, ben, cy] = [await person(w), await person(w), await person(w)];
    const crew = await team(w.accountId, [cy.userId]);

    // Stop sharing: the owner removes it; the person reads nothing on the next request.
    const readShare = (await d.share(w.token, '/Research', 'user', ana.userId, 'read')).json.grantId as string;
    expect(await d.read(ana.token, '/Research/a.md')).toBe(200);
    expect((await d.unshare(w.token, readShare)).status).toBe(204);
    expect(await d.read(ana.token, '/Research/a.md')).toBe(404);

    // A writer may not remove another principal's grant (AD37's rule in Files: manage).
    expect((await d.share(w.token, '/Research', 'user', ben.userId, 'write')).status).toBe(200);
    const teamShare = (await d.share(w.token, '/Research', 'group', crew, 'read')).json.grantId as string;
    const byWriter = await d.unshare(ben.token, teamShare);
    expect([byWriter.status, byWriter.json.code]).toEqual([403, 'share_needs_manage']);
    expect(await d.read(cy.token, '/Research/a.md')).toBe(200);

    // An expiry: a grant past its end counts for nothing.
    const expiring = (await d.share(w.token, '/Sales', 'user', ana.userId, 'read')).json.grantId as string;
    expect(await d.read(ana.token, '/Sales/a.md')).toBe(200);
    await db.execute(sql`update kortix.role_assignments set expires_at = now() - interval '1 minute' where assignment_id = ${expiring}::uuid`);
    clearAuthorizeCaches();
    expect(await d.read(ana.token, '/Sales/a.md')).toBe(404);

    // Removed from the workspace: the share is revoked; added back, it does not count.
    const benShare = (await folderShares(w)).find((r) => r.who === `user:${ben.userId}`);
    expect(benShare?.role).toBe('folder-writer');
    const owner = (path: string, method: string, body?: unknown) =>
      app.request(path, { method, headers: { Authorization: `Bearer ${w.token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    expect((await owner(`/v1/projects/${w.projectId}/access/${ben.userId}`, 'DELETE')).status).toBe(200);
    expect((await owner(`/v1/projects/${w.projectId}/access/${ben.userId}`, 'PUT', { role: 'member' })).status).toBe(200);
    clearAuthorizeCaches();
    expect((await folderShares(w)).some((r) => r.who === `user:${ben.userId}`)).toBe(false);
    expect(await d.read(ben.token, '/Research/a.md')).toBe(404);
    // The team's share stays.
    expect(await d.read(cy.token, '/Research/a.md')).toBe(200);
  });

  test('a person who reaches the workspace only through a team, removed from it: their share goes', async () => {
    const { w, driveId } = await peopleWorkspace({ pathAccess: true });
    const d = on(driveId);
    await db.update(projects).set({ splitPending: true }).where(eq(projects.projectId, w.projectId));
    clearWorkspaceFacts();
    const dee = await person(w, { projectRole: null });
    const reach = await team(w.accountId, [dee.userId], 'Synthetic reach team');
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
      select ${w.accountId}::uuid, 'group', ${reach}::uuid, role_id, 'project', ${w.projectId}::uuid
        from kortix.roles where account_id is null and scope_type = 'project' and key = 'member'`);
    clearAuthorizeCaches();
    expect((await d.share(w.token, '/Research', 'user', dee.userId, 'read')).status).toBe(200);
    expect(await d.read(dee.token, '/Research/a.md')).toBe(200);
    const removed = await app.request(`/v1/accounts/${w.accountId}/iam/groups/${reach}/members/${dee.userId}`, { method: 'DELETE', headers: { Authorization: `Bearer ${w.token}` } });
    expect(removed.status).toBe(200);
    expect(await folderShares(w)).toEqual([]);
  });

  test('a rename takes the shares along; a writer cannot move or delete a shared folder (403 share_needs_manage); a delete takes the shares', async () => {
    const { w, driveId } = await peopleWorkspace({ pathAccess: true }, { 'Research/a.md': NOTES, 'Research/Team/b.md': NOTES });
    const d = on(driveId);
    const [ana, ben] = [await person(w), await person(w)];
    expect((await d.share(w.token, '/Research/Team', 'user', ana.userId, 'read')).status).toBe(200);
    expect((await d.share(w.token, '/Research', 'user', ben.userId, 'write')).status).toBe(200);

    // Ben writes /Research, but /Research/Team is shared: moving or deleting it changes who reaches it.
    expect((await d.move(ben.token, '/Research/Team', '/Research/Crew')).json.code).toBe('share_needs_manage');
    expect((await d.remove(ben.token, '/Research/Team')).json.code).toBe('share_needs_manage');
    expect(await d.read(ana.token, '/Research/Team/b.md')).toBe(200);

    expect((await d.move(w.token, '/Research/Team', '/Research/Crew')).status).toBe(200);
    expect([await d.read(ana.token, '/Research/Crew/b.md'), await d.read(ana.token, '/Research/Team/b.md')]).toEqual([200, 404]);
    expect((await d.move(w.token, '/Research', '/Library')).status).toBe(200);
    expect((await folderShares(w)).map((r) => [r.who, r.path])).toEqual([
      [`user:${ana.userId}`, '/Library/Crew'],
      [`user:${ben.userId}`, '/Library'],
    ]);
    expect([await d.read(ana.token, '/Library/Crew/b.md'), (await d.write(ben.token, '/Library/c.md')).status]).toEqual([200, 200]);

    expect((await d.remove(w.token, '/Library')).status).toBe(204);
    expect(await folderShares(w)).toEqual([]);
    expect(await d.read(ana.token, '/Library/Crew/b.md')).toBe(404);
  });

  test('a share never replaces the access Kortix gave the person there (their own folder): 409, nothing written, and they keep manage', async () => {
    const { w, driveId } = await peopleWorkspace({ pathAccess: true });
    const d = on(driveId);
    const ana = await person(w);
    const own = await ensurePersonalFolder((await getDrive(driveId))!, ana.userId);
    const before = await d.access(ana.token, own);
    expect([before.status, before.json.access]).toEqual([200, 'manage']);
    const self = await d.share(ana.token, own, 'user', ana.userId, 'read');
    expect([self.status, self.json.code, self.json.message]).toEqual([409, undefined, `Kortix gives this person their access to ${own}, and a share does not change it.`]);
    expect(await folderShares(w)).toEqual([]);
    expect((await d.access(ana.token, own)).json.access).toBe('manage');
    expect((await d.write(ana.token, `${own}/b.md`)).status).toBe(200);
  });

  test('a share made before 2026-11-03 (it never counts, AD16) shared again: a new row, dated now, that counts', async () => {
    const { w, driveId } = await peopleWorkspace({ pathAccess: true });
    const d = on(driveId);
    const ana = await person(w);
    const drive = (await getDrive(driveId))!;
    const old = await setFolderGrant({ drive, path: '/Research', principal: { type: 'user', id: ana.userId }, level: 'read', grantedBy: w.owner, source: 'manual' });
    await db.execute(sql`update kortix.role_assignments set created_at = '2026-10-01T12:00:00Z' where assignment_id = ${old}::uuid`);
    expect(await d.read(ana.token, '/Research/a.md')).toBe(404);
    const again = await d.share(w.token, '/Research', 'user', ana.userId, 'read');
    expect([again.status, again.json.grantId === old]).toEqual([200, false]);
    expect(await d.read(ana.token, '/Research/a.md')).toBe(200);
    const rows = await folderShares(w);
    expect(rows.map((r) => [r.who, r.role])).toEqual([[`user:${ana.userId}`, 'folder-reader']]);
    expect(rows[0]!.at.getTime()).toBeGreaterThanOrEqual(PEOPLE_GRANTS_FROM.getTime());
  });

  test('a Bot folder (/Agents/<agent>, kortix_v2_ux on) is a Drive folder: shared with a person, who finds it in /Agents and reads it', async () => {
    const { w, driveId } = await peopleWorkspace({ pathAccess: true, kortixBot: true }, { 'Agents/alpha/notes.md': NOTES });
    const d = on(driveId);
    const ana = await person(w);
    expect(await d.read(ana.token, '/Agents/alpha/notes.md')).toBe(404);
    expect((await d.share(w.token, '/Agents/alpha', 'user', ana.userId, 'read')).status).toBe(200);
    expect(await d.read(ana.token, '/Agents/alpha/notes.md')).toBe(200);
    const agents = await d.list(ana.token, '/Agents');
    expect((agents.json.entries as Array<{ path: string; access: string }>).filter((e) => e.path === '/Agents/alpha')).toEqual([expect.objectContaining({ path: '/Agents/alpha', access: 'read' })]);
    expect((await folderShares(w)).map((r) => [r.who, r.path, r.role])).toEqual([[`user:${ana.userId}`, '/Agents/alpha', 'folder-reader']]);
    // The definition is a config path in /Config/agents (AD81): a person share there is a config grant, never a Files one.
    expect((await d.share(w.token, '/Config/agents/alpha.yaml', 'user', ana.userId, 'read')).status).toBe(200);
    expect((await folderShares(w)).length).toBe(1);
  });
});

/**
 * A workspace of an account of several workspaces, `path_access` on (so Kortix owns `/Project`), whose
 * import made `/Project` or not yet, and a member who only reads the repository.
 */
async function projectFolderWorkspace(made = true) {
  const ws = await peopleWorkspace({ pathAccess: true }, { 'Project/x/a.md': NOTES, 'Project/y/a.md': NOTES, 'Project/Memory/a.md': NOTES, 'Project/Apps/a/a.md': NOTES, 'Research/a.md': NOTES });
  const { w } = ws;
  await db
    .update(projects)
    .set({
      splitPending: true,
      metadata: {
        experimental: { config_volume: true, path_access: true },
        ...(made ? { project_folder: { made_at: '2026-12-03T00:00:00.000Z', git_sha: 'a'.repeat(40) } } : {}),
      },
    })
    .where(eq(projects.projectId, w.projectId));
  clearWorkspaceFacts();
  const reader = await person(w, { projectRole: null });
  // A project role that reads files and the repository, and neither writes nor pushes.
  const roleId = crypto.randomUUID();
  await db.insert(iamRoles).values({ roleId, accountId: w.accountId, key: `repo-reader-${roleId.slice(0, 8)}`, name: 'Repository reader', scopeType: 'project' });
  await db.insert(iamRoleActions).values(['project.read', 'project.file.read', 'project.gitops.read'].map((action) => ({ roleId, action })));
  await db.insert(roleAssignments).values({ accountId: w.accountId, principalType: 'user', principalId: reader.userId, roleId, scopeType: 'project', scopeId: w.projectId });
  clearAuthorizeCaches();
  return { ...ws, reader };
}

describe('path_access on: /Project is shared like any Files folder (decision AD98)', () => {
  test('the owner manages /Project; a share with a member who only reads raises them to write in that folder only, and a team share takes', async () => {
    const { w, driveId, reader } = await projectFolderWorkspace();
    const d = on(driveId);
    const crew = await team(w.accountId, [reader.userId]);
    const owner = await d.access(w.token, '/Project/x');
    expect([owner.status, owner.json.access, owner.json.grantable]).toEqual([200, 'manage', true]);
    const level = async (path: string) => (await d.access(reader.token, path)).json.access;
    expect(await level('/Project/x')).toBe('read');
    expect((await d.write(reader.token, '/Project/x/b.md')).json).toEqual(VIEW_ONLY);

    const answers = [];
    for (const [path, type, id] of [
      ['/Project/x', 'user', reader.userId],
      ['/Project/x', 'group', crew],
      ['/Project', 'group', crew],
      ['/Project/x', 'user', crypto.randomUUID()],
    ] as const) {
      const r = await d.share(w.token, path, type, id, path === '/Project' ? 'read' : 'write');
      answers.push([path, type, r.status, r.json.code ?? null]);
    }
    expect(answers).toEqual([
      ['/Project/x', 'user', 200, null],
      ['/Project/x', 'group', 200, null],
      ['/Project', 'group', 200, null],
      ['/Project/x', 'user', 400, 'grantee_not_in_workspace'],
    ]);
    expect((await folderShares(w)).map((r) => [r.who, r.path, r.role])).toEqual([
      [`user:${reader.userId}`, '/Project/x', 'folder-writer'],
      [`group:${crew}`, '/Project/x', 'folder-writer'],
      [`group:${crew}`, '/Project', 'folder-reader'],
    ]);
    expect([await level('/Project/x'), (await d.write(reader.token, '/Project/x/b.md')).status]).toEqual(['write', 200]);
    // Outside the shared folder: their project rights' level, read.
    expect([await level('/Project/y'), (await d.write(reader.token, '/Project/y/b.md')).status]).toEqual(['read', 403]);
    // Write is not manage: the reader shares nothing.
    expect((await d.share(reader.token, '/Project/x', 'agent', 'worker', 'read')).json.code).toBe('share_needs_manage');
  });

  test('a share never lowers a level: a member who only reads, shared read on /Project, still reads; one without file rights reads only what is shared', async () => {
    const { w, driveId, reader } = await projectFolderWorkspace();
    const d = on(driveId);
    // A person who reaches the workspace (project.read) and holds no file right.
    const plain = await person(w, { projectRole: null });
    const roleId = crypto.randomUUID();
    await db.insert(iamRoles).values({ roleId, accountId: w.accountId, key: `workspace-viewer-${roleId.slice(0, 8)}`, name: 'Workspace viewer', scopeType: 'project' });
    await db.insert(iamRoleActions).values({ roleId, action: 'project.read' });
    await db.insert(roleAssignments).values({ accountId: w.accountId, principalType: 'user', principalId: plain.userId, roleId, scopeType: 'project', scopeId: w.projectId });
    clearAuthorizeCaches();
    expect(await d.read(plain.token, '/Project/x/a.md')).toBe(404);
    expect((await d.share(w.token, '/Project/x', 'user', plain.userId, 'read')).status).toBe(200);
    expect([await d.read(plain.token, '/Project/x/a.md'), await d.read(plain.token, '/Project/y/a.md')]).toEqual([200, 404]);
    expect((await d.share(w.token, '/Project', 'user', reader.userId, 'read')).status).toBe(200);
    expect((await d.access(reader.token, '/Project/x')).json.access).toBe('read');
  });

  test('before the import makes /Project: a person and an agent share take (200)', async () => {
    const { w, driveId, reader } = await projectFolderWorkspace(false);
    const d = on(driveId);
    expect((await d.share(w.token, '/Project/x', 'user', reader.userId, 'read')).status).toBe(200);
    expect((await d.share(w.token, '/Project/x', 'agent', 'worker', 'read')).status).toBe(200);
  });

  test('a shared folder moves into /Project with its sharing, and the share counts there; /Project, /Project/Memory and /Project/Apps still never move', async () => {
    const { w, driveId, reader } = await projectFolderWorkspace();
    const d = on(driveId);
    expect((await d.share(w.token, '/Research', 'user', reader.userId, 'write')).status).toBe(200);
    const moved = await d.move(w.token, '/Research', '/Project/Research');
    expect(moved.status).toBe(200);
    expect((await folderShares(w)).map((r) => [r.who, r.path])).toEqual([[`user:${reader.userId}`, '/Project/Research']]);
    expect([(await d.access(reader.token, '/Project/Research')).json.access, (await d.write(reader.token, '/Project/Research/b.md')).status]).toEqual(['write', 200]);
    for (const from of ['/Project', '/Project/Memory', '/Project/Apps']) {
      expect((await d.move(w.token, from, `/Elsewhere${from.replace(/\//g, '-')}`)).status).toBe(400);
    }
  });

  test('moving a shared folder into /Project asks manage there, as sharing it there does: a writer gets 403 share_needs_manage and the sharing stays; an unshared folder moves in on write', async () => {
    const { w, driveId, reader } = await projectFolderWorkspace();
    const d = on(driveId);
    expect((await d.share(w.token, '/Research', 'user', reader.userId, 'manage')).status).toBe(200);
    expect((await d.share(w.token, '/Project/x', 'user', reader.userId, 'write')).status).toBe(200);
    const moved = await d.move(reader.token, '/Research', '/Project/x/Research');
    expect([moved.status, moved.json.code]).toEqual([403, 'share_needs_manage']);
    expect((await folderShares(w)).map((r) => [r.who, r.path]).sort()).toEqual([
      [`user:${reader.userId}`, '/Project/x'],
      [`user:${reader.userId}`, '/Research'],
    ]);
    expect((await d.write(reader.token, '/Research/plain/a.md')).status).toBe(200);
    expect((await d.move(reader.token, '/Research/plain', '/Project/x/plain')).status).toBe(200);
    expect((await d.access(reader.token, '/Project/x/plain')).json.access).toBe('write');
  });

  /** Runs `during` once when storage receives the request `matches` names, before it lands. */
  async function whileStorage(matches: (url: string, init?: RequestInit) => boolean, during: () => Promise<unknown>, run: () => Promise<unknown>) {
    const storage = globalThis.fetch;
    let raced = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (raced || !matches(url, init)) return storage(input, init);
      raced = true;
      await during();
      return storage(input, init);
    }) as typeof fetch;
    try {
      await run();
    } finally {
      globalThis.fetch = storage;
    }
    expect(raced).toBe(true);
  }
  const movesFrom = (path: string) => (url: string, init?: RequestInit) => url.endsWith('/files/move') && String(init?.body).includes(`"src":"${path}"`);
  const deletes = (path: string) => (url: string, init?: RequestInit) => init?.method === 'DELETE' && url.includes(`/files?path=${q(path)}`);

  test('a share lands only on a path that is there, in /Project and outside it: 404 and nothing stored for one that is not, or one a move left', async () => {
    const { w, driveId, reader } = await projectFolderWorkspace();
    const d = on(driveId);
    const answers = [
      await d.share(w.token, '/Project/nope', 'user', reader.userId, 'read'),
      await d.share(w.token, '/Project/nope', 'agent', 'worker', 'read'),
      await d.share(w.token, '/Nowhere/yet', 'user', reader.userId, 'read'),
    ];
    expect(answers.map((a) => [a.status, a.json.message])).toEqual([
      [404, 'File or folder not found'],
      [404, 'File or folder not found'],
      [404, 'File or folder not found'],
    ]);
    expect((await d.move(w.token, '/Project/y', '/Project/z')).status).toBe(200);
    expect([(await d.share(w.token, '/Project/y', 'user', reader.userId, 'write')).status, (await d.share(w.token, '/Project/z', 'user', reader.userId, 'write')).status]).toEqual([404, 200]);
    expect((await folderShares(w)).map((r) => [r.who, r.path])).toEqual([[`user:${reader.userId}`, '/Project/z']]);
  });

  test('a drive whose volume was never opened holds nothing: a share there, a person, an agent or "Can list", answers 404 and nothing is stored', async () => {
    const { w, driveId, reader } = await projectFolderWorkspace();
    await db.update(drives).set({ platinumVolumeId: null }).where(eq(drives.driveId, driveId));
    const d = on(driveId);
    const answers = [
      await d.share(w.token, '/Research', 'user', reader.userId, 'read'),
      await d.share(w.token, '/Project/x', 'agent', 'worker', 'write'),
      await files(w.token, 'PUT', `${driveId}/access`, { path: '/Research', principalType: 'workspace', level: 'list' }),
    ];
    expect(answers.map((a) => a.status)).toEqual([404, 404, 404]);
    expect(await folderShares(w)).toEqual([]);
  });

  test('"Can list" in /Project lands only on a path that is there', async () => {
    const { w, driveId } = await projectFolderWorkspace();
    const list = (path: string) => files(w.token, 'PUT', `${driveId}/access`, { path, principalType: 'workspace', level: 'list' });
    expect([(await list('/Project/nope')).status, (await list('/Project/x')).status]).toEqual([404, 200]);
    expect((await folderShares(w)).map((r) => [r.who, r.path])).toEqual([[`project:${w.projectId}`, '/Project/x']]);
  });

  test('while a move holds its paths, a share on them and a move onto them answer 409 folder_busy: nothing follows the folder into /Project', async () => {
    const { w, driveId, reader } = await projectFolderWorkspace();
    const d = on(driveId);
    const other = await person(w);
    expect((await d.share(w.token, '/Research', 'user', reader.userId, 'write')).status).toBe(200);
    expect((await d.share(w.token, '/Project/x', 'user', reader.userId, 'write')).status).toBe(200);
    for (const f of ['/Research/plain/a.md', '/Research/next/a.md', '/Project/x/sub/a.md']) expect((await d.write(reader.token, f)).status).toBe(200);
    const during: unknown[] = [];
    await whileStorage(
      movesFrom('/Research/plain'),
      async () => {
        for (const answer of [
          await d.share(w.token, '/Research/plain', 'user', other.userId, 'manage'),
          await d.share(w.token, '/Project/x/plain', 'user', other.userId, 'manage'),
          await d.move(w.token, '/Research/next', '/Research/plain'),
        ])
          during.push([answer.status, answer.json.code]);
        // A path the move does not hold is not held up.
        during.push((await d.share(w.token, '/Project/x/sub', 'user', other.userId, 'read')).status);
      },
      async () => expect((await d.move(reader.token, '/Research/plain', '/Project/x/plain')).status).toBe(200),
    );
    expect(during).toEqual([[409, 'folder_busy'], [409, 'folder_busy'], [409, 'folder_busy'], 200]);
    // After the move: the path it left has no folder (404), the folder in /Project takes the share of its manager.
    expect([(await d.share(w.token, '/Research/plain', 'user', other.userId, 'manage')).status, (await d.share(w.token, '/Project/x/plain', 'user', other.userId, 'read')).status]).toEqual([404, 200]);
    expect((await folderShares(w)).map((r) => [r.who, r.path]).sort()).toEqual(
      [
        [`user:${other.userId}`, '/Project/x/plain'],
        [`user:${other.userId}`, '/Project/x/sub'],
        [`user:${reader.userId}`, '/Project/x'],
        [`user:${reader.userId}`, '/Research'],
      ].sort(),
    );
  });

  test('while a delete in /Project holds its path, a share there answers 409 folder_busy, and after it 404: nothing stays on the path', async () => {
    const { w, driveId, reader } = await projectFolderWorkspace();
    const d = on(driveId);
    const other = await person(w);
    expect((await d.share(w.token, '/Project/x', 'user', reader.userId, 'write')).status).toBe(200);
    expect((await d.write(reader.token, '/Project/x/gone/a.md')).status).toBe(200);
    const during: unknown[] = [];
    await whileStorage(
      deletes('/Project/x/gone'),
      async () => {
        const answer = await d.share(w.token, '/Project/x/gone', 'user', other.userId, 'read');
        during.push([answer.status, answer.json.code]);
      },
      async () => expect((await d.remove(reader.token, '/Project/x/gone')).status).toBe(204),
    );
    expect(during).toEqual([[409, 'folder_busy']]);
    expect((await d.share(w.token, '/Project/x/gone', 'user', other.userId, 'read')).status).toBe(404);
    expect((await folderShares(w)).map((r) => [r.who, r.path])).toEqual([[`user:${reader.userId}`, '/Project/x']]);
  });

  test('a path lease past its expiry holds nothing: a process that stopped mid-move does not hold the folder', async () => {
    const { w, driveId, reader } = await projectFolderWorkspace();
    const d = on(driveId);
    expect((await d.write(w.token, '/Research/held/a.md')).status).toBe(200);
    await db.insert(drivePathLeases).values({ driveId, paths: ['/Research/held'], expiresAt: new Date(Date.now() + 60_000) });
    const live = await d.share(w.token, '/Research/held', 'user', reader.userId, 'read');
    expect([live.status, live.json.code]).toEqual([409, 'folder_busy']);
    await db.update(drivePathLeases).set({ expiresAt: new Date(Date.now() - 1_000) }).where(eq(drivePathLeases.driveId, driveId));
    expect((await d.share(w.token, '/Research/held', 'user', reader.userId, 'read')).status).toBe(200);
    expect((await d.move(w.token, '/Research/held', '/Research/held2')).status).toBe(200);
    expect(await db.select().from(drivePathLeases).where(eq(drivePathLeases.driveId, driveId))).toEqual([]);
  });

  test('act-as never carries sharing into /Project: moving a shared folder there answers 403 impersonation_invalid, and the folder and its share stay', async () => {
    const { w, driveId, reader } = await projectFolderWorkspace();
    const d = on(driveId);
    expect((await d.share(w.token, '/Research', 'user', reader.userId, 'write')).status).toBe(200);
    const operatorId = crypto.randomUUID();
    await db.insert(platformUserRoles).values({ accountId: operatorId, role: 'admin' });
    const operator = await browserSession(operatorId);
    try {
      const minted = await app.request('/v1/admin/api/impersonate', {
        method: 'POST',
        headers: { Authorization: `Bearer ${operator.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ account_id: w.accountId, reason: 'synthetic: act-as move into /Project' }),
      });
      expect(minted.status).toBe(200);
      const { grant_id: grantId } = (await minted.json()) as { grant_id: string };
      const move = (from: string, to: string) =>
        app.request(`/v1/drives/${driveId}/files/move`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${operator.token}`, 'content-type': 'application/json', 'x-kortix-impersonate': grantId },
          body: JSON.stringify({ from, to }),
        });
      const refused = await move('/Research', '/Project/Research');
      expect([refused.status, ((await refused.json()) as { code?: string }).code]).toEqual([403, 'impersonation_invalid']);
      expect((await folderShares(w)).map((r) => [r.who, r.path])).toEqual([[`user:${reader.userId}`, '/Research']]);
      expect(await d.read(w.token, '/Research/a.md')).toBe(200);
      // An unshared folder still moves in under act-as, as any Files write does.
      expect((await d.write(w.token, '/Plain/a.md')).status).toBe(200);
      expect((await move('/Plain', '/Project/Plain')).status).toBe(200);
    } finally {
      await operator.dispose();
    }
  });

  test('act-as writes no lasting sharing row: a new top-level folder (its "Can list" seed) answers 403 impersonation_invalid and nothing is made; each sharing writer refuses the operator as its grantor', async () => {
    const { w, driveId, reader } = await projectFolderWorkspace();
    const d = on(driveId);
    const operatorId = crypto.randomUUID();
    await db.insert(platformUserRoles).values({ accountId: operatorId, role: 'admin' });
    const operator = await browserSession(operatorId);
    try {
      const minted = await app.request('/v1/admin/api/impersonate', {
        method: 'POST',
        headers: { Authorization: `Bearer ${operator.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ account_id: w.accountId, reason: 'synthetic: act-as mkdir' }),
      });
      expect(minted.status).toBe(200);
      const { grant_id: grantId } = (await minted.json()) as { grant_id: string };
      const mkdir = (path: string) =>
        app.request(`/v1/drives/${driveId}/files/mkdir`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${operator.token}`, 'content-type': 'application/json', 'x-kortix-impersonate': grantId },
          body: JSON.stringify({ path }),
        });
      const listRows = async () =>
        ((await db.execute(sql`
          select ra.object_id from kortix.role_assignments ra join kortix.roles r on r.role_id = ra.role_id
           where ra.scope_id = ${w.projectId} and ra.object_type = 'folder' and r.key = 'folder-lister' order by ra.object_id`)) as unknown as Array<{ object_id: string }>).map((r) => r.object_id);
      const before = await listRows();
      for (const path of ['/Ops', '/Project']) {
        const refused = await mkdir(path);
        expect([path, refused.status, ((await refused.json()) as { code?: string }).code]).toEqual([path, 403, 'impersonation_invalid']);
      }
      expect(await listRows()).toEqual(before);
      expect(((await d.list(w.token, '/')).json.entries as Array<{ path: string }>).map((e) => e.path)).not.toContain('/Ops');
      // A folder inside a folder seeds nothing: it is made under act-as, as any Files write is.
      expect((await mkdir('/Research/notes')).status).toBe(200);
      expect(await listRows()).toEqual(before);
      // The floor under every route: a share, a "Can list" row and a config share named for the operator are refused.
      const { runWithContext } = await import('../lib/request-context');
      const { setImpersonationContext } = await import('../shared/impersonation');
      const { setFolderListRow } = await import('../drives/service');
      const { setConfigGrant } = await import('../iam/path-access');
      const drive = (await getDrive(driveId))!;
      const refusals = await runWithContext('PUT', '/synthetic', async () => {
        setImpersonationContext({ grantId, targetAccountId: w.accountId, impersonatorUserId: operatorId });
        const tries = [
          () => setFolderGrant({ drive, path: '/Research', principal: { type: 'user', id: reader.userId }, level: 'read', grantedBy: operatorId }),
          () => setFolderListRow(drive, '/Research', { grantedBy: operatorId, source: 'manual' }),
          () => setConfigGrant({ accountId: w.accountId, projectId: w.projectId, path: '/Config/agents', principal: { type: 'user', id: reader.userId }, level: 'read', source: 'manual', grantedBy: operatorId }),
        ];
        const out: number[] = [];
        for (const t of tries) out.push(await t().then(() => 200, (err: { status?: number }) => err.status ?? 500));
        // Kortix's own row (no grantor) is not an operator's decision: it lands.
        out.push(await setFolderListRow(drive, '/Research', { grantedBy: null, source: 'seed' }).then(() => 200, (err: { status?: number }) => err.status ?? 500));
        return out;
      });
      expect(refusals).toEqual([403, 403, 403, 200]);
      expect((await folderShares(w)).filter((r) => r.by === operatorId)).toEqual([]);
    } finally {
      await operator.dispose();
    }
  });
});

describe('path_access off: as before', () => {
  test('a move into /Project carries every stored row as before, a person row the flag hides included: a grant there counts for nothing', async () => {
    const { w, driveId, reader } = await projectFolderWorkspace();
    await db
      .update(projects)
      .set({ metadata: { experimental: { config_volume: true, path_access: false }, project_folder: { made_at: '2026-12-03T00:00:00.000Z', git_sha: 'a'.repeat(40) } } })
      .where(eq(projects.projectId, w.projectId));
    clearWorkspaceFacts();
    clearAuthorizeCaches();
    const drive = (await getDrive(driveId))!;
    // A row the flag hides: a person share stored while `path_access` was on.
    await setFolderGrant({ drive, path: '/Research', principal: { type: 'user', id: reader.userId }, level: 'read', grantedBy: w.owner, source: 'manual' });
    expect((await on(driveId).move(w.token, '/Research', '/Project/Research')).status).toBe(200);
    expect((await folderShares(w)).map((r) => [r.who, r.path])).toEqual([[`user:${reader.userId}`, '/Project/Research']]);
  });

  test('a person or a team on a Files folder answers the validation 400; no row is written', async () => {
    const { w, driveId } = await peopleWorkspace({ pathAccess: false });
    const d = on(driveId);
    const ana = await person(w);
    const crew = await team(w.accountId, [ana.userId]);
    const answers = [await d.share(w.token, '/Research', 'user', ana.userId, 'read'), await d.share(w.token, '/Research', 'group', crew, 'manage')];
    expect(answers.map((a) => [a.status, a.json])).toEqual([
      [400, BEFORE],
      [400, BEFORE],
    ]);
    expect(await folderShares(w)).toEqual([]);
    // The principals listing names every account member, as before.
    const outsider = await person(w, { projectRole: null });
    await db.update(projects).set({ splitPending: true }).where(eq(projects.projectId, w.projectId));
    clearWorkspaceFacts();
    const people = ((await files(w.token, 'GET', `${driveId}/principals`)).json.people as Array<{ id: string }>).map((p) => p.id);
    expect(people.includes(outsider.userId)).toBe(true);
    // /Project too: the validation 400.
    const project = await d.share(w.token, '/Project/x', 'user', ana.userId, 'read');
    expect([project.status, project.json]).toEqual([400, BEFORE]);
    expect(await folderShares(w)).toEqual([]);
  });

  test('a write below write answers 403 level_insufficient, as with the flag on', async () => {
    const { w, driveId } = await peopleWorkspace({ pathAccess: false });
    const d = on(driveId);
    const runner = await person(w);
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'worker', principalType: 'member', principalId: runner.userId, grantedBy: w.owner });
    clearAuthorizeCaches();
    expect((await d.share(w.token, '/Sales', 'agent', 'worker', 'read')).status).toBe(200);
    expect(await d.read(runner.token, '/Sales/a.md')).toBe(200);
    const write = await d.write(runner.token, '/Sales/b.md');
    expect([write.status, write.json]).toEqual([403, VIEW_ONLY]);
  });
});
