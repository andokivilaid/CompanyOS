/**
 * Integration test (real local DB, real routes): offboarding ends what a
 * member left behind in the account (KRTX-1722).
 *
 * Member removal, leave and SCIM deactivation run one sequence
 * (`accounts/core/offboard-member.ts`). Before it, all three removed the
 * sign-in and the grants and left two things running on the person's identity:
 *
 * - every computer account of the account that reaches a machine the person
 *   owns stayed `active`, for a machine shared into the team account and for a
 *   personal-account machine attached to a team project;
 * - every reminder the person set kept its schedule, and paused only at its
 *   next fire.
 *
 * Each case seeds a fresh team account, offboards the member through the real
 * route, and reads the rows back. Rows of other people and of another account
 * the member stays in must not change.
 *
 * The member's own Files folder (`/Users/<name>`) passes to the account's
 * earliest-joined other owner, with `path_access` off and on, and the member's
 * own `system` grant stays as the record of whose folder it is.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  accountMembers,
  auditEvents,
  connectorConnections,
  connectors,
  creditAccounts,
  projects,
  projectTriggerRuntime,
  tunnelConnections,
} from '@kortix/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { config } from '../config';
import { resolveFeatureFlag } from '../feature-flags/registry';
import { insertSessionReminder, newReminderId, reminderSpec } from '../projects/lib/session-reminders';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';
import { seedProject, seedSession, type SeededProject } from './helpers/integration-fixtures';

const { app } = await import('../index');
const { attributeYoloToken, mintYoloTokenForMember } = await import('../billing/services/yolo-tokens');
const { attachComputerConnection } = await import('../connectors/computers');
const { createAccountToken } = await import('../repositories/account-tokens');
const { createScimToken } = await import('../repositories/scim');
const { saveDirectoryUser } = await import('../scim/directory-users');
const { ensurePersonalFolder, ensureProjectDrive, listFolderGrants, setFolderGrant } = await import('../drives/service');

async function seedUsers(ids: string[]): Promise<void> {
  await db.execute(sql`
    INSERT INTO auth.users (id, email, instance_id, aud, role)
    VALUES ${sql.join(
      ids.map((id) => sql`(${id}::uuid, ${`offboard-${id.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`),
      sql`, `,
    )}`);
}

async function computerConnector(project: SeededProject): Promise<string> {
  const [row] = await db
    .insert(connectors)
    .values({
      projectId: project.project_id,
      accountId: project.account_id,
      slug: 'computer',
      name: 'Computers',
      providerType: 'computer',
    })
    .returning({ connectorId: connectors.connectorId });
  return row!.connectorId;
}

/** A paired machine. `accountId` is where it lives: a team account, or the owner's personal account. */
async function machine(accountId: string, ownerUserId: string, name: string): Promise<string> {
  const [row] = await db
    .insert(tunnelConnections)
    .values({ accountId, ownerUserId, name })
    .returning({ tunnelId: tunnelConnections.tunnelId });
  return row!.tunnelId;
}

/** A computer account on `project`'s computer connector. */
async function computerAccount(
  project: SeededProject,
  connectorId: string,
  input: { ownerId: string | null; tunnelId: string; label: string },
): Promise<string> {
  const [row] = await db
    .insert(connectorConnections)
    .values({
      accountId: project.account_id,
      projectId: project.project_id,
      connectorId,
      ownerType: input.ownerId ? 'member' : 'project',
      ownerId: input.ownerId,
      label: input.label,
      status: 'active',
      isDefault: true,
      tunnelId: input.tunnelId,
    })
    .returning({ connectionId: connectorConnections.connectionId });
  return row!.connectionId;
}

