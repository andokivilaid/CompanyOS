/**
 * Backfill (Drive-style Access Plan A2.15): the own folders of people who left
 * while offboarding deleted the folder's record.
 *
 * Until the fix, removing a member, a member leaving and a SCIM deprovision
 * deleted the person's own folder grant: the `system` `folder-manager` grant on
 * `/Users/<name>` that names whose folder it is (iam/own-folder-grant.ts). Two
 * things followed. No owner took the folder over (`releaseMemberDrives` found no
 * own folder). The name was free again, so the next person with the same email
 * handle got the departed person's folder and their files.
 *
 * {@link planOffboardFolderBackfill} reads the `iam.assignment.revoked` audit
 * events of own folder grants whose person is no member of the account now, and
 * sorts each (workspace, person, folder) by the live grants:
 *
 * - `restore`: no one holds the name. Apply writes the record back, then the
 *   takeover by the account's earliest-joined owner as `releaseMemberDrives`
 *   writes it (`restoreNoOwner`: the account has no owner, the record only).
 * - `takeover`: the record is back, the takeover is not (an apply that stopped
 *   between the two writes). Apply writes the takeover.
 * - `done`: nothing is missing (an earlier apply). Nothing is written.
 * - `needsPerson`: another person was given the name after the revoke (an own
 *   folder grant of theirs on it, live or in the audit trail), two people who
 *   left lost the same name, or the person holds another own folder in that
 *   workspace. Never written: a person decides whose files these are.
 * - `userDeleted`: the person's user is gone; no record can name them. Never written.
 * - `noDrive`: the workspace or its drive is gone. Nothing to restore.
 *
 * People who are members again are skipped (`rejoined`). Apply holds the lock
 * `ensurePersonalFolder` takes and reads the name again under it, so a person
 * who gets a folder meanwhile is never given a departed person's. Each write is
 * one audited grant (`iam.assignment.granted`). A second apply writes nothing.
 */
import { type SQL, sql } from 'drizzle-orm';
import { db, withDbTransaction } from '../shared/db';
import { findProjectDrive, setFolderGrant } from './service';

export type BackfillClass = 'restore' | 'restoreNoOwner' | 'takeover' | 'done' | 'needsPerson' | 'userDeleted' | 'noDrive' | 'rejoined';

/** A folder no apply writes; what an operator may read: no name, no email, no user id. */
export interface ListedFolder {
  accountId: string;
  folder: string;
  revokedAt: string;
  /** When another person was given the name; null when that is not why it is listed. */
  takenAt: string | null;
}

export interface OffboardFolderBackfill {
  counts: Record<BackfillClass, number> & { candidates: number; accounts: number };
  needsPerson: ListedFolder[];
  userDeleted: ListedFolder[];
  /** Apply only: what was written. */
  written: { records: number; takeovers: number; raced: number };
}

interface CandidateRow {
  account_id: string;
  project_id: string;
  user_id: string;
  folder: string;
  revoked_at: string | Date;
  drive_id: string | null;
  user_exists: boolean;
  member_now: boolean;
  record_live: boolean;
  other_record_live: boolean;
  takeover_live: boolean;
  taken_at: string | Date | null;
  owner_id: string | null;
}

const OWN_FOLDER = '^/Users/[^/]+$';

/** A live own folder grant (`role_assignments` aliased `ra`), as iam/own-folder-grant.ts defines it. */
const ownFolderRow = (alias: string): SQL => sql.raw(`
  ${alias}.object_type = 'folder' and ${alias}.source = 'system' and ${alias}.principal_type = 'user'
  and ${alias}.scope_type in ('project', 'workspace') and ${alias}.object_id ~ '${OWN_FOLDER}'
  and ${alias}.role_id in (select fm.role_id from kortix.roles fm where fm.account_id is null and fm.key = 'folder-manager')`);

async function candidates(accountId: string | null): Promise<CandidateRow[]> {
  return (await db.execute(sql`
    with revoked as (
      select e.account_id,
             (e.before->>'scope_id')::uuid as project_id,
             (e.before->>'principal_id')::uuid as user_id,
             e.before->>'object_id' as folder,
             max(e.occurred_at) as revoked_at
        from kortix.audit_events e
       where e.action = 'iam.assignment.revoked'
         and e.account_id is not null
         ${accountId ? sql`and e.account_id = ${accountId}::uuid` : sql``}
         and e.before->>'object_type' = 'folder'
         and e.before->>'principal_type' = 'user'
         and e.before->>'source' = 'system'
         and e.before->>'role_key' = 'folder-manager'
         and e.before->>'scope_type' in ('project', 'workspace')
         and e.before->>'object_id' ~ ${OWN_FOLDER}
       group by 1, 2, 3, 4
    )
    select r.account_id, r.project_id, r.user_id, r.folder, r.revoked_at,
           d.drive_id,
           exists (select 1 from auth.users u where u.id = r.user_id) as user_exists,
           exists (select 1 from kortix.account_memberships m where m.account_id = r.account_id and m.user_id = r.user_id) as member_now,
           exists (select 1 from kortix.role_assignments ra where ${ownFolderRow('ra')}
                     and ra.scope_id = r.project_id and ra.principal_id = r.user_id and ra.object_id = r.folder) as record_live,
           exists (select 1 from kortix.role_assignments ra where ${ownFolderRow('ra')}
                     and ra.scope_id = r.project_id and ra.principal_id = r.user_id and ra.object_id <> r.folder) as other_record_live,
           exists (select 1 from kortix.role_assignments ra
                    where ra.object_type = 'folder' and ra.source = 'manual' and ra.principal_type = 'user' and ra.granted_by is null
                      and ra.scope_type in ('project', 'workspace') and ra.scope_id = r.project_id and ra.object_id = r.folder
                      and ra.principal_id <> r.user_id
                      and ra.role_id in (select fm.role_id from kortix.roles fm where fm.account_id is null and fm.key = 'folder-manager')) as takeover_live,
           least(
             (select min(ra.created_at) from kortix.role_assignments ra where ${ownFolderRow('ra')}
                and ra.scope_id = r.project_id and lower(ra.object_id) = lower(r.folder) and ra.principal_id <> r.user_id),
             (select min(g.occurred_at) from kortix.audit_events g
               where g.account_id = r.account_id and g.occurred_at > r.revoked_at and g.action = 'iam.assignment.granted'
                 and g.after->>'object_type' = 'folder' and g.after->>'principal_type' = 'user' and g.after->>'source' = 'system'
                 and g.after->>'role_key' = 'folder-manager' and g.after->>'scope_id' = r.project_id::text
                 and lower(g.after->>'object_id') = lower(r.folder) and g.after->>'principal_id' <> r.user_id::text)
           ) as taken_at,
           (select m.user_id from kortix.account_members m
             where m.account_id = r.account_id and m.account_role = 'owner' and m.user_id <> r.user_id
             order by m.joined_at asc limit 1) as owner_id
      from revoked r
      left join kortix.drives d on d.project_id = r.project_id and d.account_id = r.account_id and d.kind = 'project'
     order by r.revoked_at, r.account_id, r.folder
  `)) as unknown as CandidateRow[];
}

