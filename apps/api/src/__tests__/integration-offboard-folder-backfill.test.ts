/**
 * Integration test (real local DB, synthetic rows): the backfill of own folders
 * whose record offboarding deleted before the fix
 * (scripts/offboard-folder-backfill.ts, drives/offboard-folder-backfill.ts).
 *
 * The suite makes the state the old offboarding left: each person got their own
 * folder (`ensurePersonalFolder`), the record was revoked through the audited
 * revoke, and their membership went. One newcomer then got a departed person's
 * folder, as the old code did (its record written directly). The backfill must
 * restore the record and the owner takeover, never touch the folder a newcomer
 * holds (only list it), write nothing on a dry run, and nothing on a second apply.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { accountMembers, accountMemberships, accounts, projects } from '@kortix/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { SYSTEM_ACTOR, revokeAssignment } from '../iam/assignments';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';

const { ensurePersonalFolder, ensureProjectDrive, listFolderGrants, personalFolderFor, setFolderGrant } = await import('../drives/service');
const { planOffboardFolderBackfill } = await import('../drives/offboard-folder-backfill');

const [TEAM, SOLO_ACCOUNT, PROJECT, SOLO_PROJECT] = Array.from({ length: 4 }, () => crypto.randomUUID());
const [FIRST_OWNER, LATER_OWNER, GONE, REUSED, NEWCOMER, DELETED, BACK, SOLO] = Array.from({ length: 8 }, () => crypto.randomUUID());
const PEOPLE = [FIRST_OWNER, LATER_OWNER, GONE, REUSED, NEWCOMER, DELETED, BACK, SOLO];
const handle = (id: string) => `backfill-${id.slice(0, 8)}`;
const folders: Record<string, string> = {};

async function seedUser(id: string, email = `${handle(id)}@example.test`): Promise<void> {
  await db.execute(sql`
    INSERT INTO auth.users (id, email, instance_id, aud, role)
    VALUES (${id}::uuid, ${email}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
}

/** What offboarding did before the fix: the audited revoke of the person's own folder grant, then the membership goes. */
async function oldOffboarding(accountId: string, projectId: string, userId: string, leave = true): Promise<void> {
  const [record] = (await db.execute(sql`
    SELECT ra.assignment_id FROM kortix.role_assignments ra
     WHERE ra.account_id = ${accountId}::uuid AND ra.scope_id = ${projectId}::uuid AND ra.principal_id = ${userId}::uuid
       AND ra.object_type = 'folder' AND ra.source = 'system'`)) as unknown as { assignment_id: string }[];
  await revokeAssignment(SYSTEM_ACTOR, accountId, record!.assignment_id, { skipWriterAuthz: true });
  if (leave) await db.delete(accountMemberships).where(and(eq(accountMemberships.accountId, accountId), eq(accountMemberships.userId, userId)));
}

/** Every folder grant of both accounts, as rows an assertion can compare. */
async function folderGrants() {
  return (await db.execute(sql`
    SELECT ra.principal_id, ra.object_id, ra.source, ra.granted_by, r.key AS role_key
      FROM kortix.role_assignments ra JOIN kortix.roles r ON r.role_id = ra.role_id
     WHERE ra.account_id IN (${TEAM}::uuid, ${SOLO_ACCOUNT}::uuid) AND ra.object_type = 'folder'
     ORDER BY ra.object_id, ra.principal_id`)) as unknown as { principal_id: string; object_id: string; source: string; granted_by: string | null; role_key: string }[];
}

async function auditCount(): Promise<number> {
  const [row] = (await db.execute(sql`SELECT count(*)::int AS n FROM kortix.audit_events WHERE account_id IN (${TEAM}::uuid, ${SOLO_ACCOUNT}::uuid)`)) as unknown as { n: number }[];
  return row!.n;
}