/** An hourly reminder on `sessionId`. `author` null: the session's agent set it. */
async function reminder(project: SeededProject, sessionId: string, createdBy: string, author: string | null): Promise<string> {
  const now = new Date();
  const draft = {
    prompt: 'Check in on the vendor.',
    name: null,
    everySeconds: 3600,
    cron: null,
    timezone: 'UTC',
    firstFireAt: new Date(now.getTime() + 3_600_000),
  };
  const spec = reminderSpec({ id: newReminderId(), sessionId, agent: 'default', draft, now, promptAuthorUserId: author });
  const row = await insertSessionReminder({
    projectId: project.project_id,
    spec,
    createdBy,
    firstFireAt: draft.firstFireAt,
    now,
  });
  return row.slug;
}

async function bearer(accountId: string, userId: string): Promise<string> {
  const token = await createAccountToken({ accountId, userId, name: `offboard-${crypto.randomUUID()}`, agentGrant: null });
  return token.secretKey;
}

/**
 * A team account with an owner, the member who leaves, and a peer who stays.
 * The member is also in a second account, which offboarding must not touch.
 */
async function seedWorld(label: string) {
  const owner = crypto.randomUUID();
  const member = crypto.randomUUID();
  const peer = crypto.randomUUID();
  const project = await seedProject(label);
  const elsewhere = await seedProject(`${label}-elsewhere`);
  const team = project.account_id;
  await seedUsers([owner, member, peer]);
  // SCIM needs the Enterprise `scim` entitlement.
  await db.insert(creditAccounts).values({ accountId: team, tier: 'enterprise' });
  await insertIntoView(db, accountMembers, [
    { accountId: team, userId: owner, accountRole: 'owner' },
    { accountId: team, userId: member, accountRole: 'member' },
    { accountId: team, userId: peer, accountRole: 'member' },
    { accountId: elsewhere.account_id, userId: member, accountRole: 'owner' },
  ]);

  const connector = await computerConnector(project);
  const elsewhereConnector = await computerConnector(elsewhere);
  // Shared with the project at pairing: the machine joins the team account.
  const teamMachine = await machine(team, member, 'Studio');
  // A private pairing: the machine lives in the member's personal account
  // (id = user id) and reaches the team project through a member account.
  const personalMachine = await machine(member, member, 'Laptop');
  const peerMachine = await machine(team, peer, 'Peer laptop');
  const computers = {
    teamMachine: await computerAccount(project, connector, { ownerId: null, tunnelId: teamMachine, label: 'Studio' }),
    personalMachine: await computerAccount(project, connector, { ownerId: member, tunnelId: personalMachine, label: 'Laptop' }),
    peerMachine: await computerAccount(project, connector, { ownerId: peer, tunnelId: peerMachine, label: 'Peer laptop' }),
    elsewhere: await computerAccount(elsewhere, elsewhereConnector, { ownerId: member, tunnelId: personalMachine, label: 'Laptop' }),
  };

  const session = await seedSession(project, member);
  const elsewhereSession = await seedSession(elsewhere, member);
  const reminders = {
    authored: await reminder(project, session, member, member),
    peer: await reminder(project, session, peer, peer),
    // An agent's reminder fires as the session's agent, not as the member.
    agent: await reminder(project, session, member, null),
    elsewhere: await reminder(elsewhere, elsewhereSession, member, member),
  };
  return { team, owner, member, peer, project, elsewhere, computers, reminders };
}

type World = Awaited<ReturnType<typeof seedWorld>>;

async function connectionRows(world: World) {
  const rows = await db
    .select({
      connectionId: connectorConnections.connectionId,
      status: connectorConnections.status,
      isDefault: connectorConnections.isDefault,
      metadata: connectorConnections.metadata,
    })
    .from(connectorConnections)
    .where(inArray(connectorConnections.connectionId, Object.values(world.computers)));
  return new Map(rows.map((row) => [row.connectionId, row]));
}

async function reminderEnabled(world: World): Promise<Map<string, boolean>> {
  const rows = await db
    .select({ slug: projectTriggerRuntime.slug, enabled: projectTriggerRuntime.enabled, nextFireAt: projectTriggerRuntime.nextFireAt })
    .from(projectTriggerRuntime)
    .where(inArray(projectTriggerRuntime.slug, Object.values(world.reminders)));
  return new Map(rows.map((row) => [row.slug, row.enabled === true && row.nextFireAt !== null]));
}

