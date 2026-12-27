/**
 * Integration test (real Postgres, the real routes; Drive storage faked at the
 * volumes module): the account IAM assignment routes and a Files folder grant
 * (Drive-style Access Plan A2.14).
 *
 * A Files folder grant is a `kortix.role_assignments` row with
 * `object_type = 'folder'` (drives/service.ts `setFolderGrant`). Only the
 * Drive access routes change one (`PUT /v1/drives/:driveId/access`,
 * `DELETE /v1/drives/:driveId/access/:grantId`), with the folder rules:
 * a project admin manages every folder but a private channel's and a person's
 * own. The generic `DELETE /v1/accounts/:id/iam/assignments/:assignmentId`
 * refuses a folder row to every caller, an owner too: 403
 * `folder_access_via_drive`, and the row stays. With `path_access` off and on
 * alike. A row that is no folder row is revoked as before. Removing a person
 * from the account and deleting a team still end their folder grants: neither
 * goes through the generic route. Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { accountGroups, accountMembers, accounts, creditAccounts, iamRoleActions, iamRoles, projectMembers, projectSpaceMembers, projectSpaces, projects, roleAssignments, serviceAccounts } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import * as realVolumes from '../drives/volumes';
import { config } from '../config';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';

mock.module('../drives/volumes', () => ({
  ...realVolumes,
  driveStorageAvailable: () => true,
  openDriveVolume: async (name: string) => ({ name, id: 'vol', head_commit_id: null }),
  getDriveVolume: async (name: string) => ({ name, id: 'vol', head_commit_id: 'c0' }),
  sandboxMountLimit: async () => 16,
  writeVolumeFile: async (_v: string, path: string, body: Uint8Array) => ({ path, size: body.byteLength }),
  readVolumeFile: async (_v: string, path: string) => new Response(`content of ${path}`, { status: 200 }),
  listVolumeFilesPage: async () => ({ entries: [], next_cursor: null }),
  statVolumeFile: async (_v: string, path: string) => ({ path, type: 'dir', size: 0, mtime: 1 }),
}));

(config as { PLATINUM_API_KEY?: string }).PLATINUM_API_KEY ||= 'test-key';

const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { ensurePersonalFolder, ensureProjectDrive, listFolderGrants, openVolumeFor, setFolderGrant, syncPrivateChannelGrants } = await import('../drives/service');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { invalidateAccountBilling } = await import('../billing/services/billing-cache');

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const MANAGER = crypto.randomUUID();
const ANA = crypto.randomUUID();
const RESEARCHER = crypto.randomUUID();
const CHANNEL = crypto.randomUUID();
const CONNECTOR = crypto.randomUUID();
const CONNECTION = crypto.randomUUID();

const ON = { experimental: { volumes: true, shared_drives: true, config_volume: true, path_access: true } };
const OFF = { experimental: { volumes: true, shared_drives: true, config_volume: true, path_access: false } };
const saved = { configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
const REFUSED = { status: 403, body: { code: 'folder_access_via_drive' } };

let driveId = '';
const tokens: Record<string, string> = {};
/** The folder grants every test reads: Ana's own folder, her private channel folder, the agent's Drive. */
const rows = { own: '', channel: '', agent: '' };