const iso = (value: string | Date): string => new Date(value).toISOString();

function classify(row: CandidateRow, clash: boolean): BackfillClass {
  if (row.member_now) return 'rejoined';
  if (!row.drive_id) return 'noDrive';
  if (row.taken_at !== null || clash || row.other_record_live) return 'needsPerson';
  if (!row.user_exists) return 'userDeleted';
  if (!row.record_live) return row.owner_id ? 'restore' : 'restoreNoOwner';
  return row.owner_id && !row.takeover_live ? 'takeover' : 'done';
}

/** The plan, and with `apply` the writes. `accountId` limits it to one account. */
export async function planOffboardFolderBackfill(input: { apply: boolean; accountId?: string | null }): Promise<OffboardFolderBackfill> {
  const rows = await candidates(input.accountId ?? null);
  // Two people who left and lost the same name in one workspace: whose files the folder holds is a person's call.
  const lostBy = new Map<string, Set<string>>();
  for (const row of rows) {
    if (row.member_now) continue;
    const key = `${row.project_id}|${row.folder.toLowerCase()}`;
    lostBy.set(key, (lostBy.get(key) ?? new Set()).add(row.user_id));
  }
  const counts: OffboardFolderBackfill['counts'] = {
    candidates: rows.length,
    accounts: new Set(rows.map((row) => row.account_id)).size,
    restore: 0,
    restoreNoOwner: 0,
    takeover: 0,
    done: 0,
    needsPerson: 0,
    userDeleted: 0,
    noDrive: 0,
    rejoined: 0,
  };
  const report: OffboardFolderBackfill = { counts, needsPerson: [], userDeleted: [], written: { records: 0, takeovers: 0, raced: 0 } };
  const work: { row: CandidateRow; kind: BackfillClass }[] = [];
  for (const row of rows) {
    const kind = classify(row, (lostBy.get(`${row.project_id}|${row.folder.toLowerCase()}`)?.size ?? 0) > 1);
    counts[kind] += 1;
    const listed = { accountId: row.account_id, folder: row.folder, revokedAt: iso(row.revoked_at), takenAt: row.taken_at === null ? null : iso(row.taken_at) };
    if (kind === 'needsPerson') report.needsPerson.push(listed);
    if (kind === 'userDeleted') report.userDeleted.push(listed);
    if (kind === 'restore' || kind === 'restoreNoOwner' || kind === 'takeover') work.push({ row, kind });
  }
  if (!input.apply) return report;
  for (const { row, kind } of work) {
    const wrote = await restoreOne(row, kind);
    if (wrote === 'raced') report.written.raced += 1;
    else {
      report.written.records += wrote.record ? 1 : 0;
      report.written.takeovers += wrote.takeover ? 1 : 0;
    }
  }
  return report;
}

/** One folder's record and takeover, under the lock `ensurePersonalFolder` takes; 'raced' when someone holds the name now. */
async function restoreOne(row: CandidateRow, kind: BackfillClass): Promise<{ record: boolean; takeover: boolean } | 'raced'> {
  const drive = await findProjectDrive(row.project_id);
  if (!drive || drive.driveId !== row.drive_id) return 'raced';
  return withDbTransaction(async () => {
    await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`drive-personal-folder:${drive.driveId}`}, 0))`);
    const holders = (await db.execute(sql`
      select ra.principal_id from kortix.role_assignments ra
       where ${ownFolderRow('ra')} and ra.scope_id = ${row.project_id}::uuid and lower(ra.object_id) = lower(${row.folder})
    `)) as unknown as { principal_id: string }[];
    if (holders.some((holder) => holder.principal_id !== row.user_id)) return 'raced';
    const record = kind !== 'takeover' && holders.length === 0;
    if (record) await setFolderGrant({ drive, path: row.folder, principal: { type: 'user', id: row.user_id }, level: 'manage', grantedBy: null, source: 'system' });
    const takeover = !!row.owner_id && !row.takeover_live;
    // `manual` with no granter: the takeover `releaseMemberDrives` writes (`takeoverGrantIds`).
    if (takeover) await setFolderGrant({ drive, path: row.folder, principal: { type: 'user', id: row.owner_id! }, level: 'manage', grantedBy: null, source: 'manual' });
    return { record, takeover };
  });
}