beforeAll(async () => {
  for (const id of PEOPLE) if (id !== NEWCOMER) await seedUser(id);
  // The newcomer's email handle is the departed person's: the old code gave them that person's folder.
  await seedUser(NEWCOMER, `${handle(REUSED)}@other.example.test`);
  await db.insert(accounts).values([
    { accountId: TEAM, name: 'backfill-team' },
    { accountId: SOLO_ACCOUNT, name: 'backfill-solo' },
  ]);
  await db.insert(projects).values([
    { projectId: PROJECT, accountId: TEAM, name: 'backfill-team', repoUrl: 'https://example.test/backfill-team.git', metadata: {} },
    { projectId: SOLO_PROJECT, accountId: SOLO_ACCOUNT, name: 'backfill-solo', repoUrl: 'https://example.test/backfill-solo.git', metadata: {} },
  ]);
  await insertIntoView(db, accountMembers, [
    { accountId: TEAM, userId: FIRST_OWNER, accountRole: 'owner', joinedAt: new Date('2026-01-01T00:00:00.000Z') },
    { accountId: TEAM, userId: LATER_OWNER, accountRole: 'owner', joinedAt: new Date('2026-02-01T00:00:00.000Z') },
    ...[GONE, REUSED, DELETED, BACK].map((userId) => ({ accountId: TEAM, userId, accountRole: 'member' as const })),
    // An account whose only person left: no owner to take the folder over.
    { accountId: SOLO_ACCOUNT, userId: SOLO, accountRole: 'member' },
  ]);
  const drive = await ensureProjectDrive(TEAM, PROJECT);
  const soloDrive = await ensureProjectDrive(SOLO_ACCOUNT, SOLO_PROJECT);
  for (const id of [GONE, REUSED, DELETED, BACK]) folders[id] = await ensurePersonalFolder(drive, id);
  folders[SOLO] = await ensurePersonalFolder(soloDrive, SOLO);
  for (const id of [GONE, REUSED, DELETED]) await oldOffboarding(TEAM, PROJECT, id);
  await oldOffboarding(SOLO_ACCOUNT, SOLO_PROJECT, SOLO);
  // Lost the record but is a member now (a promotion to admin deleted it, before the fix).
  await oldOffboarding(TEAM, PROJECT, BACK, false);
  // A newcomer then got the departed person's folder, files and all: the record the old code wrote
  // (ensurePersonalFolder now refuses a name that was someone's, integration-personal-folder-name-reuse).
  await insertIntoView(db, accountMembers, { accountId: TEAM, userId: NEWCOMER, accountRole: 'member' });
  await setFolderGrant({ drive, path: folders[REUSED]!, principal: { type: 'user', id: NEWCOMER }, level: 'manage', grantedBy: null, source: 'system' });
  // A person whose user is deleted since.
  await db.execute(sql`DELETE FROM auth.users WHERE id = ${DELETED}::uuid`);
});

afterAll(async () => {
  await db.delete(projects).where(inArray(projects.projectId, [PROJECT, SOLO_PROJECT]));
  await db.delete(accounts).where(inArray(accounts.accountId, [TEAM, SOLO_ACCOUNT]));
  await db.execute(sql`DELETE FROM auth.users WHERE id = ANY(${`{${PEOPLE.join(',')}}`}::uuid[])`);
});