const setFlag = (metadata: typeof ON | typeof OFF) => db.update(projects).set({ metadata }).where(eq(projects.projectId, PROJECT));
async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await app.request(path, {
    method,
    headers: { Authorization: `Bearer ${tokens[who]}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Record<string, unknown> };
}
const revoke = (who: string, id: string) => call(who, 'DELETE', `/v1/accounts/${ACCOUNT}/iam/assignments/${id}`);
const unshare = (who: string, id: string) => call(who, 'DELETE', `/v1/drives/${driveId}/access/${id}`);
const stored = async (id: string) => (await db.select({ id: roleAssignments.assignmentId }).from(roleAssignments).where(eq(roleAssignments.assignmentId, id))).length === 1;
const folderRowsOf = async (principalId: string) =>
  (await db.select({ id: roleAssignments.assignmentId }).from(roleAssignments).where(and(eq(roleAssignments.principalId, principalId), eq(roleAssignments.objectType, 'folder')))).map((r) => r.id);

async function member(userId: string, projectRole: 'manager' | 'member', label: string): Promise<void> {
  await insertIntoView(db, accountMembers, { userId, accountId: ACCOUNT, accountRole: 'member', isSuperAdmin: false });
  await insertIntoView(db, projectMembers, { accountId: ACCOUNT, projectId: PROJECT, userId, projectRole });
  tokens[label] = (await createAccountToken({ accountId: ACCOUNT, userId, name: `folder-iam-${label}` })).secretKey;
}

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-folder-grant-iam-routes');
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'folder-grant-iam' });
  await db.insert(projects).values({ projectId: PROJECT, accountId: ACCOUNT, name: 'folder-grant-iam', repoUrl: 'https://example.test/folder-grant-iam.git', metadata: OFF });
  // The policy routes need the `rbac` entitlement: local synthetic state, as the IAM matrix sets it.
  await db.insert(creditAccounts).values({ accountId: ACCOUNT, demoEnterprise: true });
  invalidateAccountBilling(ACCOUNT);
  await insertIntoView(db, accountMembers, { userId: OWNER, accountId: ACCOUNT, accountRole: 'owner' });
  tokens.owner = (await createAccountToken({ accountId: ACCOUNT, userId: OWNER, name: 'folder-iam-owner' })).secretKey;
  await member(MANAGER, 'manager', 'manager');
  await member(ANA, 'member', 'ana');
  await db.insert(serviceAccounts).values({
    serviceAccountId: RESEARCHER,
    accountId: ACCOUNT,
    projectId: PROJECT,
    agentName: 'researcher',
    name: 'researcher',
    secretHash: `folder-iam-${RESEARCHER}`,
    publicPrefix: 'kortix_sa_folder_iam',
  });
  clearAuthorizeCaches();
  const drive = await ensureProjectDrive(ACCOUNT, PROJECT);
  driveId = drive.driveId;
  await openVolumeFor(drive);
  // Ana's own folder: the system grant Kortix gives her on `/Users/<name>`.
  const ownPath = await ensurePersonalFolder(drive, ANA);
  // A private channel with Ana in it: Kortix's write grant on its folder (`/Channels/<space_id>`).
  await db.insert(projectSpaces).values({ spaceId: CHANNEL, accountId: ACCOUNT, projectId: PROJECT, kind: 'channel', slug: 'quiet', name: 'quiet', createdBy: ANA, visibility: 'private' });
  await db.insert(projectSpaceMembers).values({ spaceId: CHANNEL, userId: ANA, addedBy: ANA });
  await syncPrivateChannelGrants(drive);
  // A plain share: the researcher agent's Drive, as `PUT /drives/:id/access` stores it.
  rows.agent = await setFolderGrant({ drive, path: '/Sales', principal: { type: 'agent', id: RESEARCHER }, level: 'read', grantedBy: OWNER, source: 'manual' });
  const grants = await listFolderGrants(drive);
  rows.own = grants.find((g) => g.path === ownPath && g.principalId === ANA)!.grantId!;
  rows.channel = grants.find((g) => g.path === `/Channels/${CHANNEL}` && g.principalId === ANA)!.grantId!;
  // A shared connector account, for a connection grant.
  await db.execute(sql`
    insert into kortix.connectors (connector_id, account_id, project_id, slug, name, provider_type, config)
    values (${CONNECTOR}::uuid, ${ACCOUNT}::uuid, ${PROJECT}::uuid, 'gmail', 'Gmail', 'composio', '{}')`);
  await db.execute(sql`
    insert into kortix.connector_connections (connection_id, account_id, project_id, connector_id, owner_type, owner_id, label, status)
    values (${CONNECTION}::uuid, ${ACCOUNT}::uuid, ${PROJECT}::uuid, ${CONNECTOR}::uuid, 'project', null, 'Team inbox', 'active')`);
});

afterAll(async () => {
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  await db.execute(sql`delete from kortix.account_tokens where account_id = ${ACCOUNT}`);
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
});

describe('the generic DELETE of a Files folder grant', () => {
  test('a project Manager: Ana’s own folder, her private channel folder and a plain share → 403 folder_access_via_drive, each row stays; path_access off and on alike', async () => {
    for (const flag of [OFF, ON]) {
      await setFlag(flag);
      clearAuthorizeCaches();
      for (const id of [rows.own, rows.channel, rows.agent]) {
        const refused = await revoke('manager', id);
        expect(refused).toMatchObject(REFUSED);
        expect(refused.body.error).toBe(
          'Remove access to a Files folder with DELETE /v1/drives/:driveId/access/:grantId, or change it with PUT /v1/drives/:driveId/access: both need manage at the folder.',
        );
        expect(await stored(id)).toBe(true);
      }
    }
    await setFlag(OFF);
  });

  test('the same refusal on the workspace path (`/v1/workspaces/:id/iam/assignments/:id`)', async () => {
    expect(await call('manager', 'DELETE', `/v1/workspaces/${PROJECT}/iam/assignments/${rows.channel}`)).toMatchObject(REFUSED);
    expect(await stored(rows.channel)).toBe(true);
  });

  test('the owner: every folder row → 403 folder_access_via_drive and stays; the Drive route decides as before', async () => {
    for (const id of [rows.own, rows.channel, rows.agent]) {
      expect(await revoke('owner', id)).toMatchObject(REFUSED);
      expect(await stored(id)).toBe(true);
    }
    // A person always has their own folder: the Drive route refuses it to everyone.
    expect(await unshare('owner', rows.own)).toMatchObject({ status: 400 });
    expect(await stored(rows.own)).toBe(true);
  });

  test('the Drive route still removes a plain share with manage: the Manager stops sharing the agent’s Drive (204)', async () => {
    const drive = await ensureProjectDrive(ACCOUNT, PROJECT);
    const again = await setFolderGrant({ drive, path: '/Leads', principal: { type: 'agent', id: RESEARCHER }, level: 'write', grantedBy: OWNER, source: 'manual' });
    expect(await revoke('manager', again)).toMatchObject(REFUSED);
    expect((await unshare('manager', again)).status).toBe(204);
    expect(await stored(again)).toBe(false);
    // And the owner the first one.
    expect((await unshare('owner', rows.agent)).status).toBe(204);
    expect(await stored(rows.agent)).toBe(false);
    rows.agent = await setFolderGrant({ drive, path: '/Sales', principal: { type: 'agent', id: RESEARCHER }, level: 'read', grantedBy: OWNER, source: 'manual' });
  });

  test('no other generic route reaches a folder row: POST with object_type folder → 400, the policy routes find none (404, bulk-delete 0)', async () => {
    const before = await folderRowsOf(ANA);
    const created = await call('owner', 'POST', `/v1/accounts/${ACCOUNT}/iam/assignments`, {
      principal_type: 'user',
      principal_id: ANA,
      role_key: 'folder-manager',
      scope_type: 'project',
      scope_id: PROJECT,
      object_type: 'folder',
      object_id: '/Research',
    });
    expect(created.status).toBe(400);
    expect(await call('owner', 'DELETE', `/v1/accounts/${ACCOUNT}/iam/policies/${rows.own}`)).toMatchObject({ status: 404 });
    expect(await call('owner', 'PATCH', `/v1/accounts/${ACCOUNT}/iam/policies/${rows.own}`, { scopeType: 'account', scopeId: null })).toMatchObject({ status: 404 });
    expect(await call('owner', 'POST', `/v1/accounts/${ACCOUNT}/iam/policies:bulk-delete`, { policy_ids: [rows.own, rows.channel, rows.agent] })).toMatchObject({ status: 200, body: { deleted: 0 } });
    expect(await folderRowsOf(ANA)).toEqual(before);
    expect(await stored(rows.agent)).toBe(true);
  });
});

describe('a row that is no folder row: the generic DELETE revokes it as before', () => {
  test('the Manager revokes an agent grant; the owner revokes a connection grant and a custom role', async () => {
    const grantAgent = await call('owner', 'POST', `/v1/accounts/${ACCOUNT}/iam/assignments`, {
      principal_type: 'user',
      principal_id: ANA,
      role_key: 'agent-user',
      scope_type: 'project',
      scope_id: PROJECT,
      object_type: 'agent',
      object_id: 'researcher',
    });
    expect(grantAgent.status).toBe(201);
    const agentGrant = grantAgent.body.assignment_id as string;
    expect(await revoke('manager', agentGrant)).toMatchObject({ status: 200, body: { revoked: true, assignment: { assignment_id: agentGrant, object_type: 'agent' } } });
    expect(await stored(agentGrant)).toBe(false);

    const grantConnection = await call('owner', 'POST', `/v1/accounts/${ACCOUNT}/iam/assignments`, {
      principal_type: 'user',
      principal_id: ANA,
      role_key: 'agent-user',
      scope_type: 'project',
      scope_id: PROJECT,
      object_type: 'connection',
      object_id: CONNECTION,
    });
    expect(grantConnection.status).toBe(201);
    const connectionGrant = grantConnection.body.assignment_id as string;
    expect(await revoke('owner', connectionGrant)).toMatchObject({ status: 200, body: { revoked: true, assignment: { object_type: 'connection' } } });
    expect(await stored(connectionGrant)).toBe(false);

    const roleId = crypto.randomUUID();
    await db.insert(iamRoles).values({ roleId, accountId: ACCOUNT, key: `folder-iam-${roleId.slice(0, 8)}`, name: 'Synthetic role', scopeType: 'project' });
    await db.insert(iamRoleActions).values({ roleId, action: 'project.read' });
    const [custom] = await db
      .insert(roleAssignments)
      .values({ accountId: ACCOUNT, principalType: 'user', principalId: ANA, roleId, scopeType: 'project', scopeId: PROJECT })
      .returning({ id: roleAssignments.assignmentId });
    expect(await revoke('owner', custom!.id)).toMatchObject({ status: 200, body: { revoked: true, assignment: { assignment_id: custom!.id, object_type: null } } });
    expect(await stored(custom!.id)).toBe(false);
  });
});

describe('the flows that end folder grants do not go through the generic route', () => {
  test('deleting a team removes its folder grant (200)', async () => {
    const [team] = await db.insert(accountGroups).values({ accountId: ACCOUNT, name: 'Synthetic team' }).returning({ groupId: accountGroups.groupId });
    const drive = await ensureProjectDrive(ACCOUNT, PROJECT);
    const teamGrant = await setFolderGrant({ drive, path: '/Team notes', principal: { type: 'group', id: team!.groupId }, level: 'read', grantedBy: OWNER, source: 'manual' });
    expect(await call('owner', 'DELETE', `/v1/accounts/${ACCOUNT}/iam/groups/${team!.groupId}`)).toMatchObject({ status: 200, body: { deleted: true } });
    expect(await stored(teamGrant)).toBe(false);
  });

  test('removing a person from the account ends their private channel grant (200); the generic route was never needed', async () => {
    const BO = crypto.randomUUID();
    await member(BO, 'member', 'bo');
    await db.insert(projectSpaceMembers).values({ spaceId: CHANNEL, userId: BO, addedBy: ANA });
    await syncPrivateChannelGrants(await ensureProjectDrive(ACCOUNT, PROJECT));
    const [channelGrant] = await folderRowsOf(BO);
    expect(channelGrant).toBeDefined();
    expect((await call('owner', 'DELETE', `/v1/accounts/${ACCOUNT}/members/${BO}`)).status).toBe(200);
    expect(await stored(channelGrant!)).toBe(false);
  });
});