async function offboardingEvents(world: World) {
  return db
    .select({ actorUserId: auditEvents.actorUserId, resourceId: auditEvents.resourceId, metadata: auditEvents.metadata })
    .from(auditEvents)
    .where(and(eq(auditEvents.accountId, world.team), eq(auditEvents.action, 'member.offboarded')));
}

/** What every exit path must leave behind. */
async function expectOffboarded(world: World, reason: string, actorUserId: string | null): Promise<void> {
  const computers = await connectionRows(world);
  for (const id of [world.computers.teamMachine, world.computers.personalMachine]) {
    expect(computers.get(id)).toMatchObject({ status: 'revoked', isDefault: false, metadata: { revokedReason: 'owner_left' } });
  }
  // A peer's machine, and the member's account in an account they stay in.
  for (const id of [world.computers.peerMachine, world.computers.elsewhere]) {
    expect(computers.get(id)).toMatchObject({ status: 'active', isDefault: true });
    expect(computers.get(id)?.metadata).not.toHaveProperty('revokedReason');
  }

  const reminders = await reminderEnabled(world);
  expect(reminders.get(world.reminders.authored)).toBe(false);
  expect(reminders.get(world.reminders.peer)).toBe(true);
  expect(reminders.get(world.reminders.agent)).toBe(true);
  expect(reminders.get(world.reminders.elsewhere)).toBe(true);

  expect(await offboardingEvents(world)).toEqual([
    {
      actorUserId,
      resourceId: world.member,
      metadata: expect.objectContaining({ reason, computers_revoked: 2, reminders_disabled: 1 }),
    },
  ]);

  const [membership] = await db.execute<{ n: number }>(sql`
    SELECT count(*)::int AS n FROM kortix.account_memberships
    WHERE account_id = ${world.team}::uuid AND user_id = ${world.member}::uuid`);
  expect(Number(membership?.n)).toBe(0);
}

describe('offboarding ends what the member left behind', () => {
  test('an owner removes the member', async () => {
    const world = await seedWorld('offboard-remove');
    const res = await app.request(`/v1/accounts/${world.team}/members/${world.member}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${await bearer(world.team, world.owner)}` },
    });
    expect(res.status).toBe(200);
    await expectOffboarded(world, 'removed', world.owner);
  });

  test('the member leaves', async () => {
    const world = await seedWorld('offboard-leave');
    const res = await app.request(`/v1/accounts/${world.team}/leave`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${await bearer(world.team, world.member)}` },
    });
    expect(res.status).toBe(200);
    await expectOffboarded(world, 'left', world.member);
  });

  test('the identity provider deactivates the member over SCIM', async () => {
    const world = await seedWorld('offboard-scim');
    const res = await scimDeactivate(world);
    expect(res.status).toBe(200);
    await expectOffboarded(world, 'deprovisioned', null);
  });
});

/** The IdP deactivates the member it provisioned. */
async function scimDeactivate(world: World): Promise<Response> {
  const { secret } = await createScimToken({ accountId: world.team, name: 'offboard-scim', createdBy: world.owner });
  // The IdP provisioned the member, so the directory row exists. Without it
  // SCIM looks the email up in Supabase Auth, which this lane does not run.
  await saveDirectoryUser({
    accountId: world.team,
    scimId: world.member,
    userId: world.member,
    userName: `offboard-${world.member.slice(0, 8)}@example.test`,
  });
  return app.request(`/scim/v2/accounts/${world.team}/Users/${world.member}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/scim+json' },
    body: JSON.stringify({
      schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
      Operations: [{ op: 'replace', value: { active: false } }],
    }),
  });
}