describe('the backfill of own folders whose record offboarding deleted', () => {
  test('the dry run (the default) sorts every folder and writes nothing', async () => {
    const [grants, events] = [await folderGrants(), await auditCount()];
    const plan = await planOffboardFolderBackfill({ apply: false });
    expect(plan.counts).toEqual({
      candidates: 5,
      accounts: 2,
      restore: 1,
      restoreNoOwner: 1,
      takeover: 0,
      done: 0,
      needsPerson: 1,
      userDeleted: 1,
      noDrive: 0,
      rejoined: 1,
    });
    // The newcomer's folder is only listed: the account, the folder, the dates; no person.
    expect(plan.needsPerson).toEqual([{ accountId: TEAM, folder: folders[REUSED]!, revokedAt: expect.any(String), takenAt: expect.any(String) }]);
    expect(Date.parse(plan.needsPerson[0]!.takenAt!)).toBeGreaterThan(Date.parse(plan.needsPerson[0]!.revokedAt));
    expect(plan.userDeleted).toEqual([{ accountId: TEAM, folder: folders[DELETED]!, revokedAt: expect.any(String), takenAt: null }]);
    expect(plan.written).toEqual({ records: 0, takeovers: 0, raced: 0 });
    expect(await folderGrants()).toEqual(grants);
    expect(await auditCount()).toBe(events);
  });

  test('apply restores the record and the earliest-joined owner takeover; the newcomer folder stays as it is', async () => {
    const before = await folderGrants();
    const applied = await planOffboardFolderBackfill({ apply: true });
    expect(applied.written).toEqual({ records: 2, takeovers: 1, raced: 0 });
    const after = await folderGrants();
    const on = (folder: string) => after.filter((row) => row.object_id === folder).map(({ principal_id, source, granted_by, role_key }) => ({ principal_id, source, granted_by, role_key }));
    expect(on(folders[GONE]!)).toEqual(
      [
        { principal_id: GONE, source: 'system', granted_by: null, role_key: 'folder-manager' },
        // The takeover `releaseMemberDrives` writes: manual, no granter, the earliest-joined other owner.
        { principal_id: FIRST_OWNER, source: 'manual', granted_by: null, role_key: 'folder-manager' },
      ].sort((a, b) => a.principal_id.localeCompare(b.principal_id)),
    );
    expect(on(folders[SOLO]!)).toEqual([{ principal_id: SOLO, source: 'system', granted_by: null, role_key: 'folder-manager' }]);
    // Never touched: the newcomer's folder, the deleted person's, the member's who is back.
    for (const folder of [folders[REUSED]!, folders[DELETED]!, folders[BACK]!]) {
      expect(on(folder)).toEqual(before.filter((row) => row.object_id === folder).map(({ principal_id, source, granted_by, role_key }) => ({ principal_id, source, granted_by, role_key })));
    }
    expect(on(folders[REUSED]!)).toEqual([{ principal_id: NEWCOMER, source: 'system', granted_by: null, role_key: 'folder-manager' }]);
    // The record names the person again, so their name is taken.
    const drive = await ensureProjectDrive(TEAM, PROJECT);
    expect(personalFolderFor(await listFolderGrants(drive), GONE)).toBe(folders[GONE]!);
  });

  test('a second apply writes nothing', async () => {
    const [grants, events] = [await folderGrants(), await auditCount()];
    const again = await planOffboardFolderBackfill({ apply: true });
    expect(again.written).toEqual({ records: 0, takeovers: 0, raced: 0 });
    expect(again.counts).toMatchObject({ restore: 0, restoreNoOwner: 0, takeover: 0, done: 2, needsPerson: 1, userDeleted: 1, rejoined: 1 });
    expect(await folderGrants()).toEqual(grants);
    expect(await auditCount()).toBe(events);
  });

  test('a later newcomer with the departed handle gets another folder', async () => {
    const later = crypto.randomUUID();
    PEOPLE.push(later);
    await seedUser(later, `${handle(GONE)}@later.example.test`);
    await insertIntoView(db, accountMembers, { accountId: TEAM, userId: later, accountRole: 'member' });
    const drive = await ensureProjectDrive(TEAM, PROJECT);
    expect(await ensurePersonalFolder(drive, later)).toBe(`${folders[GONE]}-2`);
  });

  describe('the script', () => {
    const script = join(import.meta.dir, '..', '..', 'scripts', 'offboard-folder-backfill.ts');
    const run = async (...args: string[]) => {
      // The suite's own environment (its database) over the hermetic placeholders, as `bun test` loads them.
      const proc = Bun.spawn(['bun', '--env-file=scripts/test.env', 'run', script, ...args], { cwd: join(import.meta.dir, '..', '..'), env: process.env, stdout: 'pipe', stderr: 'pipe' });
      const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      return { code, stdout, stderr };
    };

    test('prints the counts first, lists the folder that needs a person, and names no person', async () => {
      const grants = await folderGrants();
      const dry = await run('--account', TEAM);
      expect({ code: dry.code, stderr: dry.code ? dry.stderr : '' }).toEqual({ code: 0, stderr: '' });
      // The config check prints its own line first; the script's output starts at its first line.
      const all = dry.stdout.trim().split('\n');
      const lines = all.slice(all.findIndex((line) => line.startsWith('DRY RUN (no writes; pass --apply)')));
      expect(lines[0]).toStartWith('DRY RUN (no writes; pass --apply)');
      expect(lines.slice(1, 11)).toEqual([
        '  own folder records revoked, person not a member now: 4 in 1 accounts',
        '  restore (record + owner takeover): 0',
        '  restore (record only, the account has no owner): 0',
        '  takeover missing (record already back): 0',
        '  done (nothing missing): 1',
        '  needs a person (the name went to someone else): 1',
        '  user deleted (no record can name them): 1',
        '  workspace or drive gone: 0',
        '  member again (skipped): 1',
        'needs a person (account id, folder, revoked at, taken at):',
      ]);
      expect(lines[11]).toMatch(new RegExp(`^  ${TEAM}  ${folders[REUSED]}  revoked \\S+Z  taken \\S+Z$`));
      expect(lines[12]).toBe('user deleted (account id, folder, revoked at):');
      for (const id of PEOPLE) expect(dry.stdout).not.toContain(id);
      expect(dry.stdout).not.toContain('@');
      expect(await folderGrants()).toEqual(grants);
    });

    test('an unknown argument, or --apply with --dry-run, exits non-zero and writes nothing', async () => {
      const grants = await folderGrants();
      expect((await run('--apply', '--dry-run')).code).not.toBe(0);
      expect((await run('--everything')).code).not.toBe(0);
      expect((await run('--account', 'not-a-uuid')).code).not.toBe(0);
      expect(await folderGrants()).toEqual(grants);
    });
  });
});