// The member's legacy gateway (YOLO) token is a credential their sessions
// spend under. Every exit revokes it before it answers.
describe('the YOLO token ends with the membership', () => {
  test('remove, leave and SCIM deactivation each revoke it', async () => {
    const world = await seedWorld('offboard-yolo');
    const removedToken = await mintYoloTokenForMember(world.member, world.team);
    const leftToken = await mintYoloTokenForMember(world.peer, world.team);
    expect(await attributeYoloToken(removedToken)).toEqual({ userId: world.member, accountId: world.team });

    const removed = await app.request(`/v1/accounts/${world.team}/members/${world.member}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${await bearer(world.team, world.owner)}` },
    });
    expect(removed.status).toBe(200);
    expect(await attributeYoloToken(removedToken)).toBeNull();
    expect(await attributeYoloToken(leftToken)).toEqual({ userId: world.peer, accountId: world.team });

    const left = await app.request(`/v1/accounts/${world.team}/leave`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${await bearer(world.team, world.peer)}` },
    });
    expect(left.status).toBe(200);
    expect(await attributeYoloToken(leftToken)).toBeNull();

    const scimWorld = await seedWorld('offboard-yolo-scim');
    const scimToken = await mintYoloTokenForMember(scimWorld.member, scimWorld.team);
    expect((await scimDeactivate(scimWorld)).status).toBe(200);
    expect(await attributeYoloToken(scimToken)).toBeNull();
  });
});

// Offboarding marks a computer account `revokedReason: owner_left`. Once the
// account is active again, the reason is no longer true.
describe('a revoked computer account that comes back', () => {
  test('re-pairing the same machine clears revokedReason', async () => {
    const world = await seedWorld('offboard-repair');
    const res = await app.request(`/v1/accounts/${world.team}/members/${world.member}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${await bearer(world.team, world.owner)}` },
    });
    expect(res.status).toBe(200);
    const [revoked] = await db
      .select()
      .from(connectorConnections)
      .where(eq(connectorConnections.connectionId, world.computers.personalMachine));
    expect(revoked).toMatchObject({ status: 'revoked', metadata: { revokedReason: 'owner_left' } });

    const reattached = await db.transaction((tx) =>
      attachComputerConnection(tx, {
        accountId: world.team,
        projectId: world.project.project_id,
        connectorId: revoked!.connectorId,
        ownerType: 'member',
        ownerId: world.member,
        tunnelId: revoked!.tunnelId!,
        name: 'Laptop',
        createdBy: world.member,
      }),
    );
    expect(reattached).toMatchObject({ created: false, connection: { connectionId: world.computers.personalMachine } });
    const computers = await connectionRows(world);
    expect(computers.get(world.computers.personalMachine)).toMatchObject({ status: 'active' });
    expect(computers.get(world.computers.personalMachine)?.metadata).not.toHaveProperty('revokedReason');
  });

  test('activating the account clears revokedReason', async () => {
    const world = await seedWorld('offboard-activate');
    const owner = await bearer(world.team, world.owner);
    const res = await app.request(`/v1/accounts/${world.team}/members/${world.member}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${owner}` },
    });
    expect(res.status).toBe(200);
    const activated = await app.request(
      `/v1/projects/${world.project.project_id}/connections/${world.computers.teamMachine}/activate`,
      { method: 'PUT', headers: { Authorization: `Bearer ${owner}`, 'Content-Type': 'application/json' }, body: '{}' },
    );
    expect(activated.status).toBe(200);
    const computers = await connectionRows(world);
    expect(computers.get(world.computers.teamMachine)).toMatchObject({ status: 'active' });
    expect(computers.get(world.computers.teamMachine)?.metadata).not.toHaveProperty('revokedReason');
  });
});

// A member's own Files folder (`/Users/<name>`) outlives the membership: the
// account's earliest-joined other owner takes it over (`manage`, `manual`, no
// granter: drives/service.ts `releaseMemberDrives`). The member's own `system`
// grant stays as the record of whose folder it is, so the next person with
// the same email handle gets another folder name. Their other folder grants
// go, one audited revoke each. The grant delete used to run first and took the
// record with it: no owner got the folder, and its name was free again.
describe("the member's own Files folder passes to the earliest-joined other owner", () => {
  const flags = (pathAccess: boolean) => ({ experimental: { volumes: true, shared_drives: true, config_volume: true, path_access: pathAccess } });
  const settings = config as { PLATINUM_API_KEY?: string; KORTIX_CONFIG_VOLUMES?: string; KORTIX_PATH_ACCESS?: string };
  const saved = { platinum: settings.PLATINUM_API_KEY, configVolumes: settings.KORTIX_CONFIG_VOLUMES, pathAccess: settings.KORTIX_PATH_ACCESS };
  beforeAll(() => {
    // `config_volume`, which `path_access` needs, is available only with a storage key. The project's
    // own choice decides both flags, not the operator switches.
    settings.PLATINUM_API_KEY ||= 'test-key';
    settings.KORTIX_CONFIG_VOLUMES = '';
    settings.KORTIX_PATH_ACCESS = '';
  });
  afterAll(() => {
    settings.PLATINUM_API_KEY = saved.platinum;
    settings.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
    settings.KORTIX_PATH_ACCESS = saved.pathAccess;
  });

  type FolderRow = { assignment_id: string; principal_id: string; object_id: string; source: string; granted_by: string | null; role_key: string };
  const folderRows = async (accountId: string) =>
    (await db.execute(sql`
      SELECT ra.assignment_id::text, ra.principal_id::text, ra.object_id, ra.source, ra.granted_by::text, r.key AS role_key
        FROM kortix.role_assignments ra JOIN kortix.roles r ON r.role_id = ra.role_id
       WHERE ra.account_id = ${accountId}::uuid AND ra.object_type = 'folder'`)) as unknown as FolderRow[];
  const revokeEvents = async (accountId: string, assignmentId: string) =>
    (await db.select({ id: auditEvents.resourceId }).from(auditEvents).where(and(eq(auditEvents.accountId, accountId), eq(auditEvents.action, 'iam.assignment.revoked'), eq(auditEvents.resourceId, assignmentId)))).length;

  /** The member's own folder, a share with them and one with the peer, and an owner who joined before `owner`. */
  async function seedFolders(world: World, pathAccess: boolean) {
    await db.update(projects).set({ metadata: flags(pathAccess) }).where(eq(projects.projectId, world.project.project_id));
    const [project] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, world.project.project_id));
    expect(resolveFeatureFlag(project!.metadata, 'path_access')).toBe(pathAccess);
    const firstOwner = crypto.randomUUID();
    await seedUsers([firstOwner]);
    await insertIntoView(db, accountMembers, { accountId: world.team, userId: firstOwner, accountRole: 'owner', joinedAt: new Date('2026-01-01T00:00:00.000Z') });
    const drive = await ensureProjectDrive(world.team, world.project.project_id);
    const folder = await ensurePersonalFolder(drive, world.member);
    const ownerFolder = await ensurePersonalFolder(drive, world.owner);
    const own = (path: string) => listFolderGrants(drive).then((grants) => grants.find((g) => g.path === path)!.grantId!);
    const share = (userId: string, level: 'read' | 'write') =>
      setFolderGrant({ drive, path: '/Research', principal: { type: 'user', id: userId }, level, grantedBy: world.owner, source: 'manual' });
    const ids = { own: await own(folder), ownerOwn: await own(ownerFolder), share: await share(world.member, 'write'), peerShare: await share(world.peer, 'read') };
    return { firstOwner, drive, folder, ids };
  }

  const exits = {
    removed: async (world: World) =>
      app.request(`/v1/accounts/${world.team}/members/${world.member}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${await bearer(world.team, world.owner)}` },
      }),
    left: async (world: World) =>
      app.request(`/v1/accounts/${world.team}/leave`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${await bearer(world.team, world.member)}` },
      }),
    deprovisioned: scimDeactivate,
  } as const;

  for (const pathAccess of [false, true]) {
    for (const [reason, exit] of Object.entries(exits)) {
      test(`${reason}, path_access ${pathAccess ? 'on' : 'off'}: the first owner manages the folder, the record stays, every other grant of theirs goes`, async () => {
        const world = await seedWorld(`offboard-folder-${reason}`);
        const { firstOwner, drive, folder, ids } = await seedFolders(world, pathAccess);
        expect((await exit(world)).status).toBe(200);

        const rows = await folderRows(world.team);
        // The member keeps one row, the record: their own folder's `system` grant, the same row.
        expect(rows.filter((r) => r.principal_id === world.member)).toEqual([
          { assignment_id: ids.own, principal_id: world.member, object_id: folder, source: 'system', granted_by: null, role_key: 'folder-manager' },
        ]);
        // The earliest-joined other owner manages it, `manual`, no granter. Nobody else gets it.
        const takeover = rows.filter((r) => r.object_id === folder && r.principal_id !== world.member);
        expect(takeover.map(({ assignment_id: _, ...r }) => r)).toEqual([
          { principal_id: firstOwner, object_id: folder, source: 'manual', granted_by: null, role_key: 'folder-manager' },
        ]);
        // The share with them went with one audited revoke; the record has none.
        expect([await revokeEvents(world.team, ids.share), await revokeEvents(world.team, ids.own)]).toEqual([1, 0]);
        // Other people's rows stay: the peer's share, the owner's own folder.
        const live = new Set(rows.map((r) => r.assignment_id));
        expect([live.has(ids.peerShare), live.has(ids.ownerOwn), live.has(ids.share)]).toEqual([true, true, false]);

        // A newcomer whose email handle is the member's gets another folder, never theirs.
        const newcomer = crypto.randomUUID();
        const handle = folder.slice('/Users/'.length);
        await db.execute(sql`
          INSERT INTO auth.users (id, email, instance_id, aud, role)
          VALUES (${newcomer}::uuid, ${`${handle}@other.example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
        await insertIntoView(db, accountMembers, { accountId: world.team, userId: newcomer, accountRole: 'member' });
        expect(await ensurePersonalFolder(drive, newcomer)).toBe(`${folder}-2`);
      });
    }
  }

  const leave = async (world: World, userId: string) =>
    app.request(`/v1/accounts/${world.team}/leave`, { method: 'POST', headers: { Authorization: `Bearer ${await bearer(world.team, userId)}` } });
  const managers = async (accountId: string, folder: string) =>
    (await folderRows(accountId)).filter((r) => r.object_id === folder).map((r) => `${r.principal_id}:${r.source}`).sort();

  for (const pathAccess of [false, true]) {
    test(`path_access ${pathAccess ? 'on' : 'off'}: the owner who took over a folder leaves too, and the next owner takes it over`, async () => {
      const world = await seedWorld(`offboard-takeover-leaves-${pathAccess}`);
      const { firstOwner, folder } = await seedFolders(world, pathAccess);
      expect((await leave(world, world.member)).status).toBe(200);
      expect(await managers(world.team, folder)).toEqual([`${firstOwner}:manual`, `${world.member}:system`].sort());

      expect((await leave(world, firstOwner)).status).toBe(200);
      // The leaver's takeover went with the rest of their grants; the next owner manages the folder, and the record stays.
      expect(await managers(world.team, folder)).toEqual([`${world.owner}:manual`, `${world.member}:system`].sort());
    });
  }

  test('a member who comes back gets their folder again; the owner keeps manage, and it passes on no more', async () => {
    const world = await seedWorld('offboard-returning-member');
    const { firstOwner, drive, folder } = await seedFolders(world, true);
    expect((await leave(world, world.member)).status).toBe(200);
    await insertIntoView(db, accountMembers, { accountId: world.team, userId: world.member, accountRole: 'member' });

    expect(await ensurePersonalFolder(drive, world.member)).toBe(folder);
    expect(await managers(world.team, folder)).toEqual([`${firstOwner}:manual`, `${world.member}:system`].sort());

    // The folder is its person's again: the owner who took it over leaves, and nobody takes it over.
    expect((await leave(world, firstOwner)).status).toBe(200);
    expect(await managers(world.team, folder)).toEqual([`${world.member}:system`]);
  });
});
