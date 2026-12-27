// A project's Files: one drive (kortix.drives, kind `project`) backed by one
// volume, and per-folder access held as ordinary object grants in
// kortix.role_assignments (object type `folder`, the folder path as object id).
//
// The row is written first; its volume is created by name the first time
// something writes to it or a session mounts it, so listing or browsing never
// creates storage. Every storage call addresses the volume by its
// deterministic name, never by the stored id.
//
// Sessions mount folders, not the drive: each folder the session may use is a
// subdirectory mount of the one volume, so the box sees nothing outside the
// folders it was given (a mount cannot hide part of itself from a box whose
// agent can become root).
//
// The volume lives in one Platinum region (`platinum_volume_region`, chosen
// from the project's `us_region` when the row is inserted), and every box of
// the project runs there (platform/services/sandbox-region.ts
// resolveSessionPlacement): a box mounts only a volume of its own region.

import { failureText } from '../shared/error-cause';
import { AsyncLocalStorage } from 'node:async_hooks';
import { logger } from '../lib/logger';
import { accountMembers, driveConflicts, driveMountRevocations, drives, iamRoles, projectSessionGroups, projectSessions, projectSpaceLinks, projectSpaceMembers, projectSpaces, roleAssignments, serviceAccounts, sessionSandboxes } from '@kortix/db';
import { PROJECT_FOLDER_APPS_DIR, PROJECT_FOLDER_MEMORY_DIR, SESSION_GROUPS_DIR, sessionGroupDriveFolder, spaceDriveFolders } from '@kortix/shared';
import { groupFolderAccess, ownerSeesGroup, spaceFolderMountable } from '../shared/session-group-access';
import { privateChannelAccess } from '../shared/space-access';
import { type SQL, and, asc, count, desc, eq, inArray, isNull, lt, lte, ne, or, sql } from 'drizzle-orm';
import { projectFeatureFlagEnabled, projectMetadataOf, requestProjectMetadata } from '../feature-flags/for-project';
import { hasAccountSessionOversight } from '../iam/session-oversight';
import { resolveProjectSandboxRegion } from '../platform/services/sandbox-region';
import { SYSTEM_ACTOR, assignRole, refuseImpersonatedGrantor, revokeAssignment, type Writer } from '../iam/assignments';
import { resolvePrincipal } from '../iam/authorize';
import { config } from '../config';
import { runAfterCommit } from '../shared/after-commit';
import { qualifiedColumn } from '../shared/sql-qualified-column';
import { db, withDbTransaction } from '../shared/db';
import { CONFIG_FOLDERS, CONFIG_ROOT_FILES, manifestNames } from '../shared/config-folders';
import { DRIVE_MOUNTS_FILE, type DriveMountsFileBody } from '@kortix/api-contract/sandbox-layout';
import { driveVolumeName, skippedDrivesMessage } from './access';
import {
  DESKTOP_MOUNT_PATH,
  DRIVES_ROOT,
  type FolderAccess,
  type FolderGrant,
  type FolderLevel,
  type FolderPrincipalType,
  type FolderSubject,
  type PlannedFolderMount,
  AGENT_MOUNT_PATH,
  MEMORY_DIR_NAME,
  NO_PRIVATE_CHANNEL_FOLDERS,
  PEOPLE_GRANTS_FROM,
  type PrivateChannelFolders,
  USERS_DIR,
  folderAccess,
  folderAccessAtLeast,
  isAgentFolder,
  pathWithinFolder,
  personalFolderName,
  personalFolderOf,
  planFolderMounts,
  privateChannelFolderOf,
  sessionMountCandidates,
  SPACE_NOTES_LINKS,
  type SpaceNotesLink,
  spaceNotesLines,
} from './folders';
import {
  DRIVE_MOVING_MESSAGE,
  type DriveVolume,
  DriveStorageError,
  attachSandboxVolume,
  detachSandboxVolume,
  endGuestHolders,
  driveStorageAvailable,
  execInSandbox,
  getDriveVolume,
  isMissingVolume,
  knownVolumeType,
  mountNotInGuest,
  moveVolumeFile,
  openDriveVolume,
  sandboxMountLimit,
  sandboxMountPaths,
  sandboxVolumeMounts,
  statVolumeFile,
  unmountGuestMountsExcept,
  unmountInGuest,
  writeVolumeFile,
  type VolumeInfo,
} from './volumes';
import { DRIVE_GUEST_STALE_KEY, guestStaleMark } from './guest-stale';
import { agentFolderGrantsFor, ensureAgentFolderMade, sessionAgentFolder } from './agent-folder';
import { isDriveSyncBox } from './sync';
import { callerGrants } from './caller-grants';
import { DRIVE_COPIES_METADATA_KEY, type OwnPicks, type RecordedDriveCopies, recordedDriveCopies, sessionFileScope, sessionGoalFolder, splitOwnPicks, withGoalFolder, withOwnMemory } from './own-files';
import { type ReachScope, OUTSIDE_SENDER_SOURCES, REACHED_BY_OTHERS, STARTER_DEPTH, STARTER_OF, markReachedSessions, reachScopeCte, sessionReachLockKey } from './session-reach';

export { SESSION_REACH_LOCK } from './session-reach';
import { moveFolderGrants } from './queries';
import {
  PROJECT_FOLDER_DIR,
  PROJECT_FOLDER_MOUNT_PRIORITY,
  type ProjectDriveState,
  type ProjectFolderLevels,
  type ProjectFolderRight,
  driveStateOf,
  personProjectFolderLevel,
  projectDriveState,
  projectFolderGrant,
  projectFolderGrants,
  projectFolderLive,
  sessionProjectFolderLevels,
  unmountedNoteOf,
  type WorkspaceFolder,
  workspaceFolderOf,
} from './project-folder';
import { projectsView } from '../workspaces/rows';
import { objectGrantScoped } from '../iam/workspace-scope';
import { pathAccessSeedOf, pathLevel } from '../iam/path-access';
import { workspaceMembersAmong } from '../iam/membership-read';
import { resolveFeatureFlag } from '../feature-flags/registry';

export type DriveRow = typeof drives.$inferSelect;

export const PROJECT_DRIVE_NAME = 'Files';

export interface DriveJson {
  driveId: string;
  accountId: string;
  projectId: string;
  kind: 'project';
  name: string;
  sizeBytes: number | null;
  /** What the project's Files may hold (drives/limits.ts); null when unknown. */
  sizeLimitBytes: number | null;
  fileCount: number | null;
  lastChangeAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** The caller's access at the top of the drive: `manage` for project admins. */
  access: FolderAccess;
  /** The caller's own folder, `/Users/<name>`. */
  personalFolder: string | null;
  /** "(conflict ...)" copies in folders the caller can see that nobody resolved or dismissed yet. */
  openConflicts: number;
}

export function toDriveJson(
  drive: DriveRow,
  extra: {
    access: FolderAccess;
    personalFolder: string | null;
    openConflicts?: number;
    stats?: VolumeInfo | null;
    /** The project's Files limit (drives/limits.ts); else the volume's own size. */
    limitBytes?: number | null;
  },
): DriveJson {
  const stats = extra.stats;
  const volumeLimit = stats?.size_limit_bytes != null ? Number(stats.size_limit_bytes) : null;
  return {
    driveId: drive.driveId,
    accountId: drive.accountId,
    projectId: drive.projectId ?? '',
    kind: 'project',
    name: drive.name,
    sizeBytes: stats ? Number(stats.logical_bytes ?? 0) : null,
    sizeLimitBytes: extra.limitBytes ?? volumeLimit,
    fileCount: stats ? Number(stats.file_count ?? 0) : null,
    lastChangeAt: stats?.last_commit_at ?? null,
    createdAt: drive.createdAt.toISOString(),
    updatedAt: drive.updatedAt.toISOString(),
    access: extra.access,
    personalFolder: extra.personalFolder,
    openConflicts: extra.openConflicts ?? 0,
  };
}

/** Account emails by user id. */
export async function userEmails(ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return out;
  const rows = (await db.execute(
    sql`SELECT id::text AS id, email FROM auth.users WHERE id = ANY(${`{${unique.join(',')}}`}::uuid[])`,
  )) as unknown as Array<{ id: string; email: string | null }>;
  for (const r of rows) if (r.email) out.set(r.id, r.email);
  return out;
}

/** Open conflict copies of a drive, as (path) rows. */
export async function openConflictRows(driveId: string) {
  return db
    .select()
    .from(driveConflicts)
    .where(and(eq(driveConflicts.driveId, driveId), isNull(driveConflicts.resolvedAt), isNull(driveConflicts.dismissedAt)))
    .orderBy(driveConflicts.detectedAt);
}

/** Open conflict copies per drive. */
export async function openConflictCounts(driveIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!driveIds.length) return out;
  const rows = await db
    .select({ driveId: driveConflicts.driveId, n: count() })
    .from(driveConflicts)
    .where(
      and(inArray(driveConflicts.driveId, driveIds), isNull(driveConflicts.resolvedAt), isNull(driveConflicts.dismissedAt)),
    )
    .groupBy(driveConflicts.driveId);
  for (const r of rows) out.set(r.driveId, Number(r.n));
  return out;
}

/** The drive's volume as every storage call addresses it: by name, in its region, fenced while it moves. */
export function driveVolume(drive: Pick<DriveRow, 'platinumVolumeName' | 'platinumVolumeRegion' | 'platinumVolumeMove'>): DriveVolume {
  const move = drive.platinumVolumeMove;
  return {
    name: drive.platinumVolumeName,
    region: drive.platinumVolumeRegion ?? null,
    ...(move && !move.finished_at ? { moving: true } : {}),
  };
}

/** Volume stats, best effort: a slow or failed lookup reads as null. */
export async function driveStats(drive: DriveRow): Promise<VolumeInfo | null> {
  if (!driveStorageAvailable() || !drive.platinumVolumeId) return null;
  return getDriveVolume(driveVolume(drive), AbortSignal.timeout(3_000)).catch(() => null);
}

export async function getDrive(driveId: string): Promise<DriveRow | null> {
  const [row] = await db.select().from(drives).where(eq(drives.driveId, driveId)).limit(1);
  return row ?? null;
}

export async function findProjectDrive(projectId: string): Promise<DriveRow | null> {
  const [row] = await db
    .select()
    .from(drives)
    .where(and(eq(drives.projectId, projectId), eq(drives.kind, 'project')))
    .limit(1);
  return row ?? null;
}

/**
 * The project's drive, created on first use. It shares nothing: a person
 * reaches their own folder and the Drives of the agents they may use. Its
 * volume lives where the project's sessions run now (the `us_region` flag),
 * for good: a later flag change moves the sessions to the drive, never the
 * drive.
 */
export async function ensureProjectDrive(accountId: string, projectId: string): Promise<DriveRow> {
  const existing = await findProjectDrive(projectId);
  if (existing) return existing;
  const driveId = crypto.randomUUID();
  const [project] = await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, projectId)).limit(1);
  const [created] = await db
    .insert(drives)
    .values({
      driveId,
      accountId,
      projectId,
      kind: 'project',
      name: PROJECT_DRIVE_NAME,
      platinumVolumeName: driveVolumeName(driveId),
      // An account with the EU data boundary keeps its Files in the home region (EU).
      platinumVolumeRegion: (await resolveProjectSandboxRegion(projectId, project?.metadata ?? null)) ?? null,
    })
    .onConflictDoNothing()
    .returning();
  if (!created) {
    // Lost the insert race to a concurrent request: that row is ours too.
    const raced = await findProjectDrive(projectId);
    if (!raced) throw new Error('project drive vanished after a conflicting insert');
    return raced;
  }
  // Private channels made before the drive: their members' grants.
  await syncPrivateChannelGrants(created);
  return created;
}

/**
 * Open (create when missing) the drive's volume in its region and return the
 * volume every storage call uses. A drive that never had a volume gets a
 * shared one when KORTIX_SHARED_DRIVES is on and storage serves shared
 * volumes, else a block volume as before (drives/volumes.ts openDriveVolume).
 */
export async function openVolumeFor(drive: DriveRow, signal?: AbortSignal): Promise<DriveVolume> {
  const volume = driveVolume(drive);
  const vol = await openDriveVolume(volume, signal, { preferShared: config.KORTIX_SHARED_DRIVES && !drive.platinumVolumeId });
  if (drive.platinumVolumeId !== vol.id) {
    // Only while the row still names this volume: a row read before a region
    // move swapped it must not put an old volume's id on the moved row.
    await db
      .update(drives)
      .set({ platinumVolumeId: vol.id, updatedAt: new Date() })
      .where(and(eq(drives.driveId, drive.driveId), eq(drives.platinumVolumeName, volume.name)));
    drive.platinumVolumeId = vol.id;
  }
  return volume;
}

/** A read: a drive with no volume yet (or none on this storage account) answers `empty`. */
export async function readDriveVolume<T>(drive: DriveRow, op: (volume: DriveVolume) => Promise<T>, empty: () => T): Promise<T> {
  if (!drive.platinumVolumeId) return empty();
  try {
    return await op(driveVolume(drive));
  } catch (err) {
    if (isMissingVolume(err)) return empty();
    throw err;
  }
}

/** A write: creates the volume on first use, and again if storage lost it. */
export async function writeDriveVolume<T>(drive: DriveRow, op: (volume: DriveVolume) => Promise<T>): Promise<T> {
  if (!drive.platinumVolumeId) return op(await openVolumeFor(drive));
  try {
    return await op(driveVolume(drive));
  } catch (err) {
    if (!isMissingVolume(err)) throw err;
    return op(await openVolumeFor(drive));
  }
}

// ─── Folder grants ─────────────────────────────────────────────────────────

const LEVEL_BY_ROLE: Record<string, FolderLevel> = {
  'folder-reader': 'read',
  'folder-writer': 'write',
  'folder-manager': 'manage',
};
const ROLE_BY_LEVEL: Record<FolderLevel, string> = {
  read: 'folder-reader',
  write: 'folder-writer',
  manage: 'folder-manager',
};

/** How the grant store names a principal kind. */
function storePrincipalType(type: FolderPrincipalType): 'user' | 'group' | 'service_account' {
  return type === 'agent' ? 'service_account' : type;
}

/** The columns of a folder grant row (`listFolderGrants`). */
const FOLDER_GRANT_COLUMNS = {
  assignmentId: roleAssignments.assignmentId,
  principalType: roleAssignments.principalType,
  principalId: roleAssignments.principalId,
  objectId: roleAssignments.objectId,
  source: roleAssignments.source,
  roleKey: iamRoles.key,
};

/** The live folder grant rows of `projectId` in `accountId`: every principal, every source. */
function folderGrantRowsWhere(accountId: string, projectId: string): SQL | undefined {
  return and(
    eq(roleAssignments.accountId, accountId),
    objectGrantScoped(),
    eq(roleAssignments.scopeId, projectId),
    eq(roleAssignments.objectType, 'folder'),
    isNull(iamRoles.accountId),
    or(isNull(roleAssignments.expiresAt), sql`${roleAssignments.expiresAt} > now()`),
  );
}

/**
 * Every live folder grant of a project's drive that counts: grants to agents,
 * and the ones Kortix made for people (their own folder, a private channel's
 * members). A grant to the whole project reaches nobody. A grant a person
 * made for another person or team counts only with `opts.people`
 * (`path_access` on, Drive-style Access Plan A2.6) and only when made on or
 * after {@link PEOPLE_GRANTS_FROM} (decision AD16). Without it, Drive is
 * agent-first: a person reaches a folder only through an agent they may use,
 * and those rows stay in `role_assignments`, inert. A share with a person
 * never reaches their sessions (`grantReachesSessions`, decision AD12). With
 * `opts.people`, an owner's takeover of a departed member's folder
 * ({@link takeoverGrantIds}) counts whatever its date: Kortix made it. A
 * share with a person or a team in `/Project` counts like one anywhere
 * (decision AD98): it raises the level their project rights give them.
 */
export async function listFolderGrants(drive: DriveRow, opts: { people?: boolean } = {}): Promise<FolderGrant[]> {
  if (!drive.projectId) return [];
  const where = folderGrantRowsWhere(drive.accountId, drive.projectId);
  // Flag off: the statement it always ran. With people grants, each row's age and granter too.
  const rows: FolderGrantRow[] = opts.people
    ? await db
        .select({ ...FOLDER_GRANT_COLUMNS, createdAt: roleAssignments.createdAt, grantedBy: roleAssignments.grantedBy })
        .from(roleAssignments)
        .innerJoin(iamRoles, eq(iamRoles.roleId, roleAssignments.roleId))
        .where(where)
        .orderBy(asc(roleAssignments.createdAt))
    : await db.select(FOLDER_GRANT_COLUMNS).from(roleAssignments).innerJoin(iamRoles, eq(iamRoles.roleId, roleAssignments.roleId)).where(where).orderBy(asc(roleAssignments.createdAt));
  const takeovers = opts.people ? takeoverGrantIds(rows) : null;
  return rows.flatMap((r) => {
    const level = LEVEL_BY_ROLE[r.roleKey];
    if (!level || !r.objectId) return [];
    const principalType: FolderPrincipalType | null =
      r.principalType === 'service_account'
        ? 'agent'
        : r.principalType === 'user' || r.principalType === 'group'
          ? r.principalType
          : null;
    if (!principalType) return [];
    if (principalType !== 'agent' && r.source !== 'system' && !(r.source === 'manual' && r.createdAt && r.createdAt >= PEOPLE_GRANTS_FROM) && !takeovers?.has(r.assignmentId)) return [];
    return [{ grantId: r.assignmentId, path: r.objectId, level, principalType, principalId: r.principalId, source: r.source }];
  });
}

/** A folder grant row as {@link listFolderGrants} reads it; `createdAt` and `grantedBy` only with people grants. */
type FolderGrantRow = { assignmentId: string; principalType: string; principalId: string; objectId: string | null; source: string; roleKey: string; createdAt?: Date; grantedBy?: string | null };

/**
 * The takeover grants among `rows` (one drive's folder grants): the grant
 * {@link releaseMemberDrives} writes when a member leaves, `manage` on their
 * own folder (`/Users/<name>`) to an owner, `manual`, with no granter, while
 * the folder's own `system` grant still names the member. Kortix made it, so
 * it counts whatever its date and the cleanup of old shares never deletes it
 * ({@link oldPeopleGrants}); it is no share, and like one it never reaches a
 * session (decision AD12).
 */
function takeoverGrantIds(rows: readonly FolderGrantRow[]): Set<string> {
  const ownerOf = new Map<string, Set<string>>();
  for (const r of rows) {
    if (r.source === 'system' && r.principalType === 'user' && r.roleKey === ROLE_BY_LEVEL.manage && r.objectId && personalFolderOf(r.objectId) === r.objectId) {
      ownerOf.set(r.objectId, (ownerOf.get(r.objectId) ?? new Set()).add(r.principalId));
    }
  }
  const ids = new Set<string>();
  for (const r of rows) {
    if (r.source !== 'manual' || r.principalType !== 'user' || r.grantedBy !== null || r.roleKey !== ROLE_BY_LEVEL.manage || !r.objectId) continue;
    if ([...(ownerOf.get(r.objectId) ?? [])].some((owner) => owner !== r.principalId)) ids.add(r.assignmentId);
  }
  return ids;
}

/**
 * The own folders in `drive` that belong to nobody now: every person whose own
 * folder it is (its `system` record) is out of the account, or is `leaving`,
 * and no member manages it through a takeover ({@link takeoverGrantIds}).
 * {@link releaseMemberDrives} passes each to an owner.
 */
async function ownFoldersNoMemberManages(drive: DriveRow, leaving: string): Promise<string[]> {
  if (!drive.projectId) return [];
  const [rows, members] = await Promise.all([
    db
      .select({ ...FOLDER_GRANT_COLUMNS, grantedBy: roleAssignments.grantedBy })
      .from(roleAssignments)
      .innerJoin(iamRoles, eq(iamRoles.roleId, roleAssignments.roleId))
      .where(folderGrantRowsWhere(drive.accountId, drive.projectId)),
    db.select({ userId: accountMembers.userId }).from(accountMembers).where(eq(accountMembers.accountId, drive.accountId)),
  ]);
  const member = new Set(members.map((m) => m.userId).filter((id) => id !== leaving));
  const takeovers = takeoverGrantIds(rows);
  const kept = new Set<string>();
  const folders = new Set<string>();
  for (const r of rows) {
    if (!r.objectId) continue;
    if (takeovers.has(r.assignmentId) && member.has(r.principalId)) kept.add(r.objectId);
    if (r.source === 'system' && r.principalType === 'user' && r.roleKey === ROLE_BY_LEVEL.manage && personalFolderOf(r.objectId) === r.objectId) {
      if (member.has(r.principalId)) kept.add(r.objectId);
      else folders.add(r.objectId);
    }
  }
  return [...folders].filter((folder) => !kept.has(folder));
}

/** SQL: the `role_assignments` row is a takeover grant ({@link takeoverGrantIds}). */
function isTakeoverGrantSql(): SQL {
  return sql`(${qualifiedColumn(roleAssignments.principalType)} = 'user'
    and ${qualifiedColumn(roleAssignments.grantedBy)} is null
    and ${qualifiedColumn(roleAssignments.objectId)} ~ '^/Users/[^/]+$'
    and ${qualifiedColumn(roleAssignments.roleId)} in (select tr.role_id from kortix.roles tr where tr.account_id is null and tr.key = ${ROLE_BY_LEVEL.manage})
    and exists (
      select 1 from kortix.role_assignments own
        join kortix.roles orole on orole.role_id = own.role_id
       where own.scope_id = ${qualifiedColumn(roleAssignments.scopeId)}
         and own.object_type = 'folder'
         and own.object_id = ${qualifiedColumn(roleAssignments.objectId)}
         and own.source = 'system'
         and own.principal_type = 'user'
         and own.principal_id <> ${qualifiedColumn(roleAssignments.principalId)}
         and orole.account_id is null
         and orole.key = ${ROLE_BY_LEVEL.manage}))`;
}

/** A share with a person or a team made before {@link PEOPLE_GRANTS_FROM} (decision AD16): it never counts. */
export interface OldPeopleGrant {
  assignmentId: string;
  accountId: string;
  projectId: string;
  principalType: 'user' | 'group';
}

/**
 * The shares with a person or a team made before {@link PEOPLE_GRANTS_FROM}
 * (Drive-style Access Plan A2.8, decision AD16): `manual` folder rows to a
 * `user` or a `group`, live or expired, of `projectId` (or of every project).
 * Never a row Kortix made (`source = 'system'`: people's own folders, private
 * channels'; an owner's takeover of a departed member's folder, `manual` but
 * Kortix's: {@link takeoverGrantIds}) and never a grant to an agent.
 */
export async function oldPeopleGrants(projectId: string | null): Promise<OldPeopleGrant[]> {
  const rows = await db
    .select({
      assignmentId: roleAssignments.assignmentId,
      accountId: roleAssignments.accountId,
      projectId: roleAssignments.scopeId,
      principalType: roleAssignments.principalType,
    })
    .from(roleAssignments)
    .where(
      and(
        objectGrantScoped(),
        eq(roleAssignments.objectType, 'folder'),
        inArray(roleAssignments.principalType, ['user', 'group']),
        eq(roleAssignments.source, 'manual'),
        lt(roleAssignments.createdAt, PEOPLE_GRANTS_FROM),
        projectId ? eq(roleAssignments.scopeId, projectId) : undefined,
        sql`not ${isTakeoverGrantSql()}`,
      ),
    )
    .orderBy(asc(roleAssignments.createdAt));
  return rows.flatMap((r) => (r.projectId && (r.principalType === 'user' || r.principalType === 'group') ? [{ ...r, projectId: r.projectId, principalType: r.principalType }] : []));
}

/**
 * Deletes {@link oldPeopleGrants} of `projectId` (or of every project), one
 * audited revoke each (`iam.assignment.revoked`, by Kortix). The
 * `path_access` switch runs it for its workspace before it writes the flag
 * (feature-flags/write.ts), so those shares never count; the operator script
 * `apps/api/scripts/delete-old-people-folder-grants.ts` runs it for every
 * workspace. Idempotent. Returns the number deleted.
 */
export async function deleteOldPeopleGrants(projectId: string | null): Promise<number> {
  const rows = await oldPeopleGrants(projectId);
  for (const row of rows) await revokeAssignment(SYSTEM_ACTOR, row.accountId, row.assignmentId, { skipWriterAuthz: true });
  return rows.length;
}

/**
 * Revokes the shares with person `userId` in `projectId`: the manual Drive
 * shares (`manual` folder rows to the user, of any date, live or expired)
 * and every config grant to the user (`config` rows: a share of a path of
 * `/Config/agents`, `/Config/skills` or `/Config`, of any source), one audited revoke each
 * (`iam.assignment.revoked`, by `writer`), as {@link deleteOldPeopleGrants}
 * revokes. Never a folder row Kortix made (their own folder), never a share
 * with a team. `folderShares: false` revokes the config grants only.
 * Removing a person from a project runs it (projects/routes/project-access.ts):
 * while `path_access` is on, both kinds, since a share with a person counts
 * then and must not count again when they are added back; while it is off
 * on a seeded workspace, the config grants only (a Drive share with a person
 * stays inert, as before). An access change that leaves them outside the
 * workspace runs it too, by Kortix ({@link revokeSharesOfUnreached}).
 * Removing them from the account revokes every grant they hold already
 * (accounts/core/offboard-member.ts). Returns the number revoked.
 */
export async function revokePersonShares(
  writer: Writer,
  accountId: string,
  projectId: string,
  userId: string,
  opts: { folderShares?: boolean } = {},
): Promise<number> {
  const folderShares = opts.folderShares !== false;
  const rows = await db
    .select({ assignmentId: roleAssignments.assignmentId })
    .from(roleAssignments)
    .where(
      and(
        eq(roleAssignments.accountId, accountId),
        objectGrantScoped(),
        eq(roleAssignments.scopeId, projectId),
        eq(roleAssignments.principalType, 'user'),
        eq(roleAssignments.principalId, userId),
        folderShares
          ? or(and(eq(roleAssignments.objectType, 'folder'), eq(roleAssignments.source, 'manual')), eq(roleAssignments.objectType, 'config'))
          : eq(roleAssignments.objectType, 'config'),
      ),
    );
  for (const row of rows) await revokeAssignment(writer, accountId, row.assignmentId, { skipWriterAuthz: true });
  return rows.length;
}

/**
 * Revokes the person shares ({@link revokePersonShares}, by Kortix) of each
 * person in `scope` who no longer reaches the workspace they hold one in
 * (iam/membership-read.ts `workspaceMembersAmong`, the rule
 * `effectiveProjectRole` uses): their config grants while `path_access` is
 * on or the workspace is seeded, and their manual Drive shares while it is
 * on, as removing them from the project revokes them. An access change runs
 * it ({@link followAccessChange}): a team membership removed, a team
 * deleted, a role revoked, lowered or lapsed. So a share never counts again
 * when the person reaches the workspace again (added back to the team). One
 * read when no person in `scope` holds a share. Returns the number revoked.
 */
export async function revokeSharesOfUnreached(scope: { accountId: string } | { projectId: string }): Promise<number> {
  const held = await db
    .selectDistinct({ accountId: roleAssignments.accountId, projectId: roleAssignments.scopeId, userId: roleAssignments.principalId, objectType: roleAssignments.objectType })
    .from(roleAssignments)
    .where(
      and(
        'accountId' in scope ? eq(roleAssignments.accountId, scope.accountId) : eq(roleAssignments.scopeId, scope.projectId),
        objectGrantScoped(),
        eq(roleAssignments.principalType, 'user'),
        or(eq(roleAssignments.objectType, 'config'), and(eq(roleAssignments.objectType, 'folder'), eq(roleAssignments.source, 'manual'))),
      ),
    );
  if (held.length === 0) return 0;
  let revoked = 0;
  for (const projectId of new Set(held.map((h) => h.projectId).filter((id): id is string => id !== null))) {
    const rows = held.filter((h) => h.projectId === projectId);
    const [project] = await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, projectId));
    if (!project) continue;
    const on = resolveFeatureFlag(project.metadata, 'path_access');
    const seeded = pathAccessSeedOf(project.metadata) !== null;
    const holders = [...new Set(rows.filter((h) => (h.objectType === 'config' ? on || seeded : on)).map((h) => h.userId))];
    if (holders.length === 0) continue;
    const accountId = rows[0]!.accountId;
    const reached = new Set((await workspaceMembersAmong(accountId, projectId, holders)).map((r) => r.user_id));
    for (const userId of holders) {
      if (!reached.has(userId)) revoked += await revokePersonShares(SYSTEM_ACTOR, accountId, projectId, userId, { folderShares: on });
    }
  }
  return revoked;
}

/**
 * Deletes the folder grants of `projectId` in the project folder
 * (`/Project` and below) that do not count with `path_access` off
 * (`grantCounts`, drives/folders.ts): once the import made the folder, a
 * grant anyone made there (not `system`) counts for nothing. With the flag
 * on every grant counts (A2.7), so the switch to on runs this
 * (feature-flags/write.ts): a share made there before the switch does not
 * start counting at it. `before`: the first switch's time on a workspace
 * seeded before (`path_access_seed.at`); a share made after it, while the
 * flag was on, was made to count and stays. Null on the first switch: every
 * such grant goes. Nothing while the folder is not made: every grant counts
 * already. One audited revoke each, by Kortix. Returns the number deleted.
 */
export async function deleteInertProjectFolderGrants(projectId: string, folderMade: boolean, before: Date | null = null): Promise<number> {
  if (!folderMade) return 0;
  const rows = await db
    .select({ assignmentId: roleAssignments.assignmentId, accountId: roleAssignments.accountId })
    .from(roleAssignments)
    .where(
      and(
        objectGrantScoped(),
        eq(roleAssignments.scopeId, projectId),
        eq(roleAssignments.objectType, 'folder'),
        ne(roleAssignments.source, 'system'),
        or(eq(roleAssignments.objectId, PROJECT_FOLDER_DIR), sql`${roleAssignments.objectId} like ${`${PROJECT_FOLDER_DIR}/%`}`),
        ...(before ? [lt(roleAssignments.createdAt, before)] : []),
      ),
    );
  for (const row of rows) await revokeAssignment(SYSTEM_ACTOR, row.accountId, row.assignmentId, { skipWriterAuthz: true });
  return rows.length;
}

/**
 * Give one principal one level on one folder, replacing what it had there.
 * The caller checked who may. The grant store's upsert keeps a row's
 * `created_at`, so a grant made again keeps its first date. One route makes
 * a `manual` grant to a person or a team: `PUT /drives/:id/access` while
 * `path_access` is on ({@link shareFolderWithPeople}, A2.10); the IAM
 * assignment routes take no `folder` object. Kortix's own writers: the fold
 * of the earlier drives (scripts/fold-drives.ts), whose shares were made
 * before 2026-11-03 and keep that date (they never count, decision AD16), and
 * an owner's takeover ({@link releaseMemberDrives}), which counts whatever
 * its date ({@link takeoverGrantIds}).
 */
export async function setFolderGrant(input: {
  drive: DriveRow;
  path: string;
  principal: { type: FolderPrincipalType; id: string };
  level: FolderLevel;
  grantedBy: string | null;
  source?: 'manual' | 'system';
}): Promise<string> {
  const { drive } = input;
  if (!drive.projectId) throw new Error('only a project drive has folder grants');
  refuseImpersonatedGrantor(input.grantedBy, drive.accountId);
  const principalType = storePrincipalType(input.principal.type);
  const assignment = await assignRole(SYSTEM_ACTOR, drive.accountId, {
    principal: { type: principalType, id: input.principal.id },
    roleKey: ROLE_BY_LEVEL[input.level],
    scope: { type: 'project', id: drive.projectId },
    object: { type: 'folder', id: input.path },
    source: input.source ?? 'manual',
    grantedBy: input.grantedBy,
  });
  // One level per (principal, folder): the other two roles go.
  const others = await db
    .select({ id: roleAssignments.assignmentId })
    .from(roleAssignments)
    .innerJoin(iamRoles, eq(iamRoles.roleId, roleAssignments.roleId))
    .where(
      and(
        eq(roleAssignments.accountId, drive.accountId),
        objectGrantScoped(),
        eq(roleAssignments.scopeId, drive.projectId),
        eq(roleAssignments.objectType, 'folder'),
        eq(roleAssignments.objectId, input.path),
        eq(roleAssignments.principalType, principalType),
        eq(roleAssignments.principalId, input.principal.id),
        ne(roleAssignments.assignmentId, assignment.assignmentId),
      ),
    );
  for (const o of others) await revokeAssignment(SYSTEM_ACTOR, drive.accountId, o.id, { skipWriterAuthz: true });
  return assignment.assignmentId;
}

/**
 * Share Files folder `path` with a person or a team at `level` (Drive-style
 * Access Plan A2.10, `path_access` on): a `manual` grant, which counts for
 * them from now on (`listFolderGrants` with people) and never reaches a
 * session of theirs (decision AD12, `grantReachesSessions`). A row of theirs
 * on the path made before {@link PEOPLE_GRANTS_FROM} goes first, one audited
 * revoke each: the store's upsert would keep its date, and the share would
 * never count (AD16). Null, and nothing written, when Kortix gave them their
 * access there (a `system` row: a person's own folder): a share would replace
 * it ({@link setFolderGrant} keeps one level per principal and folder). The caller checked who may share and
 * who may receive.
 */
export async function shareFolderWithPeople(input: {
  drive: DriveRow;
  path: string;
  principal: { type: 'user' | 'group'; id: string };
  level: FolderLevel;
  grantedBy: string;
}): Promise<string | null> {
  const { drive } = input;
  if (!drive.projectId) throw new Error('only a project drive has folder grants');
  const held = await db
    .select({ id: roleAssignments.assignmentId, source: roleAssignments.source, createdAt: roleAssignments.createdAt })
    .from(roleAssignments)
    .where(
      and(
        eq(roleAssignments.accountId, drive.accountId),
        objectGrantScoped(),
        eq(roleAssignments.scopeId, drive.projectId),
        eq(roleAssignments.objectType, 'folder'),
        eq(roleAssignments.objectId, input.path),
        eq(roleAssignments.principalType, input.principal.type),
        eq(roleAssignments.principalId, input.principal.id),
      ),
    );
  if (held.some((row) => row.source === 'system')) return null;
  for (const row of held) {
    if (row.createdAt < PEOPLE_GRANTS_FROM) await revokeAssignment(SYSTEM_ACTOR, drive.accountId, row.id, { skipWriterAuthz: true });
  }
  return setFolderGrant({ ...input, source: 'manual' });
}

/**
 * One general access row of a Files folder at "Can list" (decision AD82): a
 * `project` row (everyone in the workspace) with the `folder-lister` role.
 * It shows the names of its folder and everything below it, and opens
 * nothing: no content reader ({@link listFolderGrants}) reads it.
 */
export interface FolderListRow {
  grantId: string;
  path: string;
  level: 'list';
  /** `seed`: Kortix wrote it (a new folder, the switch, the one-time step); `manual`: a person set it. */
  source: string;
}

/** The system role of a "Can list" row (migration 20261216221816996). */
export const FOLDER_LIST_ROLE = 'folder-lister';

/** The general access rows at "Can list" of a project's Files ({@link FolderListRow}), oldest first. */
export async function listFolderListRows(drive: Pick<DriveRow, 'accountId' | 'projectId'>): Promise<FolderListRow[]> {
  if (!drive.projectId) return [];
  const rows = await db
    .select({ assignmentId: roleAssignments.assignmentId, objectId: roleAssignments.objectId, source: roleAssignments.source })
    .from(roleAssignments)
    .innerJoin(iamRoles, eq(iamRoles.roleId, roleAssignments.roleId))
    .where(
      and(
        folderGrantRowsWhere(drive.accountId, drive.projectId),
        eq(roleAssignments.principalType, 'project'),
        eq(roleAssignments.principalId, drive.projectId),
        eq(iamRoles.key, FOLDER_LIST_ROLE),
      ),
    )
    .orderBy(asc(roleAssignments.createdAt));
  return rows.flatMap((r) => (r.objectId ? [{ grantId: r.assignmentId, path: r.objectId, level: 'list' as const, source: r.source }] : []));
}

/**
 * Give everyone in the workspace "Can list" on Files folder `path` (AD82):
 * one `project` row, `folder-lister`. Idempotent: a second call keeps the
 * row (the store upserts one row per principal, role and object). The
 * caller checked who may and that the folder may hold one
 * (`generalListFolder`).
 */
export async function setFolderListRow(drive: DriveRow, path: string, opts: { grantedBy: string | null; source: 'seed' | 'manual' }): Promise<string> {
  if (!drive.projectId) throw new Error('only a project drive has folder grants');
  refuseImpersonatedGrantor(opts.grantedBy, drive.accountId);
  const assignment = await assignRole(SYSTEM_ACTOR, drive.accountId, {
    principal: { type: 'project', id: drive.projectId },
    roleKey: FOLDER_LIST_ROLE,
    scope: { type: 'project', id: drive.projectId },
    object: { type: 'folder', id: path },
    source: opts.source,
    grantedBy: opts.grantedBy,
  });
  return assignment.assignmentId;
}

/** Remove every "Can list" row on `path` and below it: the folder is gone (a delete). */
export async function removeFolderListRowsUnder(drive: DriveRow, path: string): Promise<number> {
  const rows = (await listFolderListRows(drive)).filter((r) => pathWithinFolder(r.path, path));
  for (const r of rows) await removeFolderGrant(drive, r.grantId);
  return rows.length;
}

export async function removeFolderGrant(drive: DriveRow, grantId: string): Promise<void> {
  await revokeAssignment(SYSTEM_ACTOR, drive.accountId, grantId, { skipWriterAuthz: true });
}

/**
 * A person's own folder: the folder under /Users that Kortix gave them `manage` on.
 * It also finds the folder of a person who left the account: their own folder grant
 * stays as the record (iam/own-folder-grant.ts). A reader that may name a person who
 * left (a DM's person, a Bot's owner) asks {@link memberPersonalFolder}.
 */
export function personalFolderFor(grants: readonly FolderGrant[], userId: string): string | null {
  const own = grants.find(
    (g) =>
      g.source === 'system' &&
      g.principalType === 'user' &&
      g.principalId === userId &&
      g.level === 'manage' &&
      g.path.startsWith(`${USERS_DIR}/`) &&
      g.path.split('/').length === 3,
  );
  return own?.path ?? null;
}

/**
 * {@link personalFolderFor} for a reader that may name a person who left the account
 * (a DM's person, a Bot's owner): null once they are no member of `drive`'s account.
 * Their folder passed to an owner (`releaseMemberDrives`); nothing of theirs resolves
 * for a session, a turn or a wake. One membership read, only when a folder is found.
 */
export async function memberPersonalFolder(drive: Pick<DriveRow, 'accountId'>, grants: readonly FolderGrant[], userId: string): Promise<string | null> {
  const folder = personalFolderFor(grants, userId);
  return folder && (await inAccount(userId, drive.accountId)) ? folder : null;
}

/** At most this many names are looked up on the volume for one new folder; then the person's id names it. */
const PERSONAL_FOLDER_VOLUME_CHECKS = 10;

/**
 * The stem of the id-named fallback, `<base>~<user id>`. `personalFolderName` keeps only
 * `A-Za-z0-9._-` of a handle, so no email handle (and no `<handle>-<n>`) can name a folder in
 * this form: a person cannot sign up as someone else's fallback.
 */
const personalFolderIdStem = (base: string, userId: string) => `${base}~${userId}`;

/**
 * The `/Users/<name>` names (lower case) the database says belonged to someone: every grant row on
 * the folder or a path in it, whoever holds it (a kept record, an owner's takeover, a share), and
 * every own folder grant the audit trail shows to someone other than `userId` (granted, revoked or
 * expired). The trail keeps a name taken after its rows are gone: a deleted user, a cascade.
 */
async function takenPersonalFolderNames(drive: DriveRow, userId: string): Promise<Set<string>> {
  const rows = (await db.execute(sql`
    select lower(split_part(ra.object_id, '/', 3)) as name
      from kortix.role_assignments ra
     where ra.account_id = ${drive.accountId}::uuid
       and ra.scope_type in ('project', 'workspace') and ra.scope_id = ${drive.projectId}::uuid
       and ra.object_type = 'folder' and ra.object_id like '/Users/%'
    union
    select lower(split_part(d.row->>'object_id', '/', 3))
      from kortix.audit_events e
      cross join lateral (values (e.after), (e.before)) as d(row)
     where e.account_id = ${drive.accountId}::uuid
       and e.action in ('iam.assignment.granted', 'iam.assignment.revoked', 'iam.assignment.expired')
       and d.row->>'object_type' = 'folder' and d.row->>'principal_type' = 'user' and d.row->>'source' = 'system'
       and d.row->>'role_key' = 'folder-manager' and d.row->>'scope_id' = ${drive.projectId}
       and d.row->>'object_id' like '/Users/%' and d.row->>'principal_id' <> ${userId}
  `)) as unknown as { name: string }[];
  return new Set(rows.map((row) => row.name).filter(Boolean));
}

/**
 * Whether the folder exists on the drive's volume. A folder under `/Users` is made only as someone's
 * own (people cannot make one there), so one that exists was someone's, whatever the database says.
 * "Not found" and a drive with no volume yet: `free`. Any other storage answer: `unknown` (logged
 * once per folder made: after one, the caller asks the volume no more).
 */
async function personalFolderOnVolume(drive: DriveRow, path: string): Promise<'free' | 'taken' | 'unknown'> {
  try {
    return await readDriveVolume(drive, async (volume) => ((await statVolumeFile(volume, path)) ? 'taken' : 'free'), () => 'free' as const);
  } catch (err) {
    if (err instanceof DriveStorageError && err.status === 404) return 'free';
    logger.warn('[drives] own folder name: the volume did not answer; the person\'s id names the folder', {
      driveId: drive.driveId,
      error: failureText(err),
    });
    return 'unknown';
  }
}

/**
 * The first free name for a person's own folder. Every candidate must be free in the database (not in
 * `taken`); a name of `<base>`, `<base>-2`, … must also be free on the volume. When the volume cannot
 * clear one (a storage error, or {@link PERSONAL_FOLDER_VOLUME_CHECKS} names asked), the candidates
 * become `<base>~<user id>`, then `-2`, … ({@link personalFolderIdStem}), free in the database: a
 * storage error never blocks a person's folder and never gives a name the database or the volume
 * gave to someone. `seen` keeps the volume's answers across calls (before and under the lock).
 * `askVolume` false: the database decides alone (an id that is no user, which the grant refuses
 * before any storage call, as before).
 */
async function freePersonalFolderName(
  drive: DriveRow,
  userId: string,
  base: string,
  taken: ReadonlySet<string>,
  seen: Map<string, 'free' | 'taken' | 'unknown'>,
  askVolume: boolean,
): Promise<string> {
  let stem = base;
  for (let n = 1; ; n++) {
    const name = n === 1 ? stem : `${stem}-${n}`;
    const key = name.toLowerCase();
    if (taken.has(key)) continue;
    if (!askVolume || stem !== base) return name;
    const volumeAnswers = seen.size < PERSONAL_FOLDER_VOLUME_CHECKS && ![...seen.values()].includes('unknown');
    if (!seen.has(key) && volumeAnswers) seen.set(key, await personalFolderOnVolume(drive, `${USERS_DIR}/${name}`));
    const answer = seen.get(key);
    if (answer === 'free') return name;
    if (answer === 'taken') continue;
    stem = personalFolderIdStem(base, userId);
    n = 0;
  }
}

/**
 * The person's folder, `/Users/<name>`, made the first time they need it.
 *
 * A name that ever belonged to someone else is never given again, whatever happened to that person
 * (removed, left, deprovisioned, deleted, their rows cascaded away): a grant row names it, the audit
 * trail shows it as someone's own folder, or it exists on the volume. The next free `<name>-<n>` is
 * given instead; `<name>~<user id>` (or its next free `-<n>`) when the volume cannot answer.
 *
 * Picking a free name and granting it is one step per drive: a transaction
 * holding the drive's advisory lock re-reads the grants before choosing, so two
 * first visits whose handles match (alex@a, alex@b) cannot both pick /Users/alex.
 * The volume answers before the lock (a network call holds no transaction); under the
 * lock it is asked again only for a name the database took meanwhile.
 */
export async function ensurePersonalFolder(drive: DriveRow, userId: string, grants?: FolderGrant[]): Promise<string> {
  const existing = personalFolderFor(grants ?? (await listFolderGrants(drive)), userId);
  if (existing) return existing;
  const [person] = (await db.execute(sql`SELECT email FROM auth.users WHERE id = ${userId}::uuid`)) as unknown as Array<{ email: string | null }>;
  const base = personalFolderName(person?.email ?? null, userId);
  const seen = new Map<string, 'free' | 'taken' | 'unknown'>();
  if (person) await freePersonalFolderName(drive, userId, base, await takenPersonalFolderNames(drive, userId), seen, true);
  return withDbTransaction(async () => {
    await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`drive-personal-folder:${drive.driveId}`}, 0))`);
    const known = await listFolderGrants(drive);
    const raced = personalFolderFor(known, userId);
    if (raced) return raced;
    const taken = await takenPersonalFolderNames(drive, userId);
    for (const g of known) if (g.path.startsWith(`${USERS_DIR}/`)) taken.add(g.path.split('/')[2]!.toLowerCase());
    const path = `${USERS_DIR}/${await freePersonalFolderName(drive, userId, base, taken, seen, !!person)}`;
    await setFolderGrant({ drive, path, principal: { type: 'user', id: userId }, level: 'manage', grantedBy: null, source: 'system' });
    return path;
  });
}

/** A person as the folder rules see them on one drive. */
export interface DriveCaller {
  userId: string;
  subject: FolderSubject;
  grants: FolderGrant[];
  personalFolder: string;
}

/**
 * The person behind a request, as the folder rules see them: a project
 * admin (`may('write')`) manages every folder but people's own; everyone
 * writes their own folder (made when they have none). With `shared_drives`
 * on, they also reach the shared Drives added to an agent they may use
 * (`usableAgents`, the IAM answer); a session-bound credential reaches only
 * its own agent's. The Drive routes and the memory routes share it.
 */
export async function driveSubjectFor(
  drive: DriveRow,
  userId: string,
  may: (action: 'session' | 'write') => Promise<boolean>,
  /** The session-bound credential's session (`callerKortixSessionId`), null for a person. */
  bound: string | null = null,
  /**
   * A person's own credential (browser login or PAT, no session binding,
   * `isHumanCaller`): with the account's oversight policy on, a workspace
   * owner or admin then reaches people's own folders too. Never a session's
   * or an agent's.
   */
  human = false,
  /**
   * The agents the person may use (`filterAccessibleObjects`); absent: none.
   * `person`: as AD83 reads them (drives/agent-drives.ts `usableDriveAgents`).
   */
  usableAgents: (opts?: { person?: boolean }) => Promise<readonly string[]> = async () => [],
  /**
   * The person's project rights the project folder follows (the request's own
   * credential, `projectCapabilityAllowed`); absent: no person reaches it here.
   * A session-bound credential reaches it at its session's mount level instead.
   */
  projectRights?: (action: ProjectFolderRight) => Promise<boolean>,
  /**
   * Of these agents, the ones the person may write (the request's own
   * credential, drives/agent-drives.ts `writableDriveAgents`); absent: none.
   * With `kortix_v2_ux` on it gives write on their own folders
   * (`agentFolderGrantsFor`).
   */
  writableAgents: (agents: readonly string[]) => Promise<readonly string[]> = async () => [],
  /** What this request read already: the project row's drive state, and the session `bound` names. Absent: read here. */
  known: { state?: ProjectDriveState; session?: SessionFacts } = {},
): Promise<DriveCaller> {
  const state = known.state ?? (await projectDriveState(drive.projectId!));
  const shared = state.sharedDrives;
  // Every read below starts at once, and waits only for the read it names.
  const adminRead = may('write');
  // AD83 (`path_access` on): a person reads what each agent they may use reads, `shared_drives` on or off; a key that
  // acts as an agent uses none, and an agent whose rules do not read Files passes nothing on.
  const agentsRead: Promise<readonly string[]> = (async () =>
    bound ? (shared ? Promise.resolve(known.session ?? sessionFacts(bound)).then((s) => (s?.agentName ? [s.agentName] : [])) : []) : state.pathAccess ? usableAgents({ person: true }) : shared ? usableAgents() : [])();
  // `path_access` on: a share with the person or a team of theirs counts (A2.6), never for a session-bound credential (AD12).
  const people = { people: state.pathAccess };
  const storedRead = (async () => {
    let stored = await listFolderGrants(drive, people);
    const personalFolder = await ensurePersonalFolder(drive, userId, stored);
    if (!stored.some((g) => g.path === personalFolder)) stored = await listFolderGrants(drive, people);
    // A session-bound credential: AD12, and with `path_access` on its file scope (AD24). One helper for every reader (drives/caller-grants.ts).
    const counted = await callerGrants(stored, { userId, bound, pathAccess: state.pathAccess, personalFolder, ...(known.session ? { boundMetadata: known.session.metadata } : {}) });
    return { personalFolder, stored: counted.grants };
  })();
  const [admin, groupIds, agents, agentIds, { personalFolder, stored }, boundAgentFolder, folders, projectGrants, channelFolder] = await Promise.all([
    adminRead,
    groupIdsOf(userId, drive.accountId),
    agentsRead,
    agentsRead.then((names) => agentServiceAccountIds(drive.accountId, drive.projectId!, names)),
    storedRead,
    bound !== null && state.kortixBot && drive.kind === 'project' ? sessionAgentFolder(drive.projectId!, bound) : null,
    privateChannelFoldersFor(drive.projectId!, userId, bound),
    projectFolderGrantsFor(drive, state, userId, bound, projectRights, known.session),
    bound ? sessionPrivateChannelFolder(bound) : null,
  ]);
  // Membership is the key to a private channel's folder; its grant
  // (`syncPrivateChannelGrants`) only mirrors it. A grant whose channel the
  // caller may not see (left, removed, a session token of another thread)
  // counts for nothing, even before it is gone. Only the folders of the
  // project's private channels are reserved: any other path under `/Channels`
  // is an ordinary folder.
  let grants = onlyVisiblePrivateGrants(stored, folders);
  // Seeing a Space is the key to its folder: a grant computed now, never
  // stored, so sharing and unsharing take effect on the next request.
  for (const folder of folders.visible) {
    if (!folder.startsWith(`${SESSION_GROUPS_DIR}/`)) continue;
    grants = [...grants, { path: folder, level: 'write', principalType: 'user', principalId: userId, source: 'system' }];
  }
  // The project folder follows repository access the same way (`projectFolderGrantsFor`).
  // The admin rule stops there (`projectFolderMade`) while `path_access` is off (AD98).
  grants = [...grants, ...projectGrants];
  const { projectFolderMade, pathAccess, oneTree } = state;
  // Using a Bot is the key to its folder (`/Bots/<bot_id>`: its files and memory), the
  // same way: read for a Bot the person uses, write for one they configure. A
  // session's own credential mounts its Bot's folder through `planSessionDrives`.
  if (bound === null && drive.kind === 'project' && drive.projectId) {
    const { botFolderGrantsFor } = await import('../projects/surface');
    for (const bot of await botFolderGrantsFor(drive.projectId, drive.accountId, userId, admin)) {
      grants = [...grants, { path: bot.path, level: bot.level, principalType: 'user', principalId: userId, source: 'system' }];
    }
  }
  // With `kortix_v2_ux` on, a primary agent's own folder (`/Agents/<agent>`) the same way, whatever
  // `shared_drives` says: read for an agent the person may run, write for one they configure. A
  // session's own credential reaches its session's agent folder, as the session mounts it.
  if (state.kortixBot && drive.kind === 'project' && drive.projectId) {
    const own = (path: string, level: 'read' | 'write'): FolderGrant => ({ path, level, principalType: 'user', principalId: userId, source: 'system' });
    if (bound !== null) {
      if (boundAgentFolder) grants = [...grants, own(boundAgentFolder, 'write')];
    } else if (!admin) {
      // As AD83 reads them with `path_access` on (`agents`, `shared_drives` on or off); else, without it, as before.
      const usable = shared || state.pathAccess ? async () => agents : usableAgents;
      for (const g of await agentFolderGrantsFor({ projectId: drive.projectId, userId, usable, writable: writableAgents })) grants = [...grants, own(g.path, g.level)];
    }
  }
  const privateChannelFolders = folders.all;
  // A private channel's thread writes only its channel's folder (the twin of
  // `sessionMountCandidates`): its person's write elsewhere, admin included, is read here.
  if (channelFolder) {
    return {
      userId,
      grants: readOnlyOutside(grants, channelFolder),
      personalFolder,
      subject: { userId, groupIds, agentIds, admin: false, privateChannelFolders, projectFolderMade, pathAccess, oneTree },
    };
  }
  // People's own folders are private by default, admins included. Only the
  // account's owner-set "admins can open every session" policy opens them, to
  // a workspace owner or admin as a person (`hasAccountSessionOversight`).
  const adminPeople = admin && human && bound === null && (await hasAccountSessionOversight(userId, drive.accountId));
  return {
    userId,
    grants,
    personalFolder,
    // AD83: a folder granted to an agent the person may use reaches them at read at most.
    subject: { userId, groupIds, agentIds, admin, adminPeople, privateChannelFolders, projectFolderMade, pathAccess, oneTree, ...(pathAccess && bound === null ? { agentsReadOnly: true } : {}) },
  };
}

/**
 * The grants Kortix computes on the project folder for one caller while the
 * folder is live (drives/project-folder.ts): a session-bound credential gets its
 * session's mount levels (`/Project`, and with `path_access` on `/Project/Memory`
 * where it is higher), never its person's rights; a person gets the level of
 * their project rights (absent: none). With one tree the folder is `/Memory`
 * (`workspaceFolderOf`). Empty: no grant. `driveSubjectFor` and
 * the artifact access check (artifacts/service.ts) share it.
 */
export async function projectFolderGrantsFor(
  drive: DriveRow,
  state: ProjectDriveState,
  userId: string,
  bound: string | null,
  projectRights?: (action: ProjectFolderRight) => Promise<boolean>,
  boundSession?: SessionFacts,
): Promise<FolderGrant[]> {
  if (!projectFolderLive(state)) return [];
  const folder = workspaceFolderOf(state);
  if (bound) {
    const levels = await boundProjectFolderLevels(drive, state, bound, boundSession);
    return levels ? projectFolderGrants(userId, levels, folder) : [];
  }
  const level = projectRights ? await personProjectFolderLevel(projectRights) : null;
  return level ? [projectFolderGrant(userId, level, folder.dir)] : [];
}

/** A session-bound credential's levels on the project folder: its session's mount levels (`planSessionDrives`). */
async function boundProjectFolderLevels(drive: DriveRow, state: ProjectDriveState, sessionId: string, known?: SessionFacts): Promise<ProjectFolderLevels | null> {
  const session = known ?? (await sessionFacts(sessionId));
  if (!session || session.projectId !== drive.projectId) return null;
  return sessionProjectFolderLevels({ accountId: drive.accountId, projectId: drive.projectId, sessionId, session, pathAccess: state.pathAccess });
}

/** Every grant outside `channelFolder` at most `read`: what a private channel's thread may do with its person's access. */
export function readOnlyOutside(grants: FolderGrant[], channelFolder: string): FolderGrant[] {
  return grants.map((g) => (pathWithinFolder(g.path, channelFolder) || g.level === 'read' ? g : { ...g, level: 'read' as const }));
}

/** The project's private channel folders (`all`), and of them the ones the caller may see (`visible`). */
export interface PrivateChannelFolderAccess {
  all: PrivateChannelFolders;
  visible: ReadonlySet<string>;
}

/**
 * The one rule for a private channel's folder, for every reader of folder
 * grants (Drive routes, memory, artifacts): a grant in a private channel's
 * folder counts only when the folder is in `visible`
 * ({@link privateChannelFoldersFor}). A grant anywhere else, other paths under
 * `/Channels` included, is untouched.
 */
export function onlyVisiblePrivateGrants(grants: FolderGrant[], folders: PrivateChannelFolderAccess): FolderGrant[] {
  if (folders.all.size === 0) return grants;
  return grants.filter((g) => {
    const folder = privateChannelFolderOf(g.path, folders.all);
    return !folder || folders.visible.has(folder);
  });
}

/** `/Channels/<space_id>` of a private channel. */
function privateFolderOfSpace(spaceId: string): string | null {
  return spaceDriveFolders('channel', '', null, spaceId)?.files ?? null;
}

/**
 * The project's private channel folders, and the ones the caller may see
 * (`canSeeSpace`): a person's channels, or only its own thread's channel for a
 * session-bound credential (`bound`). One read, memoized with `hiddenSpaceIds`.
 */
export async function privateChannelFoldersFor(projectId: string, userId: string, bound: string | null): Promise<PrivateChannelFolderAccess> {
  const [{ all, hidden }, spaces] = await Promise.all([
    privateChannelAccess(projectId, userId, bound),
    groupFolderAccess(projectId, userId, bound, (accountId) => hasAccountSessionOversight(userId, accountId)),
  ]);
  // A Space's folder (`/Spaces/<group_id>`) is reserved the same way: only the people who see the space reach it.
  const allFolders = new Set<string>(spaces.all);
  const visible = new Set<string>(spaces.visible);
  for (const spaceId of all) {
    const folder = privateFolderOfSpace(spaceId);
    if (!folder) continue;
    allFolders.add(folder);
    if (!hidden.has(spaceId)) visible.add(folder);
  }
  return { all: allFolders, visible };
}

/** The project's private channel folders, read now (no memo): for mounts and grant sync. */
export async function projectPrivateChannelFolders(projectId: string): Promise<Set<string>> {
  const [channels, groups] = await Promise.all([
    privateChannelRows(projectId),
    db.select({ groupId: projectSessionGroups.groupId }).from(projectSessionGroups).where(eq(projectSessionGroups.projectId, projectId)),
  ]);
  return new Set([
    ...channels.flatMap((row) => (row.folder ? [row.folder] : [])),
    ...groups.flatMap((row) => {
      const folder = sessionGroupDriveFolder(row.groupId);
      return folder ? [folder] : [];
    }),
  ]);
}

/** The project's private channels (archived included) with their folder (`/Channels/<space_id>`) and slug. */
export async function privateChannelRows(
  projectId: string,
): Promise<Array<{ spaceId: string; slug: string | null; updatedAt: Date; folder: string | null }>> {
  const rows = await db
    .select({ spaceId: projectSpaces.spaceId, slug: projectSpaces.slug, updatedAt: projectSpaces.updatedAt })
    .from(projectSpaces)
    .where(and(eq(projectSpaces.projectId, projectId), eq(projectSpaces.kind, 'channel'), eq(projectSpaces.visibility, 'private')));
  return rows.map((row) => ({ ...row, folder: privateFolderOfSpace(row.spaceId) }));
}

/**
 * Bring the grants inside the project's private channel folders in line with
 * membership: one Kortix `write` grant per member on each channel's folder,
 * and no other grant anywhere inside one (a grant that moved in with a
 * converted folder goes too). A grant elsewhere under `/Channels` (a folder a
 * person made) is never touched. Returns how many grants went: the caller
 * enforces mounts when any did.
 */
export async function syncPrivateChannelGrants(drive: DriveRow): Promise<number> {
  if (!drive.projectId) return 0;
  const channels = await privateChannelRows(drive.projectId);
  const members = channels.length
    ? await db
        .select({ spaceId: projectSpaceMembers.spaceId, userId: projectSpaceMembers.userId })
        .from(projectSpaceMembers)
        .where(inArray(projectSpaceMembers.spaceId, channels.map((c) => c.spaceId)))
    : [];
  const folderOf = new Map(channels.map((c) => [c.spaceId, c.folder]));
  const want = new Set(members.flatMap((m) => (folderOf.get(m.spaceId) ? [`${folderOf.get(m.spaceId)}|${m.userId}`] : [])));
  const channelFolders = new Set(channels.flatMap((c) => (c.folder ? [c.folder] : [])));
  const have = (await listFolderGrants(drive)).filter((g) => privateChannelFolderOf(g.path, channelFolders));
  let removed = 0;
  const kept = new Set<string>();
  for (const g of have) {
    const key = `${g.path}|${g.principalId}`;
    if (g.principalType === 'user' && g.level === 'write' && g.source === 'system' && want.has(key)) {
      kept.add(key);
      continue;
    }
    if (g.grantId) {
      await removeFolderGrant(drive, g.grantId);
      removed += 1;
    }
  }
  for (const key of want) {
    if (kept.has(key)) continue;
    const [path, userId] = key.split('|') as [string, string];
    await setFolderGrant({ drive, path, principal: { type: 'user', id: userId }, level: 'write', grantedBy: null, source: 'system' });
  }
  return removed;
}

/** The private channel folder of the session's channel (`/Channels/<space_id>`); null for a session in any other space or none. */
export async function sessionPrivateChannelFolder(sessionId: string): Promise<string | null> {
  const [row] = await db
    .select({ spaceId: projectSpaces.spaceId, kind: projectSpaces.kind, visibility: projectSpaces.visibility })
    .from(projectSessions)
    .innerJoin(projectSpaces, eq(projectSpaces.spaceId, projectSessions.spaceId))
    .where(eq(projectSessions.sessionId, sessionId))
    .limit(1);
  if (row?.kind !== 'channel' || row.visibility !== 'private') return null;
  return privateFolderOfSpace(row.spaceId);
}

/**
 * With `chat` on, the files folder of the public channel or DM the session is
 * filed in: `/Company/Channels/<slug>`, or the DM owner's `<person>/Agents/<agent>`
 * (only in a session the DM's owner started). The thread's sessions share
 * their thread files there (`memory/thread-files.ts`). Null for a private
 * channel (`sessionPrivateChannelFolder` mounts it), no space, or `chat` off.
 */
export async function sessionSpaceFolder(accountId: string, projectId: string, sessionId: string, grants: readonly FolderGrant[], chatOn?: boolean): Promise<string | null> {
  const [row] = await db
    .select({
      kind: projectSpaces.kind,
      slug: projectSpaces.slug,
      visibility: projectSpaces.visibility,
      dmUserId: projectSpaces.dmUserId,
      dmAgentName: projectSpaces.dmAgentName,
      createdBy: projectSessions.createdBy,
    })
    .from(projectSessions)
    .innerJoin(projectSpaces, and(eq(projectSpaces.spaceId, projectSessions.spaceId), eq(projectSpaces.projectId, projectSessions.projectId)))
    .where(and(eq(projectSessions.sessionId, sessionId), eq(projectSessions.projectId, projectId)))
    .limit(1);
  if (!row || (row.kind === 'channel' && row.visibility === 'private')) return null;
  if (!(chatOn ?? (await projectFeatureFlagEnabled(projectId, 'chat')))) return null;
  if (row.kind === 'channel') return row.slug ? (spaceDriveFolders('channel', row.slug, null)?.files ?? null) : null;
  if (!row.dmUserId || !row.dmAgentName || row.createdBy !== row.dmUserId) return null;
  // A person who left takes nothing into a session, a DM's folder inside theirs included.
  const personal = await memberPersonalFolder({ accountId }, grants, row.dmUserId);
  return personal ? (spaceDriveFolders('dm', row.dmAgentName, personal)?.files ?? null) : null;
}

/**
 * The session's space is filed in, with `session_groups` on: its own group, or
 * for a session another session started, its parent's (a child is never filed
 * itself). Null for no group, the flag off, or a session whose owner
 * (`created_by`) no longer sees the group (`ownerSeesGroup`): a person removed
 * from a private space keeps their sessions, but their boxes no longer mount
 * its folder. Also null for a session of a private space that reaches people
 * beyond its owner (`spaceFolderMountable`: shared with the project or named
 * people). Read when the box's mounts are planned (`planSessionDrives`).
 */
export async function sessionGroupOf(projectId: string, sessionId: string, on?: boolean): Promise<{ groupId: string; name: string; description: string | null } | null> {
  if (!(on ?? (await projectFeatureFlagEnabled(projectId, 'session_groups')))) return null;
  const rows = (await db.execute(sql`
    SELECT g.group_id, g.name, g.description, g.visibility, g.created_by AS group_created_by,
           s.created_by AS owner_id, s.account_id,
           s.visibility::text AS session_visibility, p.visibility::text AS parent_visibility,
           (s.created_by IS NOT NULL AND EXISTS (
              SELECT 1 FROM kortix.project_session_group_members m WHERE m.group_id = g.group_id AND m.user_id = s.created_by
           )) AS owner_is_member
      FROM kortix.project_sessions s
      LEFT JOIN kortix.project_sessions p
        ON p.project_id = s.project_id
       AND p.session_id = coalesce(s.parent_session_id, s.metadata->>'spawned_by_session')
      JOIN kortix.project_session_groups g
        ON g.project_id = s.project_id
       AND g.group_id = coalesce(s.group_id, p.group_id)
     WHERE s.session_id = ${sessionId} AND s.project_id = ${projectId}
     LIMIT 1
  `)) as unknown as Array<{
    group_id: string;
    name: string;
    description: string | null;
    visibility: string;
    group_created_by: string | null;
    owner_id: string | null;
    account_id: string;
    owner_is_member: boolean;
    session_visibility: string | null;
    parent_visibility: string | null;
  }>;
  const row = rows[0];
  if (!row) return null;
  const audience = { groupVisibility: row.visibility, sessionVisibility: row.session_visibility, parentVisibility: row.parent_visibility };
  if (!spaceFolderMountable(audience)) return null;
  const seen = await ownerSeesGroup({ visibility: row.visibility, createdBy: row.group_created_by }, row.owner_id, !!row.owner_is_member, () =>
    hasAccountSessionOversight(row.owner_id!, row.account_id).catch(() => false),
  );
  if (!seen) return null;
  return { groupId: row.group_id, name: row.name, description: row.description };
}

/** The Files folder of the session's space (`sessionGroupOf`), which its box mounts read-write; null for none. */
export async function sessionGroupFolder(projectId: string, sessionId: string, on?: boolean): Promise<string | null> {
  const group = await sessionGroupOf(projectId, sessionId, on);
  return group ? sessionGroupDriveFolder(group.groupId) : null;
}

/** Each space's folder (`sessionGroupDriveFolder`) and the space's name, for the Files listing of `/Spaces`. */
export async function sessionGroupFolderNames(projectId: string): Promise<Map<string, string>> {
  const rows = await db
    .select({ groupId: projectSessionGroups.groupId, name: projectSessionGroups.name })
    .from(projectSessionGroups)
    .where(eq(projectSessionGroups.projectId, projectId));
  return new Map(rows.flatMap((row) => {
    const folder = sessionGroupDriveFolder(row.groupId);
    return folder ? [[folder, row.name] as const] : [];
  }));
}

/** The session is filed in a channel (`chat` on) or a space (`session_groups` on), so its box mounts that folder. */
export async function sessionMountsSpaceFiles(projectId: string, sessionId: string): Promise<boolean> {
  const [row] = await db
    .select({ spaceId: projectSessions.spaceId })
    .from(projectSessions)
    .where(and(eq(projectSessions.sessionId, sessionId), eq(projectSessions.projectId, projectId)))
    .limit(1);
  if (row?.spaceId && (await projectFeatureFlagEnabled(projectId, 'chat'))) return true;
  return (await sessionGroupFolder(projectId, sessionId)) !== null;
}

/** The project's `shared_drives` flag: off, nothing but people's own folders (and private channels') reaches anyone. */
export function sharedDrivesOn(projectId: string): Promise<boolean> {
  return projectFeatureFlagEnabled(projectId, 'shared_drives');
}

/**
 * The active service accounts of `agentNames` that have one (a grant to the
 * agent made it). A disabled one authenticates and reads nothing, so nothing
 * is read through it either (as iam/path-access.ts `projectAgentAccounts`).
 */
export async function agentServiceAccountIds(accountId: string, projectId: string, agentNames: readonly string[]): Promise<Set<string>> {
  if (agentNames.length === 0) return new Set();
  const rows = await db
    .select({ id: serviceAccounts.serviceAccountId })
    .from(serviceAccounts)
    .where(
      and(
        eq(serviceAccounts.accountId, accountId),
        eq(serviceAccounts.projectId, projectId),
        inArray(serviceAccounts.agentName, [...agentNames]),
        eq(serviceAccounts.status, 'active'),
      ),
    );
  return new Set(rows.map((r) => r.id));
}

/** The agent's service account, when it has one (a grant to an agent made it). */
export async function agentServiceAccountId(accountId: string, projectId: string, agentName: string): Promise<string | null> {
  const [row] = await db
    .select({ id: serviceAccounts.serviceAccountId })
    .from(serviceAccounts)
    .where(
      and(eq(serviceAccounts.accountId, accountId), eq(serviceAccounts.projectId, projectId), eq(serviceAccounts.agentName, agentName)),
    )
    .limit(1);
  return row?.id ?? null;
}

/** A person's teams, for grants to a team. */
export async function groupIdsOf(userId: string, accountId: string): Promise<Set<string>> {
  const record = await resolvePrincipal({ type: 'user', id: userId }, accountId).catch(() => null);
  return new Set(record?.groupIds ?? []);
}

/** What `subject` may do at `path`, for the routes: the Files level of `pathLevel` (iam/path-access.ts). */
export function accessAt(path: string, grants: readonly FolderGrant[], subject: FolderSubject): FolderAccess {
  return pathLevel({ files: { grants, subject } }, 'files', path);
}

// ─── Session mounts ────────────────────────────────────────────────────────

/** One folder mount as a session's sandbox has it, recorded at boot and on every change. */
export interface RecordedDriveMount {
  driveId: string;
  kind: 'project';
  mountPath: string;
  readOnly: boolean;
  /** The folder of the drive this mount is. */
  subdir: string;
  /** `me`: the session owner's own folder, mounted as their desktop. */
  role?: 'me' | 'drive';
  /** Reached through the session's person (their folder or a share with them), not its agent or project. */
  viaPerson?: boolean;
  /** The drive's volume is shared: every write is live in every mount, with no merge and no conflict copy. */
  live?: true;
}

export interface SkippedDrive {
  driveId: string;
  /** The folder that is not mounted. */
  name: string;
  /**
   * Why: absent = it did not fit in the sandbox's mount slots; `region` = the
   * files live in another region than the sandbox; `moving` = the files were
   * moving to another region when the sandbox booted; `unavailable` =
   * storage refused the mount (its folder image was not ready, the volume was
   * busy) and the drive worker attaches it to the running box once it can;
   * `too_large` = the folder is larger than a folder mount allows.
   */
  reason?: 'region' | 'moving' | 'unavailable' | 'too_large';
  /** Storage's own words for `unavailable` and `too_large`. */
  detail?: string;
  /** For `too_large`: what the folder holds, and the largest folder a session mounts. */
  bytes?: number;
  maxBytes?: number;
}

export interface SessionDriveMounts {
  /** The Platinum create body's `volumes`, keyed by mount path. */
  volumes: Record<string, { volume: string; read_only?: boolean; subdir?: string; share: 'node' }>;
  mounts: RecordedDriveMount[];
  slots: number;
  skipped: SkippedDrive[];
  /** The region of the drive's volume (null = home): a sandbox mounts it only there. */
  region: string | null;
  /**
   * The single files the session's person picked from their own folder
   * (drives/own-files.ts): a Platinum box holds them as copies at
   * `/drives/me/<path>`, and its daemon syncs them through the drive-sync
   * routes. Absent: none.
   */
  copies?: RecordedDriveCopies;
  /** Planned with `config_one_tree` on: `/Memory` is the workspace's memory, not an ordinary folder ({@link recordBootedBox}). */
  oneTree?: true;
}

/**
 * Whether a plan made earlier still mounts the drive's current volume. A
 * region move may have fenced the drive, or pointed it at a new volume, since:
 * a box created from the old plan would then write where nobody reads.
 */
export async function driveMountPlanCurrent(plan: SessionDriveMounts): Promise<boolean> {
  const driveId = plan.mounts[0]?.driveId;
  const planned = Object.values(plan.volumes)[0]?.volume;
  if (!driveId || !planned) return true;
  const drive = await getDrive(driveId);
  return !!drive && drive.platinumVolumeName === planned && !driveVolume(drive).moving;
}

/**
 * The same plan with no folder mounted: each planned folder is skipped for
 * `reason`, and no picked file arrives as a copy either (a box never holds
 * copies of its person's files without their folders).
 */
export function withoutDriveMounts(plan: SessionDriveMounts, reason: 'region' | 'moving'): SessionDriveMounts {
  const { copies: _copies, ...rest } = plan;
  return {
    ...rest,
    volumes: {},
    mounts: [],
    skipped: [...plan.mounts.map((m) => ({ driveId: m.driveId, name: m.subdir, reason })), ...plan.skipped],
  };
}

export const DRIVE_MOUNTS_METADATA_KEY = 'driveMounts';
export const DRIVE_SKIPPED_METADATA_KEY = 'driveMountsSkipped';
export const DRIVE_SLOTS_METADATA_KEY = 'driveMountSlots';

/** A folder change that would take the session past the volume mounts a sandbox may have. */
export class DriveMountLimitError extends DriveStorageError {
  constructor(readonly limit: number) {
    super(409, `This session already mounts as many folders as it can (${limit}).`, 'drive_mount_limit');
    this.name = 'DriveMountLimitError';
  }
}

/**
 * A folder the session must mount could not be mounted. The session never
 * starts without its files: provisioning fails with this message instead.
 */
export class DriveMountError extends Error {
  constructor(
    readonly userMessage: string,
    readonly driveNames: string[],
  ) {
    super(`[drives] ${userMessage}`);
    this.name = 'DriveMountError';
  }
}

export interface SessionFacts {
  projectId: string;
  createdBy: string | null;
  visibility: string;
  origin: string;
  agentName: string;
  metadata: unknown;
  /** Another person reaches the session through the sessions that started it or a Space, or did once (`REACHED_BY_OTHERS`). Absent: no. */
  reachedByOthers?: boolean;
  /** When another person could first reach the session (`reached_by_others_at`, ./session-reach.ts). Set: never personal again. Absent: not marked. */
  reachedByOthersAt?: Date | string | null;
}

/** A session row aliased `s`, as {@link SessionFacts}. */
const SESSION_FACT_COLUMNS = sql.raw(
  `s.project_id as "projectId", s.created_by as "createdBy", s.visibility, s.origin, s.agent_name as "agentName", s.metadata, s.reached_by_others_at as "reachedByOthersAt"`,
);

/**
 * The session's facts. `lock`: first one statement waits until no write that
 * lets more people reach the session's project is open (its reach lock,
 * `SESSION_REACH_LOCK`); the facts are read after it, in a new statement. One
 * statement that waits and reads would not do: after a wait, Postgres reads
 * the other tables (the Space, the starter) as they were before the wait. A
 * mount pass that can add a person's folder to a box reads its session so,
 * under the box's lease.
 */
async function sessionFacts(sessionId: string, lock = false): Promise<SessionFacts | null> {
  if (lock) {
    await db.execute(
      sql`select pg_advisory_xact_lock_shared(${sessionReachLockKey(sql.raw('s.project_id::text'))}) from kortix.project_sessions s where s.session_id = ${sessionId}`,
    );
  }
  const rows = (await db.execute(sql`
    select ${SESSION_FACT_COLUMNS}, ${REACHED_BY_OTHERS} as "reachedByOthers"
      from kortix.project_sessions s
     where s.session_id = ${sessionId}
     limit 1`)) as unknown as SessionFacts[];
  return rows[0] ?? null;
}

/**
 * Sources whose sessions are never one person's own: chat channels, the
 * channels outside senders prompt (email, Telegram, Discord, phone: a session
 * created from 2026-12 on also carries the reach mark from its insert,
 * ./session-reach.ts `OUTSIDE_SENDER_SOURCES`), and a Bot's chat (`bot`, flag
 * `kortix_v2_ux`). A Bot chat is created by the Bot's
 * owner and can be shared with more people at any time while its box runs;
 * a box mounts its folders once, at boot, so the owner's folder never mounts
 * in it, not even while only the owner is in the chat.
 */
const CHAT_SOURCES = new Set(['slack', 'teams', 'bot', ...OUTSIDE_SENDER_SOURCES]);

/**
 * A session a person started for themselves: started by a user (not a
 * trigger, schedule, backend, chat channel or Bot chat), still private, never
 * reached by another person (`reached_by_others_at`, ./session-reach.ts: once
 * another person could reach it, its folders never come back), in no Space
 * another person sees, started by no session that is not private, marked or
 * in such a Space, up to the root (`REACHED_BY_OTHERS`), and booted by that
 * same person. Only such a
 * session mounts that person's folder and what was shared with them. A child a
 * Bot session starts is never personal either (`botSessionFolder`, checked
 * where the session's Bot is known: `planSessionDrives`, `sessionFilesScopeFor`,
 * `isCallersPersonalSession`).
 */
export function isPersonalSession(session: SessionFacts | null, bootingUserId: string | null): boolean {
  if (!session || !session.createdBy) return false;
  if (session.origin !== 'user' || session.visibility !== 'private') return false;
  // Another person could reach it once: their turn may have left code and files in its box.
  if (session.reachedByOthersAt) return false;
  if (session.reachedByOthers) return false;
  const source = (session.metadata as Record<string, unknown> | null)?.source;
  if (typeof source === 'string' && CHAT_SOURCES.has(source)) return false;
  return session.createdBy === bootingUserId;
}

/**
 * How a session token reaches Files. `person`: in its person's own private
 * session, as that person, with their folder access. `session`: in any other
 * session (shared, chat, scheduled, triggered, or a turn another member
 * prompted), exactly the folders the session mounts (`planSessionDrives` with
 * no person), so an unattended run reaches what its agent was granted and
 * never a person's folders. null: no such session.
 */
export function sessionFilesScope(session: SessionFacts | null, tokenUserId: string | null): 'person' | 'session' | null {
  if (!session) return null;
  return isPersonalSession(session, tokenUserId) ? 'person' : 'session';
}

/** {@link sessionFilesScope} for a session by id, with the session's facts. */
export async function sessionFilesScopeFor(
  sessionId: string,
  tokenUserId: string | null,
): Promise<{ scope: 'person' | 'session'; session: SessionFacts } | null> {
  const session = await sessionFacts(sessionId);
  let scope = sessionFilesScope(session, tokenUserId);
  // The auth layer reads the project row once per request (`requestProjectMetadata`): the flag costs nothing there.
  if (scope === 'person') {
    const metadata = await requestProjectMetadata(session!.projectId);
    if (await isBotSession(session!.projectId, sessionId, metadata !== undefined && resolveFeatureFlag(metadata, 'kortix_v2_ux'))) scope = 'session';
  }
  return scope && session ? { scope, session } : null;
}

/** Whether the session is the caller's own (its person's folder mounts in it). */
export async function isCallersPersonalSession(
  sessionId: string,
  callerId: string | null,
  /** `kortix_v2_ux` of the session's project, when the caller holds its row. Absent: read here. */
  botsOn?: boolean,
): Promise<boolean> {
  const session = await sessionFacts(sessionId);
  return isPersonalSession(session, callerId) && !(await isBotSession(session!.projectId, sessionId, botsOn));
}

/** The Bot folder of a Bot session (its chat, or a child it started), or null. Loaded on use: the Bot module reaches this file through its own imports. */
function botFolderOfSession(projectId: string, sessionId: string, on?: boolean): Promise<string | null> {
  return import('../projects/surface').then(({ botSessionFolder }) => botSessionFolder(projectId, sessionId, on));
}

/** A session of a Bot (flag `kortix_v2_ux`): never one person's own, whoever created it. */
async function isBotSession(projectId: string, sessionId: string, on?: boolean): Promise<boolean> {
  return (await botFolderOfSession(projectId, sessionId, on)) !== null;
}

async function inAccount(userId: string, accountId: string): Promise<boolean> {
  const [m] = await db
    .select({ role: accountMembers.accountRole })
    .from(accountMembers)
    .where(and(eq(accountMembers.accountId, accountId), eq(accountMembers.userId, userId)))
    .limit(1);
  return !!m;
}

export interface SessionFolderPlan {
  drive: DriveRow;
  mounts: PlannedFolderMount[];
  skipped: string[];
  /** The import made the project folder (drives/project-folder.ts): its structure is fixed, whatever the session mounts. */
  projectFolderMade: boolean;  /** `path_access` resolves on: a grant made in the project folder counts (A2.7). */
  pathAccess: boolean;
  /** `config_one_tree` resolves on: nothing in `/Project` mounts, and workspace memory is `/Memory`. */
  oneTree: boolean;
  /**
   * The single files the person picked from their own folder for this session
   * (its file scope, drives/own-files.ts): they arrive in the box as copies,
   * never as mounts. Absent: none.
   */
  copies?: Omit<RecordedDriveCopies, 'driveId' | 'mountPath'>;
}

/** How many picks of a file scope are looked up on the drive at once. */
const OWN_PICK_STATS = 8;

/**
 * The person's picks split by what the drive holds at each (`splitOwnPicks`):
 * folders mount, files arrive as copies, the rest is gone since the pick. A
 * drive with no volume yet holds none of them. Fails closed: any storage
 * failure but "not found" throws, so a pass never drops a mount on a blip.
 */
async function ownPicksOn(drive: DriveRow, own: string, paths: readonly string[], goalFolder: string | null): Promise<OwnPicks> {
  if (!paths.length) return { folders: [], files: [], missing: [] };
  const kinds = await readDriveVolume(
    drive,
    async (volume) => {
      const out = new Map<string, 'file' | 'dir' | null>();
      for (let i = 0; i < paths.length; i += OWN_PICK_STATS) {
        await Promise.all(
          paths.slice(i, i + OWN_PICK_STATS).map(async (rel) => {
            try {
              const st = await statVolumeFile(volume, `${own}/${rel}`);
              out.set(rel, st.type === 'dir' ? 'dir' : st.type === 'file' ? 'file' : null);
            } catch (err) {
              if (err instanceof DriveStorageError && err.status === 404) out.set(rel, null);
              else throw err;
            }
          }),
        );
      }
      return out;
    },
    () => new Map<string, 'file' | 'dir' | null>(),
  );
  return splitOwnPicks(paths, (rel) => kinds.get(rel) ?? null, goalFolder);
}

/**
 * The folders a new sandbox of this session mounts: in a personal session
 * (see {@link isPersonalSession}) its person's own folder read-write at
 * /drives/me, and with `shared_drives` on the shared Drives added to its
 * agent. Nothing through the project. Project admins get no folder by role here: a session sees only what
 * a grant gives it, so nobody's private folder lands in an admin's session. A Bot session (its chat or a
 * child it started, flag `kortix_v2_ux`) also mounts the Bot's folder `/Bots/<bot_id>` read-write at /drives/bot.
 */
export async function planSessionDrives(input: SessionPlanInput): Promise<SessionFolderPlan> {
  return (await planSessionDrivesWithGrants(input)).plan;
}

export interface SessionPlanInput {
  accountId: string;
  projectId: string;
  sessionId: string;
  bootingUserId: string | null;
  agentName: string;
  slots?: number;
  /** A mount pass that adds what the plan names to a running box: the session is read after its project's reach lock (`sessionFacts`). */
  lock?: boolean;
  /** Rows this request read already: its drive, its session and the project's metadata. Never with `lock`, which reads after the lock. */
  known?: { drive: DriveRow; session: SessionFacts; metadata: unknown };
}

/** {@link planSessionDrives}, with the drive's grants and private channel folders it read for the plan. */
export async function planSessionDrivesWithGrants(
  input: SessionPlanInput,
): Promise<{ plan: SessionFolderPlan; grants: FolderGrant[]; privateChannelFolders: Set<string> }> {
  const { accountId, projectId, sessionId, agentName } = input;
  const known = input.lock ? undefined : input.known;
  const drive = known?.drive ?? (await ensureProjectDrive(accountId, projectId));
  const session = known?.session ?? (await sessionFacts(sessionId, input.lock === true));
  // The one read of the project row answers every flag of the plan.
  const metadata = known ? known.metadata : await projectMetadataOf(projectId);
  // The project was deleted meanwhile: its grants went with it.
  if (metadata === undefined) return { plan: { drive, mounts: [], skipped: [], projectFolderMade: false, pathAccess: false, oneTree: false }, grants: [], privateChannelFolders: new Set() };
  const state = driveStateOf(metadata);
  // A Bot session (its chat or a child it started) mounts the Bot's folder and never a person's own.
  const botFolder = await botFolderOfSession(projectId, sessionId, state.kortixBot);
  const personal = !botFolder && isPersonalSession(session, input.bootingUserId);
  // Someone who left the account takes nothing of it into a session.
  const owner = personal && (await inAccount(session!.createdBy!, accountId)) ? session!.createdBy! : null;
  let grants = await listFolderGrants(drive);
  if (owner && !personalFolderFor(grants, owner)) {
    await ensurePersonalFolder(drive, owner, grants);
    grants = await listFolderGrants(drive);
  }
  // `shared_drives` off: no folder mounts through the agent, only the person's own (and a private channel's).
  const [agentId, groupIds, channelFolder, privateChannelFolders, channelSpaceFolder, groupFolder] = await Promise.all([
    state.sharedDrives ? agentServiceAccountId(accountId, projectId, agentName) : null,
    owner ? groupIdsOf(owner, accountId) : Promise.resolve(new Set<string>()),
    sessionPrivateChannelFolder(sessionId),
    projectPrivateChannelFolders(projectId),
    sessionSpaceFolder(accountId, projectId, sessionId, grants, resolveFeatureFlag(metadata, 'chat')),
    sessionGroupFolder(projectId, sessionId, resolveFeatureFlag(metadata, 'session_groups')),
  ]);
  // A channel's folder wins over a space's: a session in both mounts the channel's.
  const spaceFolder = channelSpaceFolder ?? groupFolder;
  // With `kortix_v2_ux` on, the agent's own folder (`/Agents/<agent>`): its Bot chat's agent, else the
  // nearest primary agent on its spawn chain, unless its switch is off (drives/agent-folder.ts).
  const agentFolder = state.kortixBot ? await sessionAgentFolder(projectId, sessionId) : null;
  const own = owner ? personalFolderFor(grants, owner) : null;
  // The project folder: by path, at the level the session's repository access gives it (drives/project-folder.ts);
  // with `path_access` on, at its base level, and workspace memory at its own where that is higher (AD98).
  const projectLevels = session && projectFolderLive(state) ? await sessionProjectFolderLevels({ accountId, projectId, sessionId, session, pathAccess: state.pathAccess }) : null;
  const { projectFolder, projectMemory } = projectFolderCandidates(projectLevels, workspaceFolderOf(state));
  // `path_access` on: the person narrowed their own folder for this session (AD24, drives/own-files.ts); their memory
  // folder stays (`withOwnMemory`), and so does the goal's folder for a session of that goal (`withGoalFolder`).
  const picked = own && state.pathAccess ? sessionFileScope(session!.metadata) : null;
  const goalFolder = picked ? sessionGoalFolder(session!.metadata) : null;
  const picks = picked && own ? await ownPicksOn(drive, own, withGoalFolder(withOwnMemory(picked), goalFolder), goalFolder) : null;
  if (picks?.missing.length) logger.info(`[drives] session ${sessionId}: ${picks.missing.length} picked path(s) of its person's folder are gone; left out`);
  // A private channel's folder mounts only in that channel's threads (and
  // their subagents, which inherit the channel), never through a member's grant.
  // With `chat` on, a public channel's or a DM's folder mounts in its threads
  // and their workers the same way (`spaceFolder`).
  // With `session_groups` on, a space's folder mounts in its sessions and
  // their children the same way. With `kortix_v2_ux` on, a Bot's folder mounts
  // in its chat and the children it starts. Once the import made `/Project`,
  // no grant anyone made in it is a candidate: it mounts only as `projectFolder`.
  const { projectFolderMade, pathAccess, oneTree } = state;
  const candidates = sessionMountCandidates(grants, {
    agentId, owner, groupIds, own, channelFolder, privateChannelFolders, projectFolderMade, pathAccess, oneTree, spaceFolder, projectFolder, projectMemory, botFolder, agentFolder,
    ...(picks ? { ownPicks: picks.folders } : {}),
  });
  const plan = planFolderMounts(candidates, input.slots ?? (await sandboxMountLimit()), privateChannelFolders);
  const copies = picks?.files.length && own ? ownFileCopies(grants, own, owner!, picks.files, !!channelFolder) : null;
  return { plan: { drive, mounts: plan.mounts, skipped: plan.skipped, projectFolderMade, pathAccess, oneTree, ...(copies ? { copies } : {}) }, grants, privateChannelFolders };
}

/** The mount candidates of the project folder rule at `levels`: `/Project`, and `/Project/Memory` where its level is higher; with one tree, `/Memory` alone. */
function projectFolderCandidates(levels: ProjectFolderLevels | null, folder: WorkspaceFolder): {
  projectFolder: { path: string; level: FolderLevel; priority: number } | null;
  projectMemory: { path: string; level: FolderLevel; priority: number } | null;
} {
  if (!levels) return { projectFolder: null, projectMemory: null };
  const at = (path: string, level: FolderLevel) => ({ path, level, priority: PROJECT_FOLDER_MOUNT_PRIORITY });
  if (folder.dir === folder.memory) return { projectFolder: at(folder.dir, levels.memory), projectMemory: null };
  return {
    projectFolder: at(folder.dir, levels.base),
    projectMemory: levels.memory === levels.base ? null : at(folder.memory, levels.memory),
  };
}

/**
 * The picked single files of the person's own folder, as the box holds them:
 * at the level of the grant Kortix made for the person on their folder,
 * read-only in a private channel's thread (like every folder but the
 * channel's). None without that grant.
 */
function ownFileCopies(grants: readonly FolderGrant[], own: string, owner: string, files: string[], channelThread: boolean): SessionFolderPlan['copies'] | null {
  const grant = grants.find((g) => g.path === own && g.principalType === 'user' && g.principalId === owner && g.source === 'system');
  if (!grant) return null;
  return { subdir: own, files, readOnly: channelThread || !folderAccessAtLeast(grant.level, 'write') };
}

const OPEN_TIMEOUT_MS = 8_000;

function toRecorded(drive: DriveRow, p: PlannedFolderMount, mountPath = p.mountPath): RecordedDriveMount {
  return {
    driveId: drive.driveId,
    kind: 'project',
    mountPath,
    readOnly: p.readOnly,
    subdir: p.path,
    role: p.desktop ? 'me' : 'drive',
    ...(p.viaPerson ? { viaPerson: true } : {}),
    ...(knownVolumeType(drive.platinumVolumeName) === 'sharedfs' ? { live: true as const } : {}),
  };
}

/**
 * The folders a new sandbox of this session mounts (see
 * {@link planSessionDrives}), with the volume opened, or undefined when the
 * project has no Files. Strict: a volume that does not open fails the boot
 * with a {@link DriveMountError}. Folders past the sandbox's mount limit are
 * left out by priority and returned in
 * `skipped`, which the session shows people.
 */
export async function sessionVolumeMounts(input: {
  accountId: string;
  projectId: string;
  sessionId: string;
  bootingUserId: string | null;
  agentName: string;
  /** Mount slots the box's other volumes take (its /workspace volume). */
  reservedSlots?: number;
}): Promise<SessionDriveMounts | undefined> {
  if (!sessionDriveMountEnabled()) return undefined;
  const slots = Math.max(0, (await sandboxMountLimit()) - (input.reservedSlots ?? 0));
  const plan = await planSessionDrives({ ...input, slots });
  const region = plan.drive.platinumVolumeRegion ?? null;
  const skipped = plan.skipped.map((path) => ({ driveId: plan.drive.driveId, name: path }));
  if (skipped.length) {
    logger.info(`[drives] session ${input.sessionId}: ${skipped.length} folder(s) past the ${slots} mount slots left out`);
  }
  const copies = plan.copies ? { copies: { driveId: plan.drive.driveId, mountPath: DESKTOP_MOUNT_PATH, ...plan.copies } } : {};
  // No folder mounts (no mount slot left): no picked file arrives as a copy either.
  if (!plan.mounts.length) return skipped.length ? { volumes: {}, mounts: [], skipped, slots, region } : undefined;
  const planned: SessionDriveMounts = { volumes: {}, mounts: plan.mounts.map((p) => toRecorded(plan.drive, p)), skipped, slots, region, ...copies, ...(plan.oneTree ? { oneTree: true as const } : {}) };
  // A region move is copying the files: a box that mounted the old volume now
  // would write where nobody reads after the move. It boots without them.
  if (driveVolume(plan.drive).moving) {
    logger.info(`[drives] session ${input.sessionId}: the project's files are moving regions; the box boots without them`);
    return withoutDriveMounts(planned, 'moving');
  }
  let volume: DriveVolume | null = null;
  let lastErr: unknown;
  // Three tries over ~10 s ride out a storage blip; then the boot fails, loudly.
  for (let attempt = 1; attempt <= 3 && !volume; attempt++) {
    try {
      volume = await openVolumeFor(plan.drive, AbortSignal.timeout(OPEN_TIMEOUT_MS));
    } catch (err) {
      lastErr = err;
      if (err instanceof DriveStorageError && err.code === 'quota_exceeded') break;
      if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 2_000));
    }
  }
  if (!volume) {
    logger.warn(`[drives] files of project ${input.projectId} did not open:`, { error: failureText(lastErr) });
    const quota = lastErr instanceof DriveStorageError && lastErr.code === 'quota_exceeded';
    throw new DriveMountError(
      quota
        ? 'This session’s files could not be mounted: the workspace reached its storage limit. The session did not start without them.'
        : 'This session’s files could not be mounted: file storage is not reachable right now. The session did not start without them. Try again in a minute.',
      [PROJECT_DRIVE_NAME],
    );
  }
  for (const p of plan.mounts) {
    planned.volumes[p.mountPath] = { volume: volume.name, ...(p.readOnly ? { read_only: true } : {}), subdir: p.path, share: 'node' };
  }
  // An agent's own folder may not exist yet: make it, so Files lists it from the first boot.
  const agentMount = plan.mounts.find((p) => p.mountPath === AGENT_MOUNT_PATH && isAgentFolder(p.path));
  if (agentMount && !agentMount.readOnly) await ensureAgentFolderMade(volume, agentMount.path);
  // Workspace memory of one tree has no import that makes it: its folder exists from the first boot too.
  const memoryMount = plan.oneTree ? plan.mounts.find((p) => p.path === workspaceFolderOf(plan).dir && !p.readOnly) : undefined;
  if (memoryMount) await ensureAgentFolderMade(volume, memoryMount.path);
  // The open just read the volume's type: the mounts recorded before it say it now.
  if (knownVolumeType(volume.name) === 'sharedfs') planned.mounts = planned.mounts.map((m) => ({ ...m, live: true as const }));
  return planned;
}

/**
 * Operator emergency override: KORTIX_DRIVES_SESSION_MOUNT=off boots every
 * session without files. The product switch is the project's Volumes flag.
 */
export function sessionDriveMountEnabled(): boolean {
  if (!driveStorageAvailable()) return false;
  const raw = (config.KORTIX_DRIVES_SESSION_MOUNT ?? '').trim().toLowerCase();
  return !(raw === '0' || raw === 'off' || raw === 'false' || raw === 'no');
}

export function recordedDriveMounts(metadata: unknown): RecordedDriveMount[] {
  const raw = (metadata as Record<string, unknown> | null | undefined)?.[DRIVE_MOUNTS_METADATA_KEY];
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (m): m is RecordedDriveMount =>
      !!m && typeof m === 'object' && typeof m.driveId === 'string' && typeof m.mountPath === 'string',
  );
}

type SessionSandboxRow = Awaited<ReturnType<typeof sessionSandboxRow>>;

async function sessionSandboxRow(sessionId: string) {
  const [row] = await db
    .select({
      sandboxId: sessionSandboxes.sandboxId,
      provider: sessionSandboxes.provider,
      externalId: sessionSandboxes.externalId,
      status: sessionSandboxes.status,
      metadata: sessionSandboxes.metadata,
    })
    .from(sessionSandboxes)
    .where(eq(sessionSandboxes.sessionId, sessionId))
    .limit(1);
  return row ?? null;
}

/**
 * Writes keys of the box's metadata. Inside a pass of this box, only while the
 * pass holds the box's lease: a pass whose lease another pass took over
 * writes nothing and throws `MountLeaseLost`, so its plan never lands over the
 * newer pass's record.
 */
async function writeBoxMetadata(sandboxId: string, keys: Record<string, unknown>): Promise<void> {
  const lease = mountPassLease.getStore();
  const fenced = lease?.sandboxId === sandboxId ? lease.leaseId : null;
  const written = await db
    .update(sessionSandboxes)
    .set({
      metadata: sql`coalesce(${sessionSandboxes.metadata}, '{}'::jsonb) || ${JSON.stringify(keys)}::jsonb`,
      updatedAt: new Date(),
    })
    .where(and(eq(sessionSandboxes.sandboxId, sandboxId), fenced === null ? undefined : holdsMountLease(fenced)))
    .returning({ sandboxId: sessionSandboxes.sandboxId });
  if (fenced !== null && written.length === 0) throw new MountLeaseLost(sandboxId);
}

/**
 * The box's mount record. `guestStale`: the box is not running and loses or
 * lowers a folder now, so its guest may still hold the old mount after a
 * resume from memory (`DRIVE_GUEST_STALE_KEY`).
 */
async function writeRecordedMounts(sandboxId: string, mounts: RecordedDriveMount[], opts: { guestStale?: boolean } = {}): Promise<void> {
  await writeBoxMetadata(sandboxId, { [DRIVE_MOUNTS_METADATA_KEY]: mounts, ...(opts.guestStale ? { [DRIVE_GUEST_STALE_KEY]: crypto.randomUUID() } : {}) });
}

async function writeSkippedMounts(sandboxId: string, skipped: SkippedDrive[]): Promise<void> {
  await writeBoxMetadata(sandboxId, { [DRIVE_SKIPPED_METADATA_KEY]: skipped });
}


/**
 * Unmounts in the guest every mount point under `/drives` that Platinum does
 * not list (`listed`: its mount paths now), then clears the box's mark when no
 * later change set it again. After a resume from memory Platinum lists no
 * folder, so every folder leaves the guest, and the box's pass attaches the
 * ones it keeps again. Throws when the guest refuses.
 */
async function sweepStaleGuestMounts(box: { sandboxId: string; externalId: string }, listed: readonly string[], mark: string): Promise<void> {
  await keepMountLease();
  await unmountGuestMountsExcept(box.externalId, DRIVES_ROOT, listed);
  await db
    .update(sessionSandboxes)
    .set({ metadata: sql`${sessionSandboxes.metadata} - ${DRIVE_GUEST_STALE_KEY}::text` })
    .where(and(eq(sessionSandboxes.sandboxId, box.sandboxId), sql`${sessionSandboxes.metadata} ->> ${DRIVE_GUEST_STALE_KEY}::text = ${mark}`));
}

/**
 * A running box whose record lost or lowered a folder while it was stopped
 * (`DRIVE_GUEST_STALE_KEY` in `metadata`, the box row as the caller read it):
 * its guest loses every folder Platinum does not list. A stopped box's wake
 * runs this before the box is marked active
 * (projects/session-open/resume-stopped-sandbox.ts), and a turn before it
 * reaches the box (`followPendingMountPass`). It only removes mounts, so it
 * needs no mount lease: a folder a pass attaches meanwhile and the sweep
 * removes stays in the record, the safe side, and the box's next pass attaches
 * it again. Never throws: when the sweep fails, the mark stays, so no turn
 * runs until a sweep lands, and the box's pass is queued now.
 */
export async function sweepStaleGuest(box: { sandboxId: string; externalId: string | null; provider: string; metadata: unknown }): Promise<void> {
  const mark = guestStaleMark(box.metadata);
  if (!mark || box.provider !== 'platinum' || !box.externalId) return;
  try {
    const listed = await sandboxMountPaths(box.externalId);
    if (!listed) throw new Error('Platinum did not list the box mounts');
    await sweepStaleGuestMounts({ sandboxId: box.sandboxId, externalId: box.externalId }, listed, mark);
  } catch (err) {
    logger.error(`[drives] REVOCATION: the guest of ${box.sandboxId} kept folders its record lost while it was stopped; no turn runs until its pass sweeps them:`, { error: failureText(err) });
    await queueMountPass(box.sandboxId, 'the guest kept folders its record lost while the box was stopped');
  }
}

export interface SessionDriveView extends RecordedDriveMount {
  /** The folder's name, for people. */
  name: string;
  openConflicts: number;
  /** When the newest of `openConflicts` was detected (ISO 8601), or null with none. */
  latestConflictAt: string | null;
}

/** The folders the session's current sandbox mounts, with their open conflicts. */
export async function readSessionDriveMounts(sessionId: string): Promise<SessionDriveView[]> {
  return driveMountsOf(await sessionSandboxRow(sessionId));
}

async function driveMountsOf(row: SessionSandboxRow): Promise<SessionDriveView[]> {
  const mounts = recordedDriveMounts(row?.metadata);
  if (!mounts.length) return [];
  const driveIds = [...new Set(mounts.map((m) => m.driveId))];
  const open = await db
    .select({ driveId: driveConflicts.driveId, path: driveConflicts.path, detectedAt: driveConflicts.detectedAt })
    .from(driveConflicts)
    .where(and(inArray(driveConflicts.driveId, driveIds), isNull(driveConflicts.resolvedAt), isNull(driveConflicts.dismissedAt)));
  return mounts.map((m) => {
    const mine = open.filter((c) => c.driveId === m.driveId && pathWithinFolder(c.path, m.subdir || '/'));
    const latest = mine.reduce<Date | null>((at, c) => (!at || c.detectedAt > at ? c.detectedAt : at), null);
    return {
      ...m,
      name: m.subdir && m.subdir !== '/' ? m.subdir.split('/').filter(Boolean).join(' / ') : PROJECT_DRIVE_NAME,
      openConflicts: mine.length,
      latestConflictAt: latest ? latest.toISOString() : null,
    };
  });
}

/** Folders the session's current sandbox should have but does not mount, and the message for them. */
export async function readSkippedSessionDrives(
  sessionId: string,
): Promise<{ skipped: SkippedDrive[]; message: string | null }> {
  return skippedDrivesOf(await sessionSandboxRow(sessionId));
}

/** {@link readSessionDriveMounts} and {@link readSkippedSessionDrives} from one read of the sandbox row. */
export async function readSessionDrives(sessionId: string) {
  const row = await sessionSandboxRow(sessionId);
  const [mounts, skipped] = await Promise.all([driveMountsOf(row), skippedDrivesOf(row)]);
  return { mounts, skipped };
}

async function skippedDrivesOf(row: SessionSandboxRow): Promise<{ skipped: SkippedDrive[]; message: string | null }> {
  const md = row?.metadata as Record<string, unknown> | null | undefined;
  const raw = md?.[DRIVE_SKIPPED_METADATA_KEY];
  const recorded = Array.isArray(raw)
    ? raw.filter((d): d is SkippedDrive => !!d && typeof d.driveId === 'string' && typeof d.name === 'string')
    : [];
  const mounted = new Set(recordedDriveMounts(md).map((m) => m.subdir));
  const skipped = recorded.filter((d) => !mounted.has(d.name));
  if (!skipped.length) return { skipped, message: null };
  const named = (reason: SkippedDrive['reason']) => skipped.filter((d) => d.reason === reason).map((d) => d.name).join(', ');
  if (skipped.some((d) => d.reason === 'too_large')) {
    return { skipped, message: `These folders are too large to mount in a session: ${named('too_large')}. The session runs without them. Move large files out of them, or share a smaller folder.` };
  }
  if (skipped.some((d) => d.reason === 'unavailable')) {
    return { skipped, message: `These folders are not mounted yet: ${named('unavailable')}. File storage could not mount them when the session started. The session runs without them, and they mount as soon as storage can.` };
  }
  if (skipped.some((d) => d.reason === 'region')) {
    return { skipped, message: 'This session runs in another region than the workspace’s files, so its folders are not mounted. A new session mounts them.' };
  }
  if (skipped.some((d) => d.reason === 'moving')) {
    return { skipped, message: 'The workspace’s files were moving to another region when this session started, so its folders are not mounted. A new session mounts them.' };
  }
  const slots = Number(md?.[DRIVE_SLOTS_METADATA_KEY]);
  return {
    skipped,
    message: skippedDrivesMessage(
      skipped.map((d) => d.name),
      Number.isFinite(slots) ? slots : await sandboxMountLimit(),
    ),
  };
}

/** The live Platinum sandbox of a session, when it has one that runs. */
async function liveSandbox(sessionId: string) {
  const row = await sessionSandboxRow(sessionId);
  if (!row || row.provider !== 'platinum' || !row.externalId || row.status !== 'active') return null;
  return { ...row, externalId: row.externalId };
}

/** The live box of a session whose files are synced in (a provider other than Platinum). */
async function liveSyncSandbox(sessionId: string) {
  const row = await sessionSandboxRow(sessionId);
  if (!row || row.status !== 'active' || !isDriveSyncBox(row)) return null;
  return row;
}

const subdirOf = (subdir: string | undefined) => (subdir ?? '/').replace(/\/+$/, '') || '/';

/**
 * The same folder at the same access, reached the same way. Both sides are
 * recorded mounts: a planned folder goes through `toRecorded` first (it names
 * its folder `path`, a record `subdir`). The mount path is left out, because
 * `placeNew` may number it; `role` and `viaPerson` count, because
 * `widenSessionReach` reads them from the record.
 */
const sameMount = (a: RecordedDriveMount, b: RecordedDriveMount) =>
  subdirOf(a.subdir) === subdirOf(b.subdir) &&
  a.readOnly === b.readOnly &&
  (a.role ?? 'drive') === (b.role ?? 'drive') &&
  !!a.viaPerson === !!b.viaPerson;

/** What a box holds of the drive against the plan: the held mounts it keeps or drops, and the planned folders it gains. */
function compareMounts(drive: DriveRow, have: RecordedDriveMount[], plan: PlannedFolderMount[]) {
  const wanted = plan.map((p) => ({ p, recorded: toRecorded(drive, p) }));
  const stays = (h: RecordedDriveMount) => wanted.some((w) => sameMount(h, w.recorded));
  return {
    kept: have.filter(stays),
    gone: have.filter((h) => !stays(h)),
    fresh: wanted.filter((w) => !have.some((h) => sameMount(h, w.recorded))).map((w) => w.p),
  };
}

/** Mount paths for the wanted mounts that are new, avoiding the ones kept. */
function placeNew(drive: DriveRow, want: PlannedFolderMount[], kept: RecordedDriveMount[]): RecordedDriveMount[] {
  const used = new Set(kept.map((m) => m.mountPath));
  const out: RecordedDriveMount[] = [];
  for (const w of want) {
    let mountPath = w.mountPath;
    if (!w.desktop) for (let n = 2; used.has(mountPath); n++) mountPath = `${w.mountPath.replace(/-\d+$/, '')}-${n}`;
    used.add(mountPath);
    out.push(toRecorded(drive, w, mountPath));
  }
  return out;
}

/**
 * A folder mount a synced box may hold (drives/sync.ts): no person's folder.
 * A synced box keeps its own copy of each folder in its record, and its daemon
 * keeps a copy with unsent changes aside when the folder leaves the record.
 * Nothing confirms that copy left the box, so a person's folder (their own,
 * or one shared with them: `isPersonalMount`) never goes into a synced box:
 * the boot records none (platform/services/session-sandbox.ts), and a mount
 * pass adds none the box does not hold already. A session that loses its
 * person's folders (another person reaches it) then has nothing of theirs in
 * the box.
 */
export function syncedBoxMayHold(m: RecordedDriveMount): boolean {
  return !isPersonalMount(m);
}

/**
 * A synced box records a person's folder that its session may no longer use
 * (it recorded it before `syncedBoxMayHold`). The folder stays in the record,
 * and the turn-time drop refuses every turn (`detachPersonalMounts`): only a
 * new box is known not to hold the copy. The pass fails, so the box's
 * revocation stays pending: the sync routes stop honoring the folder
 * (`authorizedSyncMounts`) and the drive worker retries until the box stops.
 */
export class SyncedBoxKeepsPersonalFolder extends Error {
  constructor(sessionId: string) {
    super(`the synced box of session ${sessionId} records a person's folder that the session may no longer use; it stays refused until the box stops`);
    this.name = 'SyncedBoxKeepsPersonalFolder';
  }
}

/**
 * A synced box has nothing to attach: its record is what the box's daemon
 * syncs and what the sync routes authorize, so rewriting it is the change.
 * It gains no person's folder (`syncedBoxMayHold`), and a person's folder it
 * recorded before never leaves the record (`SyncedBoxKeepsPersonalFolder`).
 */
async function applyDriveToSyncedSandbox(
  box: { sandboxId: string; externalId: string | null; provider: string; metadata: unknown },
  input: Omit<Parameters<typeof planSessionDrives>[0], 'slots'> & { driveId: string },
): Promise<{ live: boolean; flushed?: boolean }> {
  const current = recordedDriveMounts(box.metadata);
  const slots = await driveSlotsFor({ externalId: null, metadata: box.metadata }, false);
  const plan = await planSessionDrives({ ...input, slots, lock: true });
  const others = current.filter((m) => m.driveId !== plan.drive.driveId);
  const have = current.filter((m) => m.driveId === plan.drive.driveId);
  const { kept, gone, fresh } = compareMounts(plan.drive, have, plan.mounts);
  const holds = (subdir: string | undefined) => have.some((h) => subdirOf(h.subdir) === subdirOf(subdir));
  // A person's folder the box holds and the plan no longer names: it stays in
  // the record, and the pass fails below.
  const lost = gone.filter((m) => !syncedBoxMayHold(m) && !plan.mounts.some((p) => subdirOf(p.path) === subdirOf(m.subdir)));
  // A person's folder enters no synced box. One the box already holds may
  // change level (a share lowered to read-only lowers it here).
  const entering = fresh.filter((p) => syncedBoxMayHold(toRecorded(plan.drive, p)) || holds(p.path));
  const added = placeNew(plan.drive, entering, [...others, ...kept, ...lost]);
  // A writable folder leaving the box or turning read-only: push what the box
  // has not sent yet while the record still allows it. If the push does not
  // complete, the daemon keeps the copy aside rather than delete it.
  const losesWrite = have.some((h) => !h.readOnly && !kept.includes(h));
  let flushed: boolean | undefined;
  if (losesWrite && box.externalId) {
    const { flushDriveSyncBeforeStop } = await import('../projects/surface');
    flushed = await flushDriveSyncBeforeStop({
      sandboxId: box.sandboxId,
      externalId: box.externalId,
      provider: box.provider,
      metadata: box.metadata,
      driveId: plan.drive.driveId,
    });
  }
  await writeRecordedMounts(box.sandboxId, [...others, ...kept, ...lost, ...added]);
  if (lost.length) throw new SyncedBoxKeepsPersonalFolder(input.sessionId);
  return { live: true, ...(flushed === undefined ? {} : { flushed }) };
}

/**
 * How many volume mounts a session's sandbox has for files: Platinum's
 * per-sandbox limit minus its volumes that are not files. A running sandbox
 * is asked, unless the caller already did (`held`: its mount paths, null when
 * Platinum cannot say); otherwise what its boot recorded.
 */
async function driveSlotsFor(
  box: { externalId: string | null; metadata: unknown } | null,
  live: boolean,
  held?: string[] | null,
): Promise<number> {
  const limit = await sandboxMountLimit();
  const recorded = Number((box?.metadata as Record<string, unknown> | null | undefined)?.[DRIVE_SLOTS_METADATA_KEY]);
  if (live && box?.externalId) {
    const paths = held === undefined ? await sandboxMountPaths(box.externalId) : held;
    if (paths) {
      const drivePaths = new Set(recordedDriveMounts(box.metadata).map((m) => m.mountPath));
      return Math.max(0, limit - paths.filter((p) => !drivePaths.has(p)).length);
    }
  }
  return Number.isFinite(recorded) && recorded >= 0 ? Math.min(recorded, limit) : limit;
}

/**
 * Attach one folder at its path, resolving whatever already sits there rather
 * than leaving it: the same folder Platinum already mounts there is adopted; a
 * different Platinum mount is detached; a mount only the guest still has (a VM
 * resumed from memory keeps the mounts its kernel had after Platinum ended
 * them at the stop) is unmounted in the guest. Then the attach runs again.
 */
async function attachDriveMount(externalId: string, m: RecordedDriveMount, volume: DriveVolume): Promise<void> {
  const input = { volume, readOnly: m.readOnly, subdir: m.subdir };
  try {
    await passAttach(externalId, m.mountPath, input);
    return;
  } catch (err) {
    if (!(err instanceof DriveStorageError) || err.code !== 'path_exists') throw err;
  }
  const mounts = await sandboxVolumeMounts(externalId);
  if (!mounts) throw new DriveStorageError(503, 'Drive storage is unavailable, try again shortly', 'drive_storage_unavailable');
  const held = mounts.find((x) => x.mountPath === m.mountPath);
  // The same folder is adopted only once the guest has it: a mount Platinum holds `pending` or `failed` is attached again.
  if (held && !mountNotInGuest(held) && held.volume === volume.name && held.readOnly === m.readOnly && subdirOf(held.subdir) === subdirOf(m.subdir)) return;
  if (held) {
    logger.info(`[drives] ${externalId}: replacing the mount at ${m.mountPath} (${held.volume}:${held.subdir})`);
    await passDetach(externalId, m.mountPath);
  } else {
    if (!m.mountPath.startsWith(`${DRIVES_ROOT}/`)) throw new Error(`${m.mountPath} is in use in the sandbox`);
    logger.info(`[drives] ${externalId}: unmounting a stale guest mount at ${m.mountPath}`);
    await passUnmountInGuest(externalId, m.mountPath);
  }
  await passAttach(externalId, m.mountPath, input);
}

/** Does Platinum mount this folder in the guest now, at this path and access? */
async function mountedAsWanted(externalId: string, m: RecordedDriveMount, volume: DriveVolume): Promise<boolean> {
  const held = (await sandboxVolumeMounts(externalId))?.find((x) => x.mountPath === m.mountPath);
  return !!held && !mountNotInGuest(held) && held.volume === volume.name && held.readOnly === m.readOnly && subdirOf(held.subdir) === subdirOf(m.subdir);
}

/**
 * Attach a folder, or take the mount Platinum holds for it (`stuck`: listed,
 * not in the guest when the pass read the box) once it landed. Platinum tries
 * a held mount again by itself every few seconds, so the folder may land while
 * the pass runs: a folder mounted as wanted is done, whatever a call about it
 * answered.
 */
async function attachHeldOrNew(externalId: string, m: RecordedDriveMount, volume: DriveVolume, stuck: boolean): Promise<void> {
  if (stuck && (await mountedAsWanted(externalId, m, volume))) return;
  try {
    if (stuck) {
      logger.info(`[drives] ${externalId}: ${m.mountPath} is listed by Platinum but not in the sandbox; attaching it again`);
      await passDetachSettled(externalId, m.mountPath);
    }
    await attachDriveMount(externalId, m, volume);
  } catch (err) {
    if (err instanceof DriveStorageError && err.status === 409 && (await mountedAsWanted(externalId, m, volume))) return;
    throw err;
  }
}

/** Folders the session may no longer use as the box holds them did not leave the running box: a revocation that has not landed. */
class FolderStayedInBox extends Error {
  constructor(readonly stayed: ReadonlyArray<{ folder: string; err: unknown }>) {
    super(stayed.map((s) => `${s.folder}: ${failureText(s.err)}`).join('; '));
    this.name = 'FolderStayedInBox';
  }
}

/** Folders the session may use could not be attached now. The box holds nothing it should not. */
class FolderNotAttachedYet extends Error {
  constructor(folders: readonly string[], first: unknown) {
    super(`${folders.join(', ')}: ${failureText(first)}`);
    this.name = 'FolderNotAttachedYet';
  }
}

/**
 * Bring the running sandbox's folder mounts in line with what the session may
 * use now: detach what it lost (or what changed access), attach what it gained,
 * and attach again a folder it keeps that Platinum no longer holds. A folder
 * that did not change is left alone. A session that is not running needs
 * nothing: its next sandbox mounts the plan.
 */
async function applyDriveToRunningSandbox(input: {
  accountId: string;
  projectId: string;
  sessionId: string;
  driveId: string;
  bootingUserId: string | null;
  agentName: string;
}): Promise<{ live: boolean }> {
  const synced = await liveSyncSandbox(input.sessionId);
  if (synced) return applyDriveToSyncedSandbox(synced, input);
  const box = await liveSandbox(input.sessionId);
  if (!box) return { live: false };
  const current = recordedDriveMounts(box.metadata);
  // One read of the box's mounts (null when Platinum cannot say): it sizes the
  // plan and shows which recorded folders Platinum still holds.
  const listed = await sandboxVolumeMounts(box.externalId);
  const held = listed && listed.map((m) => m.mountPath);
  // The folders Platinum lists but never put in the guest (`mountNotInGuest`):
  // the box does not have them, and an attach at their path answers the same
  // stuck mount, so each one leaves the box before it is attached again.
  const stuck = new Set((listed ?? []).filter(mountNotInGuest).map((m) => m.mountPath));
  // The record lost or lowered a folder while the box was stopped: its guest
  // may still hold the old mount. Every folder Platinum does not list leaves
  // the guest first; the ones the plan keeps are attached again below (`lost`).
  const stale = guestStaleMark(box.metadata);
  if (stale) {
    if (!held) throw new DriveStorageError(503, 'Drive storage is unavailable, try again shortly', 'drive_storage_unavailable');
    await sweepStaleGuestMounts(box, held, stale);
  }
  const slots = await driveSlotsFor(box, true, held);
  const plan = await planSessionDrives({ ...input, slots, lock: true });
  const others = current.filter((m) => m.driveId !== plan.drive.driveId);
  const have = current.filter((m) => m.driveId === plan.drive.driveId);
  const { gone, fresh } = compareMounts(plan.drive, have, plan.mounts);
  // A folder the plan keeps that Platinum's list leaves out (a VM resumed from
  // memory, see `attachDriveMount`) is attached again at its path. It stays in
  // the record whatever the attach answers: a recorded folder the box lacks is
  // the safe side (its detach answers 404, which counts as done); a folder the
  // box holds that the record lacks would outlive a revocation.
  const lost = held ? have.filter((h) => !gone.includes(h) && (!held.includes(h.mountPath) || stuck.has(h.mountPath))) : [];
  // A folder Platinum holds that no record names: an attach that landed after
  // its pass gave up on it (a timeout, a pass that lost its lease). It would
  // outlive every revocation, so it leaves the box; a folder the plan keeps
  // there is attached again below.
  const orphans = held ? held.filter((path) => path.startsWith(`${DRIVES_ROOT}/`) && !current.some((m) => m.mountPath === path)) : [];
  if (!gone.length && !fresh.length && !lost.length && !orphans.length) return { live: true };
  /** The folders that did not leave the box, each with why: the pass takes the others out, then fails. */
  const stayed: Array<{ folder: string; err: unknown }> = [];
  /** The mount paths still taken by a folder that did not leave: nothing is attached there. */
  const taken = new Set<string>();
  /** A folder the session keeps, whose mount could not be replaced (a raise to write, another way to reach it). */
  const notReplaced: Array<{ folder: string; err: unknown }> = [];
  for (const path of orphans) {
    logger.info(`[drives] ${box.externalId}: detaching ${path}, which Platinum holds and no record names`);
    try {
      await passDetachLost(box.externalId, path);
    } catch (err) {
      if (err instanceof MountLeaseLost) throw err;
      stayed.push({ folder: path, err });
      taken.add(path);
      continue;
    }
    stuck.delete(path);
  }
  let kept = have.filter((h) => !gone.includes(h));
  const placed = fresh.length || lost.length ? [...lost, ...placeNew(plan.drive, fresh, [...others, ...kept])] : [];
  // The record never holds less than the box, so a turn that reads it
  // (`boxAboveLevelOfNow`) never runs on a box above it. A folder this pass
  // takes out leaves the record only after its own detach (`leaving`). A
  // folder it attaches enters the record before its attach, at its planned
  // access (`entering`), unless a folder it takes out at that path grants as
  // much: a lowering keeps the old access recorded until its detach lands, and
  // a raise records read-write before it takes the read-only folder out. A
  // folder whose attach does not land leaves the record at the end.
  let leaving = [...gone];
  let entering = placed.filter((m) => !kept.includes(m) && !gone.some((g) => g.mountPath === m.mountPath && (m.readOnly || !g.readOnly)));
  const writeRecord = () =>
    writeRecordedMounts(box.sandboxId, [...others, ...kept, ...leaving.filter((g) => !entering.some((m) => m.mountPath === g.mountPath)), ...entering]);
  if (entering.length) await writeRecord();
  for (const m of gone) {
    const keeps = plan.mounts.some((w) => subdirOf(w.path) === subdirOf(m.subdir) && (m.readOnly || !w.readOnly));
    try {
      await (keeps ? passDetachSettled : passDetachLost)(box.externalId, m.mountPath);
      // A folder Platinum does not list (or a list Platinum could not give) may
      // still be in the guest (a resume from memory): it leaves the guest too.
      if (!held?.includes(m.mountPath)) await passUnmountInGuest(box.externalId, m.mountPath);
    } catch (err) {
      if (err instanceof MountLeaseLost) throw err;
      (keeps ? notReplaced : stayed).push({ folder: subdirOf(m.subdir), err });
      taken.add(m.mountPath);
      continue;
    }
    leaving = leaving.filter((g) => g !== m);
    await writeRecord();
  }
  const attachable = placed.filter((m) => !taken.has(m.mountPath));
  if (attachable.length) {
    // A box mounts only a volume of its own region, and none while a region
    // move copies it. A box that booted before the drive moved keeps running
    // without the new folders; its next box mounts them. Recorded, not
    // retried: retrying cannot change where the box runs.
    const unreachable = async (reason: 'region' | 'moving') => {
      logger.info(`[drives] session ${input.sessionId}: ${placed.length} folder(s) not attached (${reason})`);
      await writeSkippedMounts(box.sandboxId, placed.map((m) => ({ driveId: m.driveId, name: m.subdir, reason })));
    };
    const boxRegion = (box.metadata as Record<string, unknown> | null)?.platinumRegion;
    const filesRegion = plan.drive.platinumVolumeRegion;
    if (driveVolume(plan.drive).moving) {
      await unreachable('moving');
    } else if (filesRegion && typeof boxRegion === 'string' && boxRegion !== filesRegion) {
      await unreachable('region');
    } else {
      const volume = await openVolumeFor(plan.drive, AbortSignal.timeout(OPEN_TIMEOUT_MS));
      const tooLarge: SkippedDrive[] = [];
      const refused: SkippedDrive[] = [];
      let firstRefusal: unknown;
      let elsewhere = false;
      for (const m of attachable) {
        try {
          await attachHeldOrNew(box.externalId, m, volume, stuck.has(m.mountPath));
          stuck.delete(m.mountPath);
        } catch (err) {
          // Another pass decides the box now: this one stops.
          if (err instanceof MountLeaseLost) throw err;
          const code = err instanceof DriveStorageError ? err.code : undefined;
          const detail = err instanceof Error ? err.message.slice(0, 300) : undefined;
          if (code === 'sub_path_too_large') {
            // Retrying cannot shrink the folder: recorded, and tried again at the next change of the session's folders.
            logger.info(`[drives] session ${input.sessionId}: folder ${m.subdir} is too large to mount`);
            const numbers = err instanceof DriveStorageError ? err.detail : undefined;
            tooLarge.push({
              driveId: m.driveId,
              name: m.subdir,
              reason: 'too_large',
              detail,
              ...(numbers?.used !== undefined ? { bytes: numbers.used } : {}),
              ...(numbers?.max !== undefined ? { maxBytes: numbers.max } : {}),
            });
            continue;
          }
          // The box's control plane names the volume's region, or, before its
          // volume directory learned of a new volume, does not find it at all:
          // the volume was just opened in its own region, so both mean the box
          // runs elsewhere.
          if (code === 'volume_in_other_region' || code === 'volume_not_found' || code === 'drive_moving') {
            await unreachable(code === 'drive_moving' ? 'moving' : 'region');
            elsewhere = true;
            break;
          }
          // One folder storage refuses does not keep the others out: the rest
          // are attached, and the drive worker retries this one.
          firstRefusal ??= err;
          refused.push({ driveId: m.driveId, name: m.subdir, reason: 'unavailable', detail });
          continue;
        }
        // A lost folder is in the record already.
        if (kept.includes(m)) continue;
        kept = [...kept, m];
        entering = entering.filter((e) => e !== m);
        await writeRecord();
      }
      if (!elsewhere) {
        // Every folder was tried: it mounted, it is too large, or storage still refuses it.
        const before = Array.isArray((box.metadata as Record<string, unknown> | null)?.[DRIVE_SKIPPED_METADATA_KEY])
          ? ((box.metadata as Record<string, unknown>)[DRIVE_SKIPPED_METADATA_KEY] as SkippedDrive[])
          : [];
        const settled = before.filter((d) => d.reason !== 'unavailable' && d.reason !== 'too_large');
        const next = [...settled, ...tooLarge, ...refused];
        if (next.length !== before.length || tooLarge.length || refused.length) await writeSkippedMounts(box.sandboxId, next);
      }
      if (entering.length) {
        entering = [];
        await writeRecord();
      }
      if (firstRefusal) notReplaced.push(...refused.map((r) => ({ folder: r.name, err: firstRefusal })));
    }
  }
  // Not attached here (the box runs in another region, the drive moves, the attach failed, or its path is still taken): out of the record.
  if (entering.length) {
    entering = [];
    await writeRecord();
  }
  if (stayed.length) throw new FolderStayedInBox(stayed);
  if (notReplaced.length) throw new FolderNotAttachedYet(notReplaced.map((n) => n.folder), notReplaced[0]!.err);
  // Awaited: the ownership pass inside makes a newly writable mount writable
  // for the agent by the time the caller hears back.
  await refreshDriveNotes(input.sessionId);
  return { live: true };
}

// ─── One mount pass at a time per box ──────────────────────────────────────
//
// A mount pass reads the box's recorded mounts and its session's level, then
// changes the box over several provider round trips. Two passes that overlap
// on one box can leave it holding what the older one planned: a raise that
// lands after a lowering pass found nothing to change. So every pass of a box
// (`enforceDriveMounts`, `reconcileSessionDrives`, the detach of
// `widenSessionReach`, and the row write that ends a create, `recordBootedBox`) runs under the box's
// lease, across every API process. The lease lives in the box
// row, next to the record it guards: `metadata.driveMountsLease` holds an id
// and an expiry in database milliseconds. A pass that finds it held waits for
// it, then reads the box and the level of its own time. The holder renews it
// while its pass runs; the lease of a holder that died frees the box after
// `MOUNT_LEASE_TTL_MS`.
//
// An expiry alone does not show that its holder stopped: a holder whose
// renewal stalled may still run. So the lease also fences the holder. Every
// record write of a pass (`writeRecordedMounts`, `writeSkippedMounts`) lands
// only while the pass holds the lease, and every provider call that changes
// the box follows a renewal that finds it still held (`keepMountLease`). The
// lease outlasts the longest such call, so a call that a pass started under
// its lease ends before another pass can take the box over. A pass that finds
// its lease taken stops (`MountLeaseLost`) and records the box as a pending
// revocation, so a pass checks the box again.

const MOUNT_LEASE_KEY = 'driveMountsLease';
/** Longer than the longest provider call of a pass (an attach waits up to 45 s, `attachSandboxVolume`). */
const MOUNT_LEASE_TTL_MS = 60_000;
const MOUNT_LEASE_RENEW_MS = 5_000;
/** A waiting pass asks again after this, doubling up to `MOUNT_LEASE_POLL_MAX_MS`. */
const MOUNT_LEASE_POLL_MS = 20;
const MOUNT_LEASE_POLL_MAX_MS = 250;

/** True while a pass holds the lease in this box metadata: its expiry is ahead of the database clock. */
const leaseLiveIn = (metadata: SQL) =>
  sql<boolean>`(coalesce(case when jsonb_typeof(${metadata} -> ${MOUNT_LEASE_KEY}::text -> 'untilMs') = 'number' then (${metadata} -> ${MOUNT_LEASE_KEY}::text ->> 'untilMs')::numeric end, 0) > extract(epoch from now()) * 1000)`;
/** True while a pass holds the box's lease. */
const mountLeaseLive = leaseLiveIn(sql`${sessionSandboxes.metadata}`);
/** The lease from the moment the statement writes it (`clock_timestamp`, not the transaction's start): a write that waited for a row lock still gets the whole lease. */
const mountLeaseValue = (leaseId: string) =>
  sql`jsonb_build_object(${MOUNT_LEASE_KEY}::text, jsonb_build_object('id', ${leaseId}::text, 'untilMs', floor(extract(epoch from clock_timestamp()) * 1000) + ${MOUNT_LEASE_TTL_MS}::int))`;
const holdsMountLease = (leaseId: string) => sql`${sessionSandboxes.metadata} -> ${MOUNT_LEASE_KEY}::text ->> 'id' = ${leaseId}::text`;

/** The pass that runs now and the box whose lease it holds: its record writes and provider calls are fenced by that lease. */
const mountPassLease = new AsyncLocalStorage<{ sandboxId: string; leaseId: string }>();

/** A pass found its box's lease taken over: another pass decides the box, and this one changes nothing more. */
export class MountLeaseLost extends Error {
  constructor(sandboxId: string) {
    super(`the mount pass of ${sandboxId} lost the box's lease; another pass decides the box`);
    this.name = 'MountLeaseLost';
  }
}

/**
 * Before a provider call that changes the box: the pass that runs now still
 * holds its box's lease, renewed for `MOUNT_LEASE_TTL_MS` from now. Throws
 * `MountLeaseLost` when another pass took it. Outside a pass: nothing.
 */
async function keepMountLease(): Promise<void> {
  const lease = mountPassLease.getStore();
  if (!lease) return;
  const [held] = await db
    .update(sessionSandboxes)
    .set({ metadata: sql`${sessionSandboxes.metadata} || ${mountLeaseValue(lease.leaseId)}` })
    .where(and(eq(sessionSandboxes.sandboxId, lease.sandboxId), holdsMountLease(lease.leaseId)))
    .returning({ sandboxId: sessionSandboxes.sandboxId });
  if (!held) throw new MountLeaseLost(lease.sandboxId);
}

/** A pass detaches a folder: only while it holds the box's lease (`keepMountLease`). A folder Platinum does not hold counts as detached (404). */
async function passDetach(externalId: string, mountPath: string): Promise<void> {
  await keepMountLease();
  await detachSandboxVolume(externalId, mountPath);
}

/** The waits between the tries of a detach whose mount changes state right now; a test shortens them. */
let mountSettleWaitsMs = [500, 1_000, 2_000];
/** Before a second look at a folder a process in the box still uses: a short read ends on its own. */
let holderGraceMs = 1_000;
export function setMountPassWaitsForTests(ms: number | null): void {
  mountSettleWaitsMs = ms === null ? [500, 1_000, 2_000] : [ms, ms, ms];
  holderGraceMs = ms ?? 1_000;
}

const storageCodeOf = (err: unknown) => (err instanceof DriveStorageError ? err.code : undefined);

/** {@link passDetach}, asked again while Platinum answers that the mount changes state right now. */
async function passDetachSettled(externalId: string, mountPath: string): Promise<void> {
  for (const wait of mountSettleWaitsMs) {
    try {
      return await passDetach(externalId, mountPath);
    } catch (err) {
      if (storageCodeOf(err) !== 'mount_state_changed') throw err;
    }
    await Bun.sleep(wait);
  }
  await passDetach(externalId, mountPath);
}

/**
 * Take a folder out that the session may no longer use as the box holds it.
 * Platinum keeps a folder in a box while a process there uses it, and that
 * process keeps the access the session lost. So a process that still uses it
 * after a short wait is ended, then the folder leaves.
 */
async function passDetachLost(externalId: string, mountPath: string): Promise<void> {
  try {
    return await passDetachSettled(externalId, mountPath);
  } catch (err) {
    if (storageCodeOf(err) !== 'volume_busy') throw err;
  }
  await Bun.sleep(holderGraceMs);
  try {
    return await passDetachSettled(externalId, mountPath);
  } catch (err) {
    if (storageCodeOf(err) !== 'volume_busy') throw err;
  }
  await keepMountLease();
  logger.info(`[drives] ${externalId}: ending the programs that still use ${mountPath}, which the session lost`);
  // A guest that refuses does not end the pass: the detach answers whether the folder is free.
  await endGuestHolders(externalId, mountPath).catch((err) =>
    logger.info(`[drives] ${externalId}: the programs that use ${mountPath} could not be ended:`, { error: failureText(err) }),
  );
  await passDetachSettled(externalId, mountPath);
}

/** A pass attaches a folder: only while it holds the box's lease (`keepMountLease`). */
async function passAttach(externalId: string, mountPath: string, input: Parameters<typeof attachSandboxVolume>[2]): Promise<void> {
  await keepMountLease();
  await attachSandboxVolume(externalId, mountPath, input);
}

/** A pass unmounts a path in the guest: only while it holds the box's lease (`keepMountLease`). Nothing mounted there: nothing to do. */
async function passUnmountInGuest(externalId: string, mountPath: string): Promise<void> {
  await keepMountLease();
  await unmountInGuest(externalId, mountPath);
}

/**
 * The box as the pass that took its lease reads it. `pendingSince` is the box's
 * pending revocation at that moment (its `not_before`, null for none): the
 * pass clears only that request (`clearMountRevocation`).
 */
type LeasedBox = { provider: string; externalId: string | null; status: string; metadata: unknown; pendingSince: string | null };

/**
 * Takes the box's lease when no pass holds it: the box as it is now, `held`,
 * or `gone` without a box row. `lapsedHolds`: a lease past its expiry still
 * holds the box until its holder releases it or another pass takes it over.
 */
async function takeMountLease(sandboxId: string, leaseId: string, lapsedHolds = false): Promise<LeasedBox | 'held' | 'gone'> {
  const [box] = await db
    .update(sessionSandboxes)
    .set({ metadata: sql`coalesce(${sessionSandboxes.metadata}, '{}'::jsonb) || ${mountLeaseValue(leaseId)}` })
    .where(and(
      eq(sessionSandboxes.sandboxId, sandboxId),
      lapsedHolds ? sql`not (coalesce(${sessionSandboxes.metadata}, '{}'::jsonb) ? ${MOUNT_LEASE_KEY}::text)` : sql`not ${mountLeaseLive}`,
    ))
    .returning({
      provider: sessionSandboxes.provider,
      externalId: sessionSandboxes.externalId,
      status: sessionSandboxes.status,
      metadata: sessionSandboxes.metadata,
      pendingSince: sql<string | null>`(select ${driveMountRevocations.notBefore}::text from ${driveMountRevocations} where ${driveMountRevocations.sandboxId} = ${qualifiedColumn(sessionSandboxes.sandboxId)})`,
    });
  if (box) return box;
  const [row] = await db.select({ sandboxId: sessionSandboxes.sandboxId }).from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, sandboxId)).limit(1);
  return row ? 'held' : 'gone';
}

/**
 * Runs `pass` as the box's only mount pass, with the box as it is once the
 * lease is taken. Waits while another pass holds the lease, until `until`
 * (epoch ms) when given: `late` when the lease is still held then, and `pass`
 * does not run. False when the box row is gone: nothing is mounted there.
 */
async function withMountLease(sandboxId: string, pass: (box: LeasedBox) => Promise<void>): Promise<boolean>;
async function withMountLease(sandboxId: string, pass: (box: LeasedBox) => Promise<void>, until: number | undefined, opts?: { lapsedHolds?: boolean }): Promise<boolean | 'late'>;
async function withMountLease(sandboxId: string, pass: (box: LeasedBox) => Promise<void>, until?: number, opts: { lapsedHolds?: boolean } = {}): Promise<boolean | 'late'> {
  const leaseId = crypto.randomUUID();
  let box: LeasedBox;
  for (let wait = MOUNT_LEASE_POLL_MS; ; wait = Math.min(wait * 2, MOUNT_LEASE_POLL_MAX_MS)) {
    const taken = await takeMountLease(sandboxId, leaseId, opts.lapsedHolds === true);
    if (taken === 'gone') return false;
    if (taken !== 'held') {
      box = taken;
      break;
    }
    const left = until === undefined ? wait : until - Date.now();
    if (left <= 0) return 'late';
    await Bun.sleep(Math.min(wait, left));
  }
  let running = true;
  let renewal: ReturnType<typeof setTimeout> | undefined;
  const renewLater = (): void => {
    renewal = setTimeout(() => {
      void db
        .update(sessionSandboxes)
        .set({ metadata: sql`${sessionSandboxes.metadata} || ${mountLeaseValue(leaseId)}` })
        .where(and(eq(sessionSandboxes.sandboxId, sandboxId), holdsMountLease(leaseId)))
        .catch((err) => logger.warn(`[drives] renewing the mount lease of ${sandboxId} failed:`, { error: failureText(err) }))
        .finally(() => running && renewLater());
    }, MOUNT_LEASE_RENEW_MS);
    renewal.unref?.();
  };
  renewLater();
  let lost = false;
  try {
    await mountPassLease.run({ sandboxId, leaseId }, () => pass(box));
    return true;
  } catch (err) {
    if (err instanceof MountLeaseLost) lost = true;
    throw err;
  } finally {
    running = false;
    clearTimeout(renewal);
    const released = await db
      .update(sessionSandboxes)
      .set({ metadata: sql`${sessionSandboxes.metadata} - ${MOUNT_LEASE_KEY}::text` })
      .where(and(eq(sessionSandboxes.sandboxId, sandboxId), holdsMountLease(leaseId)))
      .returning({ sandboxId: sessionSandboxes.sandboxId })
      .catch((err) => {
        logger.warn(`[drives] releasing the mount lease of ${sandboxId} failed; it frees itself when it expires:`, { error: failureText(err) });
        return null;
      });
    // Another pass took the lease over while this one ran: what this pass did
    // before it noticed may not be what that pass read. A pass checks the box
    // again (the drive worker; the next turn's follow). A box that is gone has
    // nothing mounted.
    if (lost || released?.length === 0) await queueLostLeasePass(sandboxId);
  }
}

/** A pass lost its box's lease: the box is recorded as a pending revocation due now, unless the box row is gone. Never throws. */
async function queueLostLeasePass(sandboxId: string): Promise<void> {
  logger.info(`[drives] a mount pass of ${sandboxId} lost the box's lease to another pass; the box is checked again`);
  try {
    await db.execute(sql`
      insert into ${driveMountRevocations} (sandbox_id, last_error, not_before)
      select ${sessionSandboxes.sandboxId}, 'a mount pass lost the box''s lease', now() from ${sessionSandboxes} where ${sessionSandboxes.sandboxId} = ${sandboxId}
      on conflict (sandbox_id) do update set not_before = now(), last_error = excluded.last_error`);
  } catch (err) {
    logger.error(`[drives] REVOCATION: queueing a check of ${sandboxId} after its pass lost the lease failed:`, { error: failureText(err) });
  }
}

/**
 * After a sandbox came back (a resume of the same VM keeps the mounts it had
 * at its stop): bring its mounts in line with what the session may use now. Best effort.
 */
export async function reconcileSessionDrives(sessionId: string): Promise<void> {
  try {
    const [row] = await db
      .select({
        accountId: projectSessions.accountId,
        projectId: projectSessions.projectId,
        createdBy: projectSessions.createdBy,
        agentName: projectSessions.agentName,
      })
      .from(projectSessions)
      .where(eq(projectSessions.sessionId, sessionId))
      .limit(1);
    if (!row || !sessionDriveMountEnabled()) return;
    const drive = await ensureProjectDrive(row.accountId, row.projectId);
    const box = await sessionSandboxRow(sessionId);
    if (box) {
      await withMountLease(box.sandboxId, async (leased) => {
        await applyDriveToRunningSandbox({
          accountId: row.accountId,
          projectId: row.projectId,
          sessionId,
          bootingUserId: row.createdBy,
          agentName: row.agentName,
          driveId: drive.driveId,
        });
        await clearMountRevocation(box.sandboxId, leased.pendingSince);
      });
    }
    await refreshDriveNotes(sessionId);
  } catch (err) {
    // Recorded like a revocation that has not landed: the drive worker brings
    // the mounts in line again (with backoff) until it does.
    const box = await sessionSandboxRow(sessionId).catch(() => null);
    if (box) {
      await recordFailedPass(box.sandboxId, sessionId, err).catch((e) =>
        logger.error(`[drives] recording the failed reconcile of ${box.sandboxId} failed:`, { error: failureText(e), pass: failureText(err) }),
      );
    } else logger.error(`[drives] reconciling the files of session ${sessionId} failed, and its box could not be read:`, { error: failureText(err) });
  }
}

/**
 * `path_access` on (decision AD98): the mounts in `/Project` a pass gives the
 * session's box now, as `planSessionDrives` plans them: the rule's
 * (`sessionProjectFolderLevels`: `/Project`, and `/Project/Memory` where its
 * level is higher) and each stored grant in `/Project` that reaches the
 * session's agent (`shared_drives` on), with no slot limit. A share's mount
 * changes with its grant (`enforceProjectMounts`); it is read here so the
 * checks below never take it for a level the rule took away.
 */
async function projectSubtreeNow(box: { accountId: string; projectId: string; sessionId: string }, session: SessionFacts, state: ProjectDriveState): Promise<PlannedFolderMount[]> {
  const folder = workspaceFolderOf(state);
  const [levels, agentId, channelFolder, drive] = await Promise.all([
    sessionProjectFolderLevels({ accountId: box.accountId, projectId: box.projectId, sessionId: box.sessionId, session, pathAccess: true }),
    state.sharedDrives ? agentServiceAccountId(box.accountId, box.projectId, session.agentName) : Promise.resolve(null),
    sessionPrivateChannelFolder(box.sessionId),
    findProjectDrive(box.projectId),
  ]);
  const grants = agentId && drive ? (await listFolderGrants(drive)).filter((g) => pathWithinFolder(g.path, folder.dir)) : [];
  const candidates = sessionMountCandidates(grants, {
    agentId,
    owner: null,
    groupIds: new Set(),
    own: null,
    channelFolder,
    privateChannelFolders: NO_PRIVATE_CHANNEL_FOLDERS,
    projectFolderMade: state.projectFolderMade,
    pathAccess: true,
    oneTree: state.oneTree,
    ...projectFolderCandidates(levels, folder),
  });
  return planFolderMounts(candidates, Number.MAX_SAFE_INTEGER).mounts.filter((m) => pathWithinFolder(m.path, folder.dir));
}

/**
 * The box's recorded mounts the project folder rule decides: in `/Project`,
 * and with one tree in `/Memory` too. A box that booted before the workspace
 * went to one tree still records `/Project`, which no plan covers any more.
 */
function projectSubtreeRecords(metadata: unknown, state: { oneTree?: boolean }): RecordedDriveMount[] {
  return recordedDriveMounts(metadata).filter((m) => inWorkspaceFolder(m, state));
}

/** Is the mount `/Project` or in it, or with one tree `/Memory` or in it? */
function inWorkspaceFolder(m: Pick<RecordedDriveMount, 'subdir'>, state: { oneTree?: boolean }): boolean {
  return pathWithinFolder(m.subdir, PROJECT_FOLDER_DIR) || pathWithinFolder(m.subdir, workspaceFolderOf(state).dir);
}

/**
 * Is `config_one_tree` stored as on for the workspace of the session row in
 * the query? Part of a box read, so a box costs no statement more. The flag
 * is on only where it is stored so; a box it is on for is then decided by the
 * whole state (`projectDriveState`).
 */
const oneTreeStored = sql<boolean>`exists (select 1 from ${projectsView} where ${projectsView.projectId} = ${qualifiedColumn(projectSessions.projectId)} and ${projectsView.metadata} -> 'experimental' ->> 'config_one_tree' = 'true')`;

/** A recorded mount in `/Project` that no mount of `planned` covers at its level: read-write where every covering one is read-only, or covered by none. */
function heldAbove(records: readonly RecordedDriveMount[], planned: readonly PlannedFolderMount[]): boolean {
  return records.some((h) => !planned.some((p) => pathWithinFolder(h.subdir, p.path) && (h.readOnly || !p.readOnly)));
}

/**
 * A session's stored repository access changed (projects/lib/session-repository-access.ts,
 * at each point that decides it again), its tokens' agent grant was
 * rewritten (projects/lib/session-token-grant.ts `remintSessionAgentGrant`), or
 * its tokens act as another person from this turn on
 * (projects/lib/on-behalf-of.ts `bindSessionTurnIdentity`); the last two wait
 * for this. While the project folder is live, the session's box
 * gains, loses or re-levels it now, running or stopped, after any pass that
 * holds the box's mount lease, waiting at most `PROMPT_FOLLOW_BUDGET_MS`
 * (`followWithinBudget`). A box whose record holds `/Project` at the level of
 * now, with no pass running and no pending revocation, is left alone: the
 * level is read, and no provider call goes out. With the flag off,
 * one read of the project row and nothing else. A box that is not brought in
 * line is recorded for the drive worker to retry (`enforceDriveMounts`); only
 * a failed read of the project row or the box row throws, and each caller
 * catches it.
 */
export async function followRepositoryAccess(sessionId: string, projectId: string): Promise<void> {
  const state = await projectDriveState(projectId);
  if (!projectFolderLive(state)) return;
  // One box row per session (`session_sandboxes.session_id` is unique); none yet: its create plans the mounts.
  const [box] = await db
    .select({
      sandboxId: sessionSandboxes.sandboxId,
      accountId: projectSessions.accountId,
      metadata: sessionSandboxes.metadata,
      passRunning: mountLeaseLive,
      pending: sql<boolean>`exists (select 1 from ${driveMountRevocations} where ${driveMountRevocations.sandboxId} = ${qualifiedColumn(sessionSandboxes.sandboxId)})`,
    })
    .from(sessionSandboxes)
    .innerJoin(projectSessions, eq(projectSessions.sessionId, sessionSandboxes.sessionId))
    .where(eq(sessionSandboxes.sessionId, sessionId))
    .limit(1);
  if (!box) return;
  if (!box.passRunning && !box.pending && (await projectFolderInLine({ ...box, sessionId, projectId }, state))) return;
  await followWithinBudget(box.sandboxId);
}

/**
 * Does the box's record hold `/Project` as a pass would leave it now: absent
 * at no level, read-only at `read`, read-write at `write`? With `path_access`
 * on, every mount in `/Project` as a pass would leave it now
 * ({@link projectSubtreeNow}). A box with no mount record (a create that has
 * not written its row, a box from before the record) or a level that cannot
 * be read is not in line: its pass runs.
 */
async function projectFolderInLine(box: { sessionId: string; accountId: string; projectId: string; metadata: unknown }, state: ProjectDriveState): Promise<boolean> {
  if (!Array.isArray((box.metadata as Record<string, unknown> | null)?.[DRIVE_MOUNTS_METADATA_KEY])) return false;
  const held = recordedDriveMounts(box.metadata).find((m) => m.subdir === PROJECT_FOLDER_DIR);
  try {
    const session = await sessionFacts(box.sessionId);
    if (!session) return false;
    if (state.pathAccess) {
      const [records, planned] = [projectSubtreeRecords(box.metadata, state), await projectSubtreeNow(box, session, state)];
      return records.length === planned.length && planned.every((p) => records.some((h) => h.subdir === p.path && h.readOnly === p.readOnly));
    }
    const level = (await sessionProjectFolderLevels({ accountId: box.accountId, projectId: box.projectId, sessionId: box.sessionId, session, pathAccess: false }))?.base ?? null;
    return level === null ? !held : !!held && held.readOnly === (level === 'read');
  } catch (err) {
    logger.warn(`[drives] the project folder level of session ${box.sessionId} could not be read; its box runs a mount pass:`, { error: failureText(err) });
    return false;
  }
}

/**
 * An IAM change that can take a right away (a role, a custom role, a group, a
 * session credential, the super-admin bit) can lower the level of
 * `/Project` for the sessions it reaches (`sessionProjectFolderLevel`): every
 * box in `scope` that holds the folder above its session's level today is
 * brought in line now, running or stopped. Only a box that holds it can lose
 * it, so a scope where none does costs this one read. A box whose level did
 * not drop is left alone. A box that a pass changes at this moment (its mount
 * lease is held) is brought in line after that pass: the pass planned from a
 * level read before this change, and its record is not the box yet (a raise
 * takes the folder out of the record before it attaches it again). The caller
 * runs this after its write and its IAM cache bust, and waits for it:
 * `enforceDriveMounts` answers once each box is in line or recorded as a
 * pending revocation, which the API fences and the drive worker retries.
 * An account or project scope first revokes the shares of each person who
 * no longer reaches a workspace ({@link revokeSharesOfUnreached}).
 * Inside a SCIM write's transaction it runs after the
 * commit, outside the transaction and the directory lock, and the SCIM answer
 * still waits for it (shared/after-commit.ts). Never throws.
 */
export async function followAccessChange(scope: { accountId: string } | { projectId: string } | { sessionId: string }): Promise<void> {
  await runAfterCommit(() => followAccessChangeNow(scope));
}

/**
 * A new box was planned from its session when its create began, and its row
 * records the mounts (`booted`) only when the create ends: at its activation,
 * or at its stop when the session stopped during the create. A change in
 * between finds no record, so it leaves the box alone. That row write runs
 * through this: `write` writes the row with the mounts the box keeps
 * (`kept`), and the result is what `write` answered.
 * - A box that mounted its person's folders (`/drives/me`, shares with that
 *   person) is written as a pass under its mount lease, after that pass reads
 *   whether the session is still that person's own, after the project's reach
 *   lock. A write that lets more people reach the session (its sharing, its
 *   Space: `widenSessionReach`) holds that lock until it commits and looks at
 *   the box first: the read waits for such a write, and a write that comes
 *   later finds this pass or its record. A session that is no longer its person's own loses those
 *   folders before the write: on Platinum through the provider, elsewhere by
 *   leaving them out of the record (a synced box receives only recorded
 *   folders). A folder that does not detach keeps the row from being
 *   written: this throws a `DriveMountError`, and the create fails and
 *   removes the box, so no box goes live or stays stopped with it. When the
 *   box row is gone (the session was deleted), `write` runs without the lease
 *   and finds no row.
 * - Once written, a box that mounted `/Project` or a folder in it (or, with
 *   `box.oneTree`, `/Memory`) follows
 *   the level of now, lower only (`followAccessChange`). A lowering after the write finds the
 *   record itself.
 * With neither in `booted`, nothing is read.
 */
export async function recordBootedBox<T>(
  sessionId: string,
  box: { provider: string; externalId: string; oneTree?: boolean },
  booted: readonly RecordedDriveMount[],
  write: (kept: readonly RecordedDriveMount[]) => Promise<T | null>,
): Promise<T | null> {
  const personal = booted.filter(isPersonalMount);
  let kept = booted;
  let written: T | null = null;
  // A created box's row has `sandbox_id` = `session_id` (session-sandbox.ts `createOrClaimSessionSandboxRow`).
  const leased =
    personal.length > 0 &&
    (await withMountLease(sessionId, async () => {
      const session = await sessionFacts(sessionId, true);
      if (!isPersonalSession(session, session?.createdBy ?? null)) kept = await withoutPersonalFolders(sessionId, box, booted, personal);
      written = await write(kept);
    }));
  if (!leased) written = await write(booted);
  if (written !== null && kept.some((m) => inWorkspaceFolder(m, { oneTree: box.oneTree === true }))) await followAccessChange({ sessionId });
  return written;
}

/** A new box's mounts without its person's folders: on Platinum they leave the box first. Throws when one does not. */
async function withoutPersonalFolders(
  sessionId: string,
  box: { provider: string; externalId: string },
  booted: readonly RecordedDriveMount[],
  personal: readonly RecordedDriveMount[],
): Promise<RecordedDriveMount[]> {
  if (box.provider === 'platinum') {
    try {
      for (const m of personal) await passDetach(box.externalId, m.mountPath);
    } catch (err) {
      if (err instanceof MountLeaseLost) throw err;
      logger.error(`[drives] the personal folders of shared session ${sessionId} did not leave its new box; the box does not start:`, { error: failureText(err) });
      throw new DriveMountError('This session was shared while it started, and its owner’s personal folders could not be removed from its new sandbox, so it did not start. Try again in a moment.', []);
    }
  }
  return booted.filter((m) => !personal.includes(m));
}

async function followAccessChangeNow(scope: { accountId: string } | { projectId: string } | { sessionId: string }): Promise<void> {
  if (!('sessionId' in scope)) {
    try {
      await revokeSharesOfUnreached(scope);
    } catch (err) {
      logger.error('[drives] REVOCATION: revoking the shares of people who no longer reach a workspace failed:', { error: failureText(err) });
    }
  }
  const where =
    'sessionId' in scope
      ? eq(projectSessions.sessionId, scope.sessionId)
      : 'projectId' in scope
        ? eq(projectSessions.projectId, scope.projectId)
        : eq(projectSessions.accountId, scope.accountId);
  let rows: ProjectFolderBox[];
  try {
    rows = await db
      .select({ sandboxId: sessionSandboxes.sandboxId, sessionId: sessionSandboxes.sessionId, accountId: projectSessions.accountId, projectId: projectSessions.projectId, metadata: sessionSandboxes.metadata, oneTree: oneTreeStored, passRunning: mountLeaseLive })
      .from(sessionSandboxes)
      .innerJoin(projectSessions, eq(projectSessions.sessionId, sessionSandboxes.sessionId))
      .where(and(where, or(recordsProjectSubtree(), mountLeaseLive)));
  } catch (err) {
    logger.error('[drives] REVOCATION: finding the boxes that hold the project folder failed:', { error: failureText(err) });
    return;
  }
  const lowered: string[] = [];
  const queue = [...rows];
  await Promise.all(
    Array.from({ length: Math.min(ENFORCE_CONCURRENCY, queue.length) }, async () => {
      for (let row = queue.shift(); row; row = queue.shift()) if (await projectFolderLowered(row)) lowered.push(row.sandboxId);
    }),
  );
  if (!lowered.length) return;
  // Recorded before the passes run: until a box's pass lands, its record still
  // shows the old level. So the sync routes fence the box at once
  // (`authorizedSyncMounts`), and a pass that never ends leaves the box to the
  // drive worker. Each pass clears the request it found when it lands.
  try {
    await db.execute(sql`
      insert into ${driveMountRevocations} (sandbox_id, last_error, not_before)
      select ${sessionSandboxes.sandboxId}, 'project folder: an access change lowers it', now() from ${sessionSandboxes} where ${inArray(sessionSandboxes.sandboxId, lowered)}
      on conflict (sandbox_id) do update set not_before = now(), last_error = excluded.last_error`);
  } catch (err) {
    logger.error('[drives] REVOCATION: recording the boxes an access change lowers failed; their passes run now:', { error: failureText(err) });
  }
  await enforceDriveMounts({ sandboxIds: lowered });
}

type ProjectFolderBox = { sandboxId: string; sessionId: string; accountId: string; projectId: string; metadata: unknown; oneTree: boolean; passRunning: boolean };

/**
 * The box row records a mount in `/Project`, or with one tree in `/Memory`
 * ({@link projectSubtreeRecords}). A `/Memory` of a workspace without one
 * tree is an ordinary folder: its box is not read.
 */
function recordsProjectSubtree() {
  const records = (dir: string) => {
    const path = `$[*] ? (@.subdir == ${JSON.stringify(dir)} || @.subdir starts with ${JSON.stringify(`${dir}/`)})`;
    return sql`coalesce(jsonb_path_exists(${sessionSandboxes.metadata} -> ${DRIVE_MOUNTS_METADATA_KEY}, ${path}::jsonpath), false)`;
  };
  return sql`(${records(PROJECT_FOLDER_DIR)} or (${records(workspaceFolderOf({ oneTree: true }).dir)} and ${oneTreeStored}))`;
}

/**
 * Does the box hold `/Project` above its session's level today: the plan
 * would drop it or make it read-only? A level that cannot be read counts as
 * dropped, so the box is brought in line or recorded as pending. A box that
 * a pass changes now counts too: its record is not the box yet.
 */
async function projectFolderLowered(box: ProjectFolderBox): Promise<boolean> {
  if (box.passRunning) return true;
  // Every recorded mount in `/Project`, as the turn backstop reads them (`boxAboveLevelOfNow`).
  if (!projectSubtreeRecords(box.metadata, box).length) return false;
  try {
    const session = await sessionFacts(box.sessionId);
    const state = session ? await projectDriveState(box.projectId) : null;
    const records = projectSubtreeRecords(box.metadata, state ?? {});
    if (!records.length) return false;
    if (session && state && projectFolderLive(state) && state.pathAccess) return heldAbove(records, await projectSubtreeNow(box, session, state));
    const level =
      session && state && projectFolderLive(state)
        ? ((await sessionProjectFolderLevels({ accountId: box.accountId, projectId: box.projectId, sessionId: box.sessionId, session, pathAccess: false }))?.base ?? null)
        : null;
    return level === null || (level === 'read' && records.some((m) => !m.readOnly));
  } catch (err) {
    logger.error(`[drives] REVOCATION: the project folder level of session ${box.sessionId} could not be read; bringing its box in line:`, { error: failureText(err) });
    return true;
  }
}

/**
 * The project's default branch moved: a session whose change landed on the
 * old one without a person may no longer write `/Project`
 * (`sessionProjectFolderLevel`, rule 1). Every box of the project that holds
 * the folder writable, or that a pass changes now (its mount lease is held:
 * the pass read the level before the move, and its record is not the box
 * yet), is recorded as a pending revocation, in one statement: the sync
 * routes fence it at once (`authorizedSyncMounts`), and the drive worker
 * brings it in line (`retryMountRevocations`), a batch per tick. The request
 * is new for any pass that runs now, so that pass does not clear it
 * (`clearMountRevocation`). So the settings write waits on one statement,
 * never on a re-plan of the project's boxes. A box that holds the folder
 * read-only keeps it: rule 2 does not read the default branch. Never throws.
 */
export async function queueProjectFolderRecheck(projectId: string): Promise<void> {
  try {
    await db.execute(sql`
      insert into ${driveMountRevocations} (sandbox_id, last_error, not_before)
      select ${sessionSandboxes.sandboxId}, 'project folder: the default branch moved', now()
        from ${sessionSandboxes}
        join ${projectSessions} on ${projectSessions.sessionId} = ${sessionSandboxes.sessionId}
       where ${projectSessions.projectId} = ${projectId}
         and (${sessionSandboxes.metadata} -> ${DRIVE_MOUNTS_METADATA_KEY}::text @> ${JSON.stringify([{ subdir: PROJECT_FOLDER_DIR, readOnly: false }])}::jsonb
              or ${mountLeaseLive})
      on conflict (sandbox_id) do update set not_before = now(), last_error = excluded.last_error`);
  } catch (err) {
    logger.error(`[drives] REVOCATION: queueing the boxes of project ${projectId} after its default branch moved failed:`, { error: failureText(err) });
  }
}

/** How long a sharing change waits for running sessions before it answers. */
const ENFORCE_ANSWER_BUDGET_MS = 10_000;

/**
 * How long a prompt or a gateway call waits for its session's box to follow
 * (`followWithinBudget`): the sharing change's budget. A pass that holds the
 * box's lease can run for 45 s (an attach), and a lease whose holder died
 * blocks for `MOUNT_LEASE_TTL_MS` (60 s); the prompt never waits that long.
 */
let promptFollowBudgetMs = ENFORCE_ANSWER_BUDGET_MS;

/** False: the prompt's own deadline timer never fires (a test of a timer that fires late). */
let promptFollowTimer = true;

/** Tests set a budget of a few ms, and can turn the deadline timer off; null sets both back. */
export function setPromptFollowBudgetForTests(ms: number | null, opts: { timer?: boolean } = {}): void {
  promptFollowBudgetMs = ms ?? ENFORCE_ANSWER_BUDGET_MS;
  promptFollowTimer = ms === null || opts.timer !== false;
}

/** The deadline (epoch ms) that every follow in one prompt's preparation shares (`withinPromptFollowBudget`), and whether a follow logged it. */
type PromptFollowDeadline = { until: number; logged: boolean };
const promptFollowDeadline = new AsyncLocalStorage<PromptFollowDeadline>();

/**
 * Runs a prompt's preparation (the turn bind, the grant re-mint, the pending
 * mount pass) under one follow budget: the follows inside wait at most
 * `promptFollowBudgetMs` together, not each.
 */
export function withinPromptFollowBudget<T>(run: () => Promise<T>): Promise<T> {
  return promptFollowDeadline.run({ until: Date.now() + promptFollowBudgetMs, logged: false }, run);
}

/**
 * The box's mount pass, for a caller on the prompt or the gateway path
 * (`followRepositoryAccess`, `followPendingMountPass`): it waits until the
 * prompt's deadline (`withinPromptFollowBudget`; outside one,
 * `promptFollowBudgetMs` from now), for another pass's lease and for its own
 * pass. At the deadline it stops waiting: the box is recorded as a pending
 * revocation due now (`queueMountPass`), fenced at the sync routes, and the
 * drive worker finishes the pass. A pass of its own that runs past the
 * deadline goes on and settles the box when it ends; the request recorded at
 * the deadline is newer than the one that pass read, so it stays for the
 * drive worker too. Logs once per deadline. Never throws. The drive worker's
 * own passes keep waiting with no deadline.
 */
async function followWithinBudget(sandboxId: string): Promise<void> {
  const deadline = promptFollowDeadline.getStore() ?? { until: Date.now() + promptFollowBudgetMs, logged: false };
  const { until } = deadline;
  const left = until - Date.now();
  let outcome: 'done' | 'late' = 'late';
  if (left > 0) {
    const run = enforceDriveMounts({ sandboxIds: [sandboxId] }, { until });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'late'>((resolve) => {
      if (promptFollowTimer) timer = setTimeout(() => resolve('late'), left);
    });
    outcome = await Promise.race([run.then(() => 'done' as const), timeout]);
    clearTimeout(timer);
  }
  // At the deadline: this pass did not end, or it found another pass's lease held (`enforceDriveMounts` answers then).
  const late = outcome === 'late' || Date.now() >= until;
  if (late) await queueMountPass(sandboxId, 'a prompt went on before its mount pass ended');
  // The first follow of this prompt that reaches the deadline logs it.
  if (late && !deadline.logged) {
    deadline.logged = true;
    logger.info(`[drives] the mount pass of ${sandboxId} did not end within the prompt's budget; the prompt goes on, and the drive worker brings the box in line`);
  }
}

/**
 * Records the box as a pending revocation due now, or makes its pending one
 * due now: fenced at the sync routes at once, and brought in line by the next
 * drive worker tick. The request is new for any pass that runs now, so that
 * pass does not clear it (`clearMountRevocation`). Never throws.
 */
async function queueMountPass(sandboxId: string, why: string): Promise<void> {
  try {
    await db.execute(sql`
      insert into ${driveMountRevocations} (sandbox_id, last_error, not_before)
      values (${sandboxId}, ${why}, now())
      on conflict (sandbox_id) do update set not_before = now(), last_error = excluded.last_error`);
  } catch (err) {
    logger.error(`[drives] REVOCATION: queueing the mount pass of ${sandboxId} failed:`, { error: failureText(err) });
  }
}

/**
 * A refused turn queues its box's mount pass (`dropPersonalFoldersOfReachedSession`):
 * due now when none is pending. A pending pass keeps its due time: the turn
 * is retried (the client, the delivery queue), and each retry must not undo
 * the backoff the drive worker set after a failed pass. Never throws.
 */
async function queuePassOfRefusedTurn(sessionId: string, why: string): Promise<void> {
  try {
    await db.execute(sql`
      insert into ${driveMountRevocations} (sandbox_id, last_error, not_before)
      select b.sandbox_id, ${why}, now() from kortix.session_sandboxes b where b.session_id = ${sessionId}
      on conflict (sandbox_id) do update set last_error = excluded.last_error`);
  } catch (err) {
    logger.error(`[drives] REVOCATION: queueing the mount pass of session ${sessionId} failed:`, { error: failureText(err) });
  }
}

/**
 * Before a turn reaches the session's box: a box whose guest may keep a folder
 * its record lost while it was stopped (`DRIVE_GUEST_STALE_KEY`) sweeps its
 * guest (`sweepStaleGuest`). A box with a pending revocation (a default-branch
 * move, `queueProjectFolderRecheck`; an access change whose pass runs now,
 * `followAccessChangeNow`; a pass that failed, did not end or lost its lease)
 * runs its mount pass, within `promptFollowBudgetMs` (`followWithinBudget`).
 * A turn below write waits for a pass that holds the box (it may raise the box
 * on a plan made before the level dropped) and is refused while one still
 * does. Then the turn is refused while the box holds more than the session
 * may use now (`boxAboveLevelOfNow`): the level is read at every turn of a box
 * whose record holds `/Project`. The record never holds less than the box (a
 * pass records a folder before its attach and drops one after its detach). A
 * box with none of these and no `/Project` costs one read. A failed read lets
 * the turn go on, and the drive worker retries the box.
 */
export async function followPendingMountPass(sessionId: string): Promise<void> {
  let box = await turnBox(sessionId).catch((err) => {
    logger.warn(`[drives] the box of session ${sessionId} could not be read before its turn; the drive worker retries it:`, { error: failureText(err) });
    return null;
  });
  if (!box) return;
  const stale = !!guestStaleMark(box.metadata);
  if (stale || box.pending) {
    if (stale) await sweepStaleGuest(box);
    if (box.pending) {
      try {
        await followWithinBudget(box.sandboxId);
      } catch (err) {
        logger.warn(`[drives] the pending mount pass of session ${sessionId} did not run before its turn; the drive worker retries it:`, { error: failureText(err) });
      }
    }
    // The sweep or the pass changed the box: the decision reads it as they left it.
    box = await turnBox(sessionId);
    if (!box) return;
  }
  // A pass on its way may raise the box past the level of now: it planned
  // before a change lowered the level. A turn below write waits for it, within
  // the budget (the follow runs a pass at the level of now after it), and is
  // refused while a pass still holds the box.
  if (box.passRunning && (await belowWriteNow(sessionId, box))) {
    try {
      await followWithinBudget(box.sandboxId);
    } catch (err) {
      logger.warn(`[drives] the mount pass of session ${sessionId} did not end before its turn; the drive worker retries it:`, { error: failureText(err) });
    }
    box = await turnBox(sessionId);
    if (!box) return;
    if (box.passRunning) throw new ProjectFolderStayed(sessionId);
  }
  if (await boxAboveLevelOfNow(sessionId, box)) throw new ProjectFolderStayed(sessionId);
}

/**
 * Is the session's `/Project` level of now below write: read, none, or a
 * level that cannot be read? A project whose folder is not live mounts no
 * `/Project`, so no pass can raise it there.
 */
async function belowWriteNow(sessionId: string, box: { accountId: string; projectId: string }): Promise<boolean> {
  const state = await projectDriveState(box.projectId);
  if (!projectFolderLive(state)) return false;
  try {
    const session = await sessionFacts(sessionId);
    // `path_access` on: below write unless `/Project` itself mounts read-write (a folder in it may be raised).
    if (session && state.pathAccess) return !(await projectSubtreeNow({ ...box, sessionId }, session, state)).some((p) => p.path === workspaceFolderOf(state).dir && !p.readOnly);
    const level = session ? ((await sessionProjectFolderLevels({ accountId: box.accountId, projectId: box.projectId, sessionId, session, pathAccess: false }))?.base ?? null) : null;
    return level !== 'write';
  } catch (err) {
    logger.warn(`[drives] the project folder level of session ${sessionId} could not be read before its turn; the turn waits for the box's pass:`, { error: failureText(err) });
    return true;
  }
}

/** The session's box for its turn: one read of the box row by its unique session, its session and its pending revocation. */
async function turnBox(sessionId: string) {
  const [box] = await db
    .select({
      sandboxId: sessionSandboxes.sandboxId,
      provider: sessionSandboxes.provider,
      externalId: sessionSandboxes.externalId,
      accountId: projectSessions.accountId,
      projectId: projectSessions.projectId,
      metadata: sessionSandboxes.metadata,
      oneTree: oneTreeStored,
      pending: sql<boolean>`exists (select 1 from ${driveMountRevocations} where ${driveMountRevocations.sandboxId} = ${qualifiedColumn(sessionSandboxes.sandboxId)})`,
      passRunning: mountLeaseLive,
    })
    .from(sessionSandboxes)
    .innerJoin(projectSessions, eq(projectSessions.sessionId, sessionSandboxes.sessionId))
    .where(eq(sessionSandboxes.sessionId, sessionId))
    .limit(1);
  return box ?? null;
}

/**
 * A box still holds more than its session may use now after the turn's
 * follow budget: `/Project` above its session's level of now (read-write
 * where the level is read, or at all where it is none), or a folder its
 * record lost while it was stopped. The turn is refused. The proxy answers
 * 502; the client retries the turn, and the drive worker brings the box in
 * line.
 */
export class ProjectFolderStayed extends Error {
  constructor(sessionId: string) {
    super(`the box of session ${sessionId} still holds a folder above the level of this turn; the turn waits for the box's mount pass`);
    this.name = 'ProjectFolderStayed';
  }
}

/**
 * Does the box hold more than its session may use now? Its guest may keep a
 * folder its record lost while it was stopped (`DRIVE_GUEST_STALE_KEY`), or
 * its record holds `/Project` above the session's level of now. A record is
 * written when a pass lands, so a pass still on its way reads as the old
 * level. With the project folder not live, any `/Project` is above. A level
 * that cannot be read counts as above: the turn is refused, not run.
 */
async function boxAboveLevelOfNow(sessionId: string, box: { accountId: string; projectId: string; metadata: unknown; oneTree: boolean }): Promise<boolean> {
  if (guestStaleMark(box.metadata)) return true;
  // Every recorded mount in `/Project`: with `path_access` on, a box may mount a folder shared with its agent and not `/Project` itself (AD98).
  if (!projectSubtreeRecords(box.metadata, box).length) return false;
  const state = await projectDriveState(box.projectId);
  const records = projectSubtreeRecords(box.metadata, state);
  if (!records.length) return false;
  if (!projectFolderLive(state)) return true;
  try {
    const session = await sessionFacts(sessionId);
    if (session && state.pathAccess) return heldAbove(records, await projectSubtreeNow({ ...box, sessionId }, session, state));
    const level = session ? ((await sessionProjectFolderLevels({ accountId: box.accountId, projectId: box.projectId, sessionId, session, pathAccess: false }))?.base ?? null) : null;
    return level === null || (level === 'read' && records.some((m) => !m.readOnly));
  } catch (err) {
    logger.warn(`[drives] the project folder level of session ${sessionId} could not be read before its turn; the turn is refused:`, { error: failureText(err) });
    return true;
  }
}

/**
 * Running sessions of the project pick up a sharing change at once, and
 * stopped ones never come back with more. Answers with how many sessions are
 * not in line yet: those are recorded, fenced at the API and retried by the
 * drive worker, so a caller is never told a revocation landed when it did not.
 */
export async function enforceProjectMounts(drive: DriveRow): Promise<number> {
  const progress: EnforceProgress = { total: 0, done: 0, failed: 0 };
  const run = enforceDriveMounts({ projectId: drive.projectId! }, { progress }).catch((err) => {
    logger.error('[drives] enforcing folder access failed:', { error: failureText(err) });
    return null;
  });
  const finished = await Promise.race([
    run.then(() => true),
    new Promise<false>((resolve) => setTimeout(() => resolve(false), ENFORCE_ANSWER_BUDGET_MS).unref?.()),
  ]);
  if (finished) return progress.failed;
  return progress.failed + Math.max(0, progress.total - progress.done) || 1;
}

/** Move a folder or file in storage, then the sharing on it. True when a grant moved. */
export async function moveFolderAndSharing(drive: DriveRow, from: string, to: string, missing: () => void): Promise<boolean> {
  await readDriveVolume(drive, (volume) => moveVolumeFile(volume, from, to), missing);
  return moveFolderGrants(drive, from, to);
}

/**
 * Move a folder or file and the sharing on it (a channel rename, a Space
 * folder). Running sessions pick up a moved share at once. `missing`
 * answers a drive with no storage yet. Returns the sessions not in line yet
 * (see {@link enforceProjectMounts}).
 */
export async function moveDriveFolder(drive: DriveRow, from: string, to: string, missing: () => void): Promise<number> {
  return (await moveFolderAndSharing(drive, from, to, missing)) ? enforceProjectMounts(drive) : 0;
}

// ─── The notes file agents read ────────────────────────────────────────────

/** Where a session's agent reads which folders it has and what needs attention. */
export const DRIVE_NOTES_PATH = '/drives/README.md';

/**
 * The session's folders for the box itself ({@link DRIVE_MOUNTS_FILE}), beside {@link DRIVE_NOTES_PATH}:
 * the daemon's workspace view (apps/kortix-sandbox-agent-server
 * services/workspace-view) lays them out like the workspace repository at
 * `/opt/kortix/workspace`. `hide`: the config names a `/Project` file never
 * shows at there, since config comes from the release alone.
 */
const DRIVE_MOUNTS_FILE_PATH = DRIVE_MOUNTS_FILE;

/** The body of {@link DRIVE_MOUNTS_FILE}. */
export function driveMountsFile(mounts: readonly RecordedDriveMount[], manifestPath: string | null): string {
  const body: DriveMountsFileBody = {
    version: 1,
    mounts: mounts.map((m) => ({ mount_path: m.mountPath, folder: m.subdir || '/', read_only: m.readOnly })),
    hide: [...new Set([...manifestNames(manifestPath), ...CONFIG_ROOT_FILES, ...CONFIG_FOLDERS])],
  };
  return JSON.stringify(body);
}

async function sessionManifestPath(sessionId: string): Promise<string | null> {
  const [row] = await db
    .select({ manifestPath: projectsView.manifestPath })
    .from(projectSessions)
    .innerJoin(projectsView, eq(projectsView.projectId, projectSessions.projectId))
    .where(eq(projectSessions.sessionId, sessionId))
    .limit(1);
  return row?.manifestPath ?? null;
}

/** The agent's own folder (`/Agents/<agent>` at /drives/agent, Bots `kortix_v2_ux`). */
function isAgentOwnMount(m: Pick<RecordedDriveMount, 'mountPath' | 'subdir'>): boolean {
  return m.mountPath === AGENT_MOUNT_PATH && isAgentFolder(m.subdir);
}

/** A folder the person gave this session from their own folder (`path_access`, AD24): mounted at /drives/me/<path>. */
function isOwnPickMount(m: Pick<RecordedDriveMount, 'mountPath' | 'role' | 'viaPerson'>): boolean {
  return m.role !== 'me' && m.viaPerson === true && m.mountPath.startsWith(`${DESKTOP_MOUNT_PATH}/`);
}

/** Workspace memory mounted on its own: `/Memory` of a workspace with one tree. */
function isWorkspaceMemoryMount(m: Pick<RecordedDriveMount, 'subdir'>, state: { oneTree?: boolean }): boolean {
  return state.oneTree === true && m.subdir === workspaceFolderOf(state).memory;
}

export function renderDriveNotes(
  mounts: SessionDriveView[],
  conflicts: Array<{ mountPath: string; path: string }>,
  skippedMessage?: string | null,
  spaceLines: readonly string[] = [],
  /**
   * `privateChannel`: a private channel's thread: every fact stays in the channel's folder, never a shared Drive or the user's folder.
   * `projectFolderUnmounted`: the project folder is live (drives/project-folder.ts) and this session does not mount it.
   * `oneTree`: `config_one_tree` is on: workspace memory is `/Memory`, and there is no project folder.
   */
  opts: { privateChannel?: boolean; projectFolderUnmounted?: boolean; oneTree?: boolean } = {},
): string {
  // A shared volume is live: no merge, so no conflict copy. Mounts of one session are all of the project's one drive.
  const live = mounts.some((m) => m.live);
  const lines = [
    '# Files in this session',
    '',
    live
      ? 'Folders of this workspace’s Files, shared live with the Kortix web app and every other session that mounts them.'
      : 'Folders of this workspace’s Files, synced both ways within seconds with the Kortix web app and every other session that mounts them.',
    'Files here outlive this sandbox. Generated by Kortix; do not edit.',
    '',
    '| Path | Folder | Access |',
    '| --- | --- | --- |',
    ...mounts.map(
      (m) =>
        `| ${m.mountPath} | ${m.subdir}${
          m.role === 'me'
            ? ' (the user’s own folder, their desktop)'
            : isOwnPickMount(m)
              ? ' (in the user’s own folder: only the user sees it)'
              : isWorkspaceMemoryMount(m, opts)
              ? ' (the workspace’s memory: everyone who may read the workspace’s files sees it)'
              : m.subdir === PROJECT_FOLDER_DIR
              ? ' (the workspace’s project folder: everyone who may read the workspace’s files sees it)'
              : pathWithinFolder(m.subdir, PROJECT_FOLDER_DIR)
                ? ' (a folder of the workspace’s project folder, mounted on its own at this level)'
              : isAgentOwnMount(m)
                ? ' (this agent’s own folder, shared by all its sessions: everyone who may use this agent reads it)'
                : ' (a shared Drive: everyone who may use this agent sees it)'
        } | ${m.readOnly ? 'read-only' : 'read-write'} |`,
    ),
    '',
  ];
  const project = mounts.find((m) => m.subdir === PROJECT_FOLDER_DIR);
  // With `path_access` on (AD98): the folders of `/Project` this session writes while it reads the rest.
  const inProject = project?.readOnly ? mounts.filter((m) => m !== project && !m.readOnly && pathWithinFolder(m.subdir, PROJECT_FOLDER_DIR)) : [];
  if (project) {
    lines.push(
      `${project.mountPath} is the workspace’s project folder: the workspace’s memory in ${PROJECT_FOLDER_MEMORY_DIR}/, app sources in ${PROJECT_FOLDER_APPS_DIR}/<name>/, and the workspace’s other files.`,
      ...(inProject.length
        ? [
            `It is read-only here. Write only in these folders of it, each at its own path: ${inProject.map((m) => `${m.subdir} at ${m.mountPath}`).join(', ')}. The same files show read-only under ${project.mountPath}.`,
          ]
        : []),
      '',
    );
  } else if (opts.projectFolderUnmounted) {
    lines.push(unmountedNoteOf(opts), '');
  }
  const memory = mounts.find((m) => isWorkspaceMemoryMount(m, opts));
  if (memory) {
    lines.push(
      `${memory.mountPath} is the workspace’s memory (${memory.subdir})${memory.readOnly ? ', read-only here' : ''}. The workspace’s other files, app sources in apps/<name>/ included, are its repository files, not a folder here.`,
      '',
    );
  }
  const agent = mounts.find(isAgentOwnMount);
  if (agent) {
    lines.push(
      `${agent.mountPath} is this agent’s own folder (${agent.subdir}): every session of this agent, and the work its chats start, read${agent.readOnly ? '' : ' and write'} the same files. Keep the agent’s lasting files and memory there.`,
      '',
    );
  }
  const me = mounts.find((m) => m.role === 'me');
  // With `path_access` on, a session may hold only parts of the user's folder: what they picked, and always their memory.
  const picks = me ? [] : mounts.filter(isOwnPickMount);
  // Where the user's memory folder is: in their folder, or the Memory pick a narrowed session always holds (`withOwnMemory`).
  const memoryHome = me ? me.mountPath : picks.some((m) => m.mountPath === `${DESKTOP_MOUNT_PATH}/${MEMORY_DIR_NAME}`) ? DESKTOP_MOUNT_PATH : null;
  if (me && opts.privateChannel) {
    lines.push(
      `${me.mountPath} is the user’s own folder (also at ~/Desktop), read-only in this thread: this thread is in a private channel.`,
      '',
    );
  } else if (picks.length && opts.privateChannel) {
    lines.push(
      `${DESKTOP_MOUNT_PATH} holds only what the user gave this session from their own folder, read-only in this thread: this thread is in a private channel.`,
      '',
    );
  } else if (me || picks.length) {
    const shared = mounts.find((m) => m.role !== 'me' && !isOwnPickMount(m) && m.subdir !== PROJECT_FOLDER_DIR && !isAgentOwnMount(m) && !isWorkspaceMemoryMount(m, opts));
    lines.push(
      me
        ? `${me.mountPath} is the user’s own folder (also at ~/Desktop): only the user sees it. Save files you make for the user there.`
        : `${DESKTOP_MOUNT_PATH} holds only what the user gave this session from their own folder: only the user sees it.`,
      ...(memoryHome ? [`Keep what you learn about the user in ${memoryHome}/${MEMORY_DIR_NAME}/ (load the kortix-user-memory skill).`] : []),
      ...(shared
        ? [
            'A shared Drive is seen by everyone who may use this agent. Put work there only when it is meant for them; never copy the user’s own files there unless the user asks.',
          ]
        : []),
      ...(agent
        ? [`${agent.mountPath} is read by everyone who may use this agent: never copy the user’s own files there unless the user asks.`]
        : []),
      '',
    );
  }
  lines.push(...spaceLines);
  lines.push(
    'A folder that is not listed here is not available to this session. A workspace admin can grant a folder to this agent in Files.',
    '',
    ...(live
      ? [
          'These folders are live: a write here reaches the Kortix web app and every other session that mounts the folder within seconds.',
          'There is nothing to save, sync or commit. When two writers change the same file, the last write wins: write a file whole, and re-read a file another writer may change before you edit it.',
          'The read, write and edit tools refuse to replace a change you have not read; a shell command (`>`, `sed -i`, a script) replaces it without a word. So change a shared file with those tools.',
          'Earlier versions stay for about 7 days, a shell command’s too: `kortix drive history <Drive path>`, then `kortix drive cat <Drive path> --at <id>`.',
        ]
      : [
          'When two writers change the same file at the same time, both versions are kept: the other one is saved beside it as',
          '"<name> (conflict <date> <time>)<ext>". Nothing is lost. Tell the user about a conflict copy you see; do not delete it on your own.',
        ]),
    '',
  );
  if (skippedMessage) {
    lines.push('## Folders that did not fit', '', `${skippedMessage} Tell the user if they ask for one of them.`, '');
  }
  if (conflicts.length) {
    lines.push('## Open conflicts', '', ...conflicts.map((c) => `- ${c.mountPath}${c.path}`), '');
  }
  return lines.join('\n');
}

/** The session's folders and the notes file that describes them. */
export async function sessionDriveNotes(sessionId: string): Promise<{ mounts: SessionDriveView[]; text: string }> {
  const mounts = await readSessionDriveMounts(sessionId);
  const ids = [...new Set(mounts.map((m) => m.driveId))];
  const open = ids.length
    ? await db
        .select({ driveId: driveConflicts.driveId, path: driveConflicts.path })
        .from(driveConflicts)
        .where(
          and(inArray(driveConflicts.driveId, ids), isNull(driveConflicts.resolvedAt), isNull(driveConflicts.dismissedAt)),
        )
        .limit(50)
    : [];
  const conflicts = open.flatMap((c) => {
    // The deepest mount that holds the copy names it.
    const m = mounts
      .filter((x) => x.driveId === c.driveId && pathWithinFolder(c.path, x.subdir || '/'))
      .sort((a, b) => (b.subdir ?? '').length - (a.subdir ?? '').length)[0];
    if (!m) return [];
    const rel = m.subdir && m.subdir !== '/' ? c.path.slice(m.subdir.length) : c.path;
    return [{ mountPath: m.mountPath, path: rel }];
  });
  const { message: skippedMessage } = await readSkippedSessionDrives(sessionId);
  const space = await sessionNotesSpace(sessionId);
  const privateChannel = space?.kind === 'channel' && space.visibility === 'private';
  const state = mounts.some((m) => m.subdir === PROJECT_FOLDER_DIR) ? null : await sessionDriveState(sessionId);
  const projectFolderUnmounted = !!state && projectFolderLive(state) && !mounts.some((m) => m.subdir === workspaceFolderOf(state).dir);
  return {
    mounts,
    text: renderDriveNotes(mounts, conflicts, skippedMessage, space ? spaceNotesLines(space, mounts) : [], { privateChannel, projectFolderUnmounted, ...(state?.oneTree ? { oneTree: true } : {}) }),
  };
}

/** The drive facts of the session's project: one read of its project row, asked only for a session that does not mount `/Project`. */
async function sessionDriveState(sessionId: string): Promise<ProjectDriveState | null> {
  const [row] = await db
    .select({ metadata: projectsView.metadata })
    .from(projectSessions)
    .innerJoin(projectsView, eq(projectsView.projectId, projectSessions.projectId))
    .where(eq(projectSessions.sessionId, sessionId))
    .limit(1);
  return row ? driveStateOf(row.metadata) : null;
}

/** The channel or DM a session is a thread of (a channel with its newest pinned links), with `chat` on; else null. */
async function sessionNotesSpace(
  sessionId: string,
): Promise<{ kind: 'channel' | 'dm'; name: string; links: SpaceNotesLink[]; visibility: 'public' | 'private'; spaceId: string } | null> {
  const [row] = await db
    .select({
      projectId: projectSessions.projectId,
      spaceId: projectSpaces.spaceId,
      kind: projectSpaces.kind,
      visibility: projectSpaces.visibility,
      slug: projectSpaces.slug,
      agent: projectSpaces.dmAgentName,
    })
    .from(projectSessions)
    .innerJoin(projectSpaces, eq(projectSpaces.spaceId, projectSessions.spaceId))
    .where(eq(projectSessions.sessionId, sessionId))
    .limit(1);
  const name = row?.kind === 'channel' ? row.slug : row?.agent;
  if (!row || !name || !(await projectFeatureFlagEnabled(row.projectId, 'chat'))) return null;
  const links =
    row.kind === 'channel'
      ? await db
          .select({ url: projectSpaceLinks.url, title: projectSpaceLinks.title })
          .from(projectSpaceLinks)
          // Only pinned links reach the agents; a link shared in a thread waits for a member to pin it.
          .where(and(eq(projectSpaceLinks.spaceId, row.spaceId), eq(projectSpaceLinks.pinned, true)))
          .orderBy(desc(sql`coalesce(${projectSpaceLinks.pinnedAt}, ${projectSpaceLinks.createdAt})`))
          .limit(SPACE_NOTES_LINKS)
      : [];
  return { kind: row.kind, name, links, visibility: row.visibility, spaceId: row.spaceId };
}

/**
 * Rewrite the session's notes file; best effort. Also links the runtime
 * user's ~/Desktop to their folder and makes its Memory folder.
 */
export async function refreshDriveNotes(sessionId: string): Promise<void> {
  try {
    const box = await liveSandbox(sessionId);
    if (!box) return;
    const { mounts, text } = await sessionDriveNotes(sessionId);
    const body = Buffer.from(text).toString('base64');
    const list = Buffer.from(driveMountsFile(mounts, await sessionManifestPath(sessionId))).toString('base64');
    // Writable mounts belong to the runtime user. The image's drive-owner
    // helper keeps them so; this one-shot pass covers images built before it.
    const writable = mounts.filter((m) => !m.readOnly).map((m) => `'${m.mountPath.replace(/'/g, '')}'`);
    const ownership = writable.length
      ? `id kortix >/dev/null 2>&1 && for m in ${writable.join(' ')}; do find "$m" -xdev \\( ! -user kortix -o ! -group kortix \\) ! -path "$m/lost+found*" -print0 2>/dev/null | xargs -0 -r chown -h kortix:kortix; done; `
      : '';
    const me = mounts.find((m) => m.role === 'me' && !m.readOnly);
    const desktop = me
      ? `mkdir -p '${me.mountPath}/${MEMORY_DIR_NAME}' && (id kortix >/dev/null 2>&1 && chown kortix:kortix '${me.mountPath}/${MEMORY_DIR_NAME}' || true); ` +
        `h=$(getent passwd kortix | cut -d: -f6); if [ -n "$h" ] && { [ ! -e "$h/Desktop" ] || [ -L "$h/Desktop" ]; }; then ln -sfn '${DESKTOP_MOUNT_PATH}' "$h/Desktop"; chown -h kortix:kortix "$h/Desktop" 2>/dev/null || true; fi; `
      : '';
    // The empty folder a detached `/Project` leaves reads like an empty workspace. `rmdir` takes neither a folder with a file nor a mount.
    const project = `${DRIVES_ROOT}/project`;
    const leftover = mounts.some((m) => m.mountPath === project) ? '' : `rmdir '${project}' 2>/dev/null; `;
    await execInSandbox(
      box.externalId,
      `${leftover}${ownership}${desktop}mkdir -p /drives && echo ${body} | base64 -d > ${DRIVE_NOTES_PATH}.tmp && chmod 0644 ${DRIVE_NOTES_PATH}.tmp && mv ${DRIVE_NOTES_PATH}.tmp ${DRIVE_NOTES_PATH}` +
        ` && echo ${list} | base64 -d > ${DRIVE_MOUNTS_FILE_PATH}.tmp && chmod 0644 ${DRIVE_MOUNTS_FILE_PATH}.tmp && mv ${DRIVE_MOUNTS_FILE_PATH}.tmp ${DRIVE_MOUNTS_FILE_PATH}`,
      60_000,
    );
  } catch (err) {
    logger.warn(`[drives] notes for session ${sessionId} not written:`, { error: failureText(err) });
  }
}

/**
 * The drive is going away: take it out of every session sandbox that mounts
 * it, running or stopped, so nothing holds its volume.
 */
export async function detachDriveEverywhere(driveId: string): Promise<void> {
  const rows = await db
    .select({ sandboxId: sessionSandboxes.sandboxId, sessionId: sessionSandboxes.sessionId, provider: sessionSandboxes.provider, externalId: sessionSandboxes.externalId, metadata: sessionSandboxes.metadata })
    .from(sessionSandboxes)
    .where(sql`${sessionSandboxes.metadata} -> ${DRIVE_MOUNTS_METADATA_KEY} @> ${JSON.stringify([{ driveId }])}::jsonb`);
  for (const row of rows) {
    const mounts = recordedDriveMounts(row.metadata);
    if (row.provider === 'platinum' && row.externalId) {
      for (const m of mounts.filter((x) => x.driveId === driveId)) {
        await detachSandboxVolume(row.externalId, m.mountPath).catch((err) =>
          logger.warn(`[drives] detaching ${m.mountPath} from ${row.externalId} failed:`, { error: failureText(err) }),
        );
      }
    }
    await writeRecordedMounts(row.sandboxId, mounts.filter((m) => m.driveId !== driveId));
    void refreshDriveNotes(row.sessionId);
  }
}

const ENFORCE_CONCURRENCY = 4;

/**
 * Folder access changed (a grant added, removed or changed, a member removed
 * or demoted): bring every session sandbox that mounts the drive, or of the
 * account, in line with what its session may use now:
 *
 * - a running sandbox loses a folder, gets it remounted read-only, or gains it,
 *   through Platinum hot detach/attach;
 * - a stopped sandbox has any mount it may no longer have ended, so it never
 *   comes back with more access;
 * - every later sandbox mounts the plan, which reads the grants.
 *
 * Never throws; failures are logged loudly and counted, and the next resume reconciles again.
 */
export async function enforceDriveMounts(
  scope: { driveIds: string[] } | { accountId: string } | { projectId: string } | { sandboxIds: string[] },
  opts: {
    progress?: EnforceProgress;
    /** Epoch ms: a box whose lease another pass still holds then is recorded as pending (`queueMountPass`), not waited for. */
    until?: number;
  } = {},
): Promise<{ sessions: number; failed: number }> {
  let rows: Array<{
    sandboxId: string;
    sessionId: string;
    provider: string;
    externalId: string | null;
    status: string;
    metadata: unknown;
    accountId: string;
    projectId: string;
    createdBy: string | null;
    agentName: string;
  }>;
  try {
    const where =
      'sandboxIds' in scope
        ? scope.sandboxIds.length
          ? inArray(sessionSandboxes.sandboxId, scope.sandboxIds)
          : sql`false`
        : 'driveIds' in scope
        ? scope.driveIds.length
          ? or(
              ...scope.driveIds.map(
                (driveId) =>
                  sql`${sessionSandboxes.metadata} -> ${DRIVE_MOUNTS_METADATA_KEY} @> ${JSON.stringify([{ driveId }])}::jsonb`,
              ),
            )
          : sql`false`
        : 'projectId' in scope
          ? and(
              eq(projectSessions.projectId, scope.projectId),
              or(
                eq(sessionSandboxes.status, 'active'),
                sql`jsonb_array_length(coalesce(${sessionSandboxes.metadata} -> ${DRIVE_MOUNTS_METADATA_KEY}, '[]'::jsonb)) > 0`,
              ),
            )
          : and(
              eq(projectSessions.accountId, scope.accountId),
              sql`jsonb_array_length(coalesce(${sessionSandboxes.metadata} -> ${DRIVE_MOUNTS_METADATA_KEY}, '[]'::jsonb)) > 0`,
            );
    rows = await db
      .select({
        sandboxId: sessionSandboxes.sandboxId,
        sessionId: sessionSandboxes.sessionId,
        provider: sessionSandboxes.provider,
        externalId: sessionSandboxes.externalId,
        status: sessionSandboxes.status,
        metadata: sessionSandboxes.metadata,
        accountId: projectSessions.accountId,
        projectId: projectSessions.projectId,
        createdBy: projectSessions.createdBy,
        agentName: projectSessions.agentName,
      })
      .from(sessionSandboxes)
      .innerJoin(projectSessions, eq(projectSessions.sessionId, sessionSandboxes.sessionId))
      .where(where);
  } catch (err) {
    logger.error('[drives] finding the sessions to bring in line with folder access failed:', { error: failureText(err) });
    if (opts.progress) opts.progress.failed++;
    return { sessions: 0, failed: 1 };
  }
  if (opts.progress) opts.progress.total = rows.length;
  let failed = 0;
  // A row is either brought in line (the pending revocation its pass found, if
  // any, cleared) or recorded as pending: fenced at the API and retried by the
  // drive worker. Both happen under the box's mount lease, from the box as the
  // lease reads it, so the newest pass decides the box and its revocation.
  // Each row counts its own failures: the rows run side by side.
  const one = async (row: (typeof rows)[number]): Promise<void> => {
    let rowFailures = 0;
    /** Why the box is not in line; null when it is. */
    let failure: unknown = null;
    const settle = (seen?: string | null) =>
      (rowFailures > 0 ? recordFailedPass(row.sandboxId, row.sessionId, failure) : clearMountRevocation(row.sandboxId, seen)).catch((err) =>
        logger.error(`[drives] REVOCATION: recording the state of ${row.sandboxId} failed:`, { error: failureText(err), ...(failure ? { pass: failureText(failure) } : {}) }),
      );
    try {
      const leased = await withMountLease(
        row.sandboxId,
        async (box) => {
          try {
            await bringInLine({ ...row, ...box });
            await clearRevocationSince(row.sandboxId, box.metadata);
          } catch (err) {
            // `withMountLease` queues the box again itself.
            if (err instanceof MountLeaseLost) throw err;
            failure = err;
            rowFailures += err instanceof FolderStayedInBox ? err.stayed.length : 1;
            if (err instanceof FolderStayedInBox) await boundRevocation({ ...row, ...box }, err);
          }
          await settle(box.pendingSince);
        },
        opts.until,
      );
      // Another pass still holds the box at the deadline: the caller records it for the drive worker and logs it.
      if (leased === 'late') rowFailures++;
    } catch (err) {
      // The lease could not be read or taken: the box is not known to be in line.
      rowFailures++;
      if (!(err instanceof MountLeaseLost)) {
        failure = err;
        await settle();
      }
    }
    failed += rowFailures;
    if (opts.progress) {
      opts.progress.done++;
      if (rowFailures > 0) opts.progress.failed++;
    }
  };
  /** Brings one box in line, or throws why it is not. */
  const bringInLine = async (row: (typeof rows)[number]): Promise<void> => {
    if (!sessionDriveMountEnabled()) return;
    const base = {
      accountId: row.accountId,
      projectId: row.projectId,
      sessionId: row.sessionId,
      bootingUserId: row.createdBy,
      agentName: row.agentName,
    };
    const live =
      row.status === 'active' && ((row.provider === 'platinum' && !!row.externalId) || isDriveSyncBox(row));
    if (live) {
      const drive = await ensureProjectDrive(row.accountId, row.projectId);
      await applyDriveToRunningSandbox({ ...base, driveId: drive.driveId });
      return;
    }
    const mounts = recordedDriveMounts(row.metadata);
    if (!mounts.length) return;
    const plan = await planSessionDrives({ ...base, slots: await driveSlotsFor(row, false) });
    const stayed: Array<{ folder: string; err: unknown }> = [];
    let kept = mounts;
    for (const m of mounts) {
      const still = plan.mounts.some((w) => (w.path === m.subdir) && (m.readOnly || !w.readOnly));
      if (still) continue;
      if (row.provider === 'platinum' && row.externalId) {
        try {
          await passDetachSettled(row.externalId, m.mountPath);
        } catch (err) {
          if (err instanceof MountLeaseLost) throw err;
          stayed.push({ folder: subdirOf(m.subdir), err });
          continue;
        }
      }
      kept = kept.filter((k) => k !== m);
    }
    // A Platinum box that resumes from memory keeps the mounts its guest had:
    // the folder it lost here leaves its guest at its wake (`sweepGuestMountsAtWake`).
    if (kept.length !== mounts.length) await writeRecordedMounts(row.sandboxId, kept, { guestStale: row.provider === 'platinum' });
    if (stayed.length) throw new FolderStayedInBox(stayed);
  };
  const queue = [...rows];
  await Promise.all(
    Array.from({ length: Math.min(ENFORCE_CONCURRENCY, queue.length) }, async () => {
      for (let row = queue.shift(); row; row = queue.shift()) await one(row);
    }),
  );
  return { sessions: rows.length, failed };
}

/** Live progress of one {@link enforceDriveMounts} pass, for a caller that answers before it ends. */
export interface EnforceProgress {
  total: number;
  done: number;
  failed: number;
}

const REVOCATION_RETRY_MS = 15_000;
const REVOCATION_MAX_BACKOFF_MS = 10 * 60_000;

/** A revocation that has not landed is tried again at least this often. */
const REVOCATION_MAX_WAIT_MS = 60_000;
/** A running box that still holds a folder its session lost, this long after the first failed try, stops. */
const REVOCATION_STOP_AFTER_MS = 5 * 60_000;
/** Box metadata: when a pass first failed to take a lost folder out (epoch ms). */
const REVOCATION_SINCE_KEY = 'driveRevocationSince';

/** Record that this sandbox is not in line with what its session may use now. Answers how many retries it had before. */
async function recordMountRevocation(sandboxId: string, error: string, maxWaitMs = REVOCATION_MAX_BACKOFF_MS): Promise<number> {
  const [row] = await db
    .insert(driveMountRevocations)
    .values({ sandboxId, lastError: error.slice(0, 500), notBefore: new Date(Date.now() + REVOCATION_RETRY_MS) })
    .onConflictDoUpdate({
      target: driveMountRevocations.sandboxId,
      set: {
        attempts: sql`${driveMountRevocations.attempts} + 1`,
        lastError: error.slice(0, 500),
        notBefore: sql`now() + least(${maxWaitMs}::int, ${REVOCATION_RETRY_MS}::int * power(2, least(${driveMountRevocations.attempts}, 10))::int) * interval '1 millisecond'`,
      },
    })
    .returning({ attempts: driveMountRevocations.attempts });
  return row?.attempts ?? 0;
}

/** A folder still not attached after this many retries (about 15 min of backoff) is no longer a box that settles. */
const ATTACH_WARN_ATTEMPTS = 6;
/** A failed pass that settles does so within the first retries (about 45 s). */
const PASS_ERROR_ATTEMPTS = 2;

/**
 * A mount pass failed: the box is recorded for the drive worker, and the line
 * says which of the two it is.
 *
 * - A folder the session may use is not attached yet (`FolderNotAttachedYet`):
 *   the box holds nothing it should not, and the worker keeps trying. Info,
 *   then warn once it does not settle.
 * - `REVOCATION`: the box holds a folder its session lost, or the pass failed
 *   before it knew. Fenced at the API until it lands, tried again at least
 *   every `REVOCATION_MAX_WAIT_MS`. Warn, then error once it does not settle.
 */
async function recordFailedPass(sandboxId: string, sessionId: string, failure: unknown): Promise<void> {
  const error = failureText(failure);
  if (failure instanceof FolderNotAttachedYet) {
    const attempts = await recordMountRevocation(sandboxId, `attach: ${error}`);
    logger[attempts >= ATTACH_WARN_ATTEMPTS ? 'warn' : 'info'](`[drives] session ${sessionId}: folders not attached yet; retried by the drive worker:`, { error, attempts });
    return;
  }
  const lost = failure instanceof FolderStayedInBox;
  const attempts = await recordMountRevocation(sandboxId, `${lost ? 'revocation' : 'pass'}: ${error}`, REVOCATION_MAX_WAIT_MS);
  logger[attempts >= PASS_ERROR_ATTEMPTS ? 'error' : 'warn'](
    lost
      ? `[drives] REVOCATION: session ${sessionId} lost folders its box still holds; fenced at the API and retried by the drive worker:`
      : `[drives] REVOCATION: the folders of session ${sessionId} could not be checked; fenced at the API and retried by the drive worker:`,
    { error, attempts },
  );
}

/**
 * Bounds how long a running box may hold a folder its session lost: the first
 * failed pass notes the time, and a pass that still fails after
 * `REVOCATION_STOP_AFTER_MS` stops the box without its memory. A stopped box
 * reads nothing; the next pass ends its mount, and it wakes with the plan.
 */
async function boundRevocation(
  box: { sandboxId: string; sessionId: string; provider: string; externalId: string | null; status: string; metadata: unknown },
  failure: FolderStayedInBox,
): Promise<void> {
  if (box.status !== 'active' || box.provider !== 'platinum' || !box.externalId) return;
  try {
    const since = Number((box.metadata as Record<string, unknown> | null)?.[REVOCATION_SINCE_KEY]);
    if (!since) return await writeBoxMetadata(box.sandboxId, { [REVOCATION_SINCE_KEY]: Date.now() });
    if (Date.now() - since < REVOCATION_STOP_AFTER_MS) return;
    logger.warn(`[drives] REVOCATION: stopping the box of session ${box.sessionId}: a folder it lost did not leave it`, { error: failure.message });
    const { stopBoxHoldingLostFolder } = await import('../projects/surface');
    await stopBoxHoldingLostFolder({ sandboxId: box.sandboxId, sessionId: box.sessionId, provider: box.provider as 'platinum', externalId: box.externalId });
  } catch (err) {
    // The revocation stays pending, so the next pass tries again.
    logger.error(`[drives] REVOCATION: bounding the revocation of session ${box.sessionId} failed:`, { error: failureText(err) });
  }
}

/** The box is in line: its lost folders left. */
async function clearRevocationSince(sandboxId: string, metadata: unknown): Promise<void> {
  if ((metadata as Record<string, unknown> | null)?.[REVOCATION_SINCE_KEY] === undefined) return;
  await db
    .update(sessionSandboxes)
    .set({ metadata: sql`${sessionSandboxes.metadata} - ${REVOCATION_SINCE_KEY}::text` })
    .where(eq(sessionSandboxes.sandboxId, sandboxId));
}

/**
 * A box booted without folders storage refused at its create (reason
 * `unavailable`): the drive worker attaches them to the running box, with
 * backoff, until they land.
 */
export async function queueDriveAttach(sandboxId: string, why: string): Promise<void> {
  await recordMountRevocation(sandboxId, `attach: ${why}`);
}

/**
 * The box is in line: its pending revocation goes. A pass names the request
 * its lease found (`seen`: the revocation's `not_before`, null for none) and
 * clears that request only. A request recorded or renewed after the pass took
 * the lease (a default-branch move, an attach refused at boot) came after the
 * pass read the level, so it stays for the drive worker. Without `seen`
 * (a box that is gone), the row goes.
 */
async function clearMountRevocation(sandboxId: string, seen?: string | null): Promise<void> {
  if (seen === null) return;
  await db
    .delete(driveMountRevocations)
    .where(and(eq(driveMountRevocations.sandboxId, sandboxId), seen === undefined ? undefined : sql`${driveMountRevocations.notBefore} = ${seen}::timestamptz`));
}

/** True while this sandbox has a revocation that has not reached its mounts. */
export async function mountRevocationPending(sandboxId: string): Promise<boolean> {
  const [row] = await db
    .select({ sandboxId: driveMountRevocations.sandboxId })
    .from(driveMountRevocations)
    .where(eq(driveMountRevocations.sandboxId, sandboxId))
    .limit(1);
  return !!row;
}

/**
 * Run the due revocation retries: each sandbox is brought in line again, and
 * stays recorded (with backoff) until that lands. Scheduler leader only.
 */
export async function retryMountRevocations(limit = 20): Promise<{ retried: number; failed: number }> {
  const due = await db
    .select({ sandboxId: driveMountRevocations.sandboxId })
    .from(driveMountRevocations)
    .where(lte(driveMountRevocations.notBefore, new Date()))
    .orderBy(asc(driveMountRevocations.notBefore))
    .limit(limit);
  if (!due.length) return { retried: 0, failed: 0 };
  const sandboxIds = due.map((d) => d.sandboxId);
  const result = await enforceDriveMounts({ sandboxIds });
  // A sandbox with nothing left to enforce (no mounts, gone) is in line.
  if (result.sessions < sandboxIds.length) {
    const rows = await db
      .select({ sandboxId: sessionSandboxes.sandboxId })
      .from(sessionSandboxes)
      .where(inArray(sessionSandboxes.sandboxId, sandboxIds));
    const present = new Set(rows.map((r) => r.sandboxId));
    for (const id of sandboxIds) if (!present.has(id)) await clearMountRevocation(id);
  }
  return { retried: sandboxIds.length, failed: result.failed };
}

/**
 * The recorded mounts the sync routes may honor for this sandbox. Normally
 * what it mounted; while a revocation is pending, only what the session may
 * still use now (and read-only where it lost write), so a detach that has not
 * landed yet grants nothing through the API.
 */
export async function authorizedSyncMounts(row: {
  sandboxId: string;
  sessionId: string;
  accountId: string;
  projectId: string;
  metadata: unknown;
}): Promise<RecordedDriveMount[]> {
  const mounts = recordedDriveMounts(row.metadata);
  if (!mounts.length || !(await mountRevocationPending(row.sandboxId))) return mounts;
  const [session] = await db
    .select({ createdBy: projectSessions.createdBy, agentName: projectSessions.agentName })
    .from(projectSessions)
    .where(eq(projectSessions.sessionId, row.sessionId))
    .limit(1);
  if (!session) return [];
  const plan = await planSessionDrives({
    accountId: row.accountId,
    projectId: row.projectId,
    sessionId: row.sessionId,
    bootingUserId: session.createdBy,
    agentName: session.agentName,
    slots: Number.MAX_SAFE_INTEGER,
  });
  const out: RecordedDriveMount[] = [];
  for (const m of mounts) {
    const still = plan.mounts.filter((w) => w.path === (m.subdir ?? '/'));
    if (!still.length) continue;
    out.push(m.readOnly || still.some((w) => !w.readOnly) ? m : { ...m, readOnly: true });
  }
  return out;
}

/**
 * The picked single files the sync routes may honor for this box
 * (drives/own-files.ts), checked live on every call: only while the session is
 * still its person's own private session, the person is still in the account,
 * `path_access` is still on, and the session's file scope still names the
 * file. Null: none.
 */
export async function authorizedDriveCopies(row: { sessionId: string; accountId: string; projectId: string; metadata: unknown }): Promise<RecordedDriveCopies | null> {
  const copies = recordedDriveCopies(row.metadata);
  if (!copies) return null;
  const session = await sessionFacts(row.sessionId);
  if (!session || session.projectId !== row.projectId || !isPersonalSession(session, session.createdBy)) return null;
  if (!(await inAccount(session.createdBy!, row.accountId)) || !(await projectDriveState(row.projectId)).pathAccess) return null;
  const scope = sessionFileScope(session.metadata);
  if (!scope) return null;
  const files = copies.files.filter((f) => scope.some((p) => pathWithinFolder(`/${f}`, `/${p}`)));
  return files.length ? { ...copies, files } : null;
}

/** A folder that reached the box through its session's person: their own folder, or a share with them. */
function isPersonalMount(m: RecordedDriveMount): boolean {
  return m.role === 'me' || !!m.viaPerson;
}

/**
 * Under the box's mount lease: its person's folders leave the box and its
 * record. False when one is still attached. A synced box (off Platinum,
 * drives/sync.ts `isDriveSyncBox`) holds its own copy of each folder its
 * record names, and its daemon keeps a copy with unsent changes aside when
 * the folder leaves the record. Nothing confirms that the copy left the box,
 * so a synced box that records one of its person's folders is always still
 * attached. On Platinum a detach that answers 404 does not show that the
 * folder left the guest: a box resumed from memory keeps the mounts its kernel
 * had. So a running box also unmounts each folder in its guest. A box that is
 * not running cannot be asked: its record marks the guest stale, and the
 * folders leave the guest at its wake, before it is active
 * (`sweepGuestMountsAtWake`), or at its next pass.
 */
async function detachPersonalMounts(sessionId: string, sandboxId: string, box: LeasedBox): Promise<boolean> {
  const mounts = recordedDriveMounts(box.metadata);
  const personal = mounts.filter(isPersonalMount);
  // The person's picked single files are copies in the box: Kortix cannot take them back out, so the share waits (drives/own-files.ts).
  if (recordedDriveCopies(box.metadata)) {
    logger.info(`[drives] session ${sessionId} holds copies of files its person picked; they stay, and the session stays private`);
    return false;
  }
  if (personal.length === 0) return true;
  if (isDriveSyncBox(box)) {
    logger.info(`[drives] session ${sessionId} syncs its person's folders into its box, which cannot confirm it dropped its copy; they stay`);
    return false;
  }
  const platinum = box.provider === 'platinum' && !!box.externalId;
  const running = box.status === 'active';
  if (platinum) {
    try {
      for (const m of personal) {
        await passDetach(box.externalId!, m.mountPath);
        if (running) await passUnmountInGuest(box.externalId!, m.mountPath);
      }
    } catch (err) {
      if (err instanceof MountLeaseLost) throw err;
      logger.warn(`[drives] detaching personal folders from session ${sessionId} failed:`, { error: failureText(err) });
      return false;
    }
  }
  await writeRecordedMounts(sandboxId, mounts.filter((m) => !personal.includes(m)), { guestStale: platinum && !running });
  void refreshDriveNotes(sessionId);
  return true;
}

export type { ReachScope } from './session-reach';

/** Rolls back a write that left a box with a person's folders in a session that is no longer that person's own. */
const KEEPS_PERSONAL_FOLDERS = Symbol('keeps-personal-folders');
/** Rolls back a write whose sessions go on past `STARTER_DEPTH` down: not all of them can be marked and looked at. */
const SCOPE_TOO_DEEP = Symbol('scope-too-deep');

/**
 * Why `widenSessionReach` wrote nothing: a person's folder stayed in a box
 * (`personal_drive_detach_failed`), or the sessions of the write go on past
 * `STARTER_DEPTH` starters down (`session_chain_too_deep`).
 */
export type WidenReachRefusal = 'personal_drive_detach_failed' | 'session_chain_too_deep';

/**
 * A write that lets more people reach sessions: a session's sharing, its
 * filing into a Space, a Space's sharing. A session that is no longer its
 * person's own (`isPersonalSession`) keeps none of that person's folders in
 * its box. One transaction takes the project's reach lock
 * (`SESSION_REACH_LOCK`), runs `write`, then reads the boxes of the sessions
 * in `scope` as the write left them. When a session that is no longer its
 * person's own has a box that records one of those folders, or that a mount
 * pass changes at this moment, the transaction rolls back: each such box loses
 * the folders under its mount lease (`detachPersonalMounts`), and the write
 * runs again. Each session in `scope` that another person reaches before or
 * after the write carries the mark (`markReachedSessions`) from this write on,
 * even after the reach ends. A write whose sessions go on past
 * `STARTER_DEPTH` down is not made: `session_chain_too_deep`. A pass that adds a folder to a box reads its session after that
 * lock (`sessionFacts`): a pass that took its box after the look reads the
 * write. Two such writes in one project run one after the other, so each one
 * reads the other's result (a Space shared while a session is filed into it).
 * Each try waits for the passes it found, and it tries again for up to
 * `WIDEN_REACH_TRY_MS`. `personal_drive_detach_failed` when a folder stays in
 * a box, or when a box is still under a pass then: nothing is written. With no such box: the lock,
 * the write and one read, no provider call. Call it outside a transaction: it
 * waits for leases between its tries.
 */
export async function widenSessionReach<T>(scope: ReachScope, write: () => Promise<T>): Promise<{ value: T } | { refused: WidenReachRefusal }> {
  const projectId = sql`${scope.projectId}::uuid::text`;
  const deadline = Date.now() + WIDEN_REACH_TRY_MS;
  do {
    let keeping: ReachBox[] = [];
    try {
      return await withDbTransaction(async () => {
        await db.execute(sql`select pg_advisory_xact_lock(${sessionReachLockKey(projectId)})`);
        // Before the write too: a write that narrows the reach (a session moved
        // out of a Space, a Space made private or losing a member) leaves the
        // mark on every session another person reached until now.
        await markReachedSessions(db, sql`select session_id from reached`, reachScopeCte(scope));
        const value = await write();
        if (await scopeGoesTooDeep(scope)) throw SCOPE_TOO_DEEP;
        // Every session the write lets another person reach carries the mark from now on, after the write too.
        await markReachedSessions(db, sql`select session_id from reached`, reachScopeCte(scope));
        keeping = await boxesKeepingPersonalFolders(scope);
        if (keeping.length) throw KEEPS_PERSONAL_FOLDERS;
        return { value };
      });
    } catch (err) {
      if (err === SCOPE_TOO_DEEP) return { refused: 'session_chain_too_deep' };
      if (err !== KEEPS_PERSONAL_FOLDERS) throw err;
    }
    for (const box of keeping) {
      let detached = true;
      try {
        await withMountLease(box.sandboxId, async (leased) => {
          detached = await detachPersonalMounts(box.sessionId, box.sandboxId, leased);
        });
      } catch (err) {
        // Another pass took the box over: the next try reads the box again.
        if (!(err instanceof MountLeaseLost)) throw err;
      }
      if (!detached) return { refused: 'personal_drive_detach_failed' };
    }
  } while (Date.now() < deadline);
  return { refused: 'personal_drive_detach_failed' };
}

/**
 * How long `widenSessionReach` tries again while a box it reaches is under a
 * mount pass: longer than a pass takes. A lease whose holder died holds the
 * box for up to `MOUNT_LEASE_TTL_MS`, longer than this: a share that meets one
 * is refused, and a later try finds the box free.
 */
const WIDEN_REACH_TRY_MS = 30_000;

type ReachBox = { sandboxId: string; sessionId: string };

/** A session of `scope` at `STARTER_DEPTH` started another session: the walk down did not reach the end. */
async function scopeGoesTooDeep(scope: ReachScope): Promise<boolean> {
  const rows = (await db.execute(sql`
    ${reachScopeCte(scope)}
    select exists (
      select 1 from reached t
        join kortix.project_sessions c on c.project_id = ${scope.projectId}::uuid and ${sql.raw(STARTER_OF('c'))} = t.session_id
       where t.depth = ${STARTER_DEPTH}) as "tooDeep"`)) as unknown as Array<{ tooDeep: boolean }>;
  return rows[0]?.tooDeep === true;
}

/**
 * In `widenSessionReach`'s transaction, after its write: the boxes of the
 * sessions in `scope` that are no longer their person's own and that record
 * one of that person's folders, or that a mount pass changes now (it may be
 * recording one).
 */
async function boxesKeepingPersonalFolders(scope: ReachScope): Promise<ReachBox[]> {
  const rows = (await db.execute(sql`
    ${reachScopeCte(scope)}
    select ${SESSION_FACT_COLUMNS}, ${REACHED_BY_OTHERS} as "reachedByOthers", s.session_id as "sessionId",
           b.sandbox_id as "sandboxId", b.metadata as "boxMetadata", ${leaseLiveIn(sql.raw('b.metadata'))} as "passRunning"
      from kortix.project_sessions s
      left join kortix.session_sandboxes b on b.session_id = s.session_id
     where s.session_id in (select session_id from reached)`)) as unknown as Array<SessionFacts & { sessionId: string; sandboxId: string | null; boxMetadata: unknown; passRunning: boolean }>;
  return rows
    .filter((r) => r.sandboxId !== null && !isPersonalSession(r, r.createdBy) && (r.passRunning || recordedDriveMounts(r.boxMetadata).some(isPersonalMount) || !!recordedDriveCopies(r.boxMetadata)))
    .map((r) => ({ sandboxId: r.sandboxId!, sessionId: r.sessionId }));
}

/**
 * Before a private session is shared: every folder that reached its box, or
 * the box of a session it started at any depth, through that session's person
 * (their own folder, shares with them) leaves the box, then `share` writes the
 * sharing (`widenSessionReach`). The refusal when one is still attached or the
 * chain is too deep: the share is not written, and the session stays private.
 * Null when the share is written. Once shared, the session and
 * the sessions it started are no longer personal (`REACHED_BY_OTHERS`: whoever
 * prompts the session prompts its agent, which prompts the sessions it
 * started), and their next boxes mount none of them, even after the share is
 * withdrawn: each of them carries the mark (./session-reach.ts).
 */
export async function detachPersonalDrives(projectId: string, sessionId: string, share: () => Promise<void>): Promise<WidenReachRefusal | null> {
  const reached = await widenSessionReach({ sessionAndStarted: sessionId, projectId }, share);
  return 'refused' in reached ? reached.refused : null;
}

/**
 * A turn of another person, or of no person, runs in the session
 * (projects/lib/on-behalf-of.ts `bindSessionTurnIdentity`,
 * `markSessionReachedByTurn`), or any turn of a session that carries the
 * reach mark: when its box records a folder of its creator or copies of files
 * they picked (copies never leave a box: the turn is refused), or a mount pass
 * changes the box now (it may be attaching one), and the session is no longer
 * the creator's own, the folder leaves the box before the turn. The decision
 * runs under the box's mount lease: it waits for the pass, then reads the
 * record and the session (after the project's reach lock) and detaches what
 * the record holds. A pass that takes the lease after this reads the mark,
 * which the caller wrote before, and plans no personal folder. A lease past
 * its expiry counts as a pass until its holder releases it or another pass
 * takes it over: the drop never takes over a lapsed lease. A box with no such
 * folder and no lease entry costs one read.
 *
 * The prompt's deadline bounds the whole drop (`withinPromptFollowBudget`;
 * outside one, `promptFollowBudgetMs` from now): the lease wait, the reach
 * lock and the provider's detach. At the deadline the drop answers false and
 * goes on by itself: a detach that ends later writes the record and frees the
 * lease.
 *
 * False when a folder stays (a synced box, a detach the provider refused, the
 * deadline, a failed read): the box's mount pass is queued
 * (`queuePassOfRefusedTurn`, which keeps the drive worker's backoff), so the sync
 * routes fence the box and the drive worker's pass removes the folder; the
 * caller refuses the turn. Never throws.
 */
export async function dropPersonalFoldersOfReachedSession(sessionId: string): Promise<boolean> {
  const until = promptFollowDeadline.getStore()?.until ?? Date.now() + promptFollowBudgetMs;
  const drop = dropUnderMountLease(sessionId, until);
  const left = until - Date.now();
  // `Bun.sleep`, not a timer this function clears: the tests move a fake clock through it.
  const deadline = left > 0 ? Bun.sleep(left).then(() => 'late' as const) : ('late' as const);
  const outcome = await Promise.race([drop, deadline]);
  if (outcome === 'dropped') return true;
  await queuePassOfRefusedTurn(sessionId, DROP_REFUSAL[outcome]);
  return false;
}

const DROP_REFUSAL = {
  stayed: "a folder of the session's creator did not leave the box before a turn of another person",
  late: "the personal folders of the session's creator did not leave the box within the prompt's deadline",
  failed: "the personal folders of the session's creator did not leave the box before a turn of another person",
} as const;

/** Whether a box record holds files of its session's creator: a folder of theirs, or copies of files they picked. */
function holdsCreatorFiles(metadata: unknown): boolean {
  return recordedDriveMounts(metadata).some(isPersonalMount) || !!recordedDriveCopies(metadata);
}

/** `dropPersonalFoldersOfReachedSession` without its deadline. Never throws. */
async function dropUnderMountLease(sessionId: string, until: number): Promise<'dropped' | keyof typeof DROP_REFUSAL> {
  try {
    const [box] = await db
      .select({
        sandboxId: sessionSandboxes.sandboxId,
        metadata: sessionSandboxes.metadata,
        leaseCarried: sql<boolean>`coalesce(${sessionSandboxes.metadata}, '{}'::jsonb) ? ${MOUNT_LEASE_KEY}::text`,
      })
      .from(sessionSandboxes)
      .where(eq(sessionSandboxes.sessionId, sessionId))
      .limit(1);
    // A box under a pass may be attaching a personal folder: its record is not
    // the box yet. A lease past its expiry counts too: its holder's renewal
    // failed, and the pass may still attach and record what it planned. Copies
    // of the creator's picked files are the creator's files too: they cannot
    // leave the box, so the detach below refuses them (`detachPersonalMounts`).
    if (!box || (!box.leaseCarried && !holdsCreatorFiles(box.metadata))) return 'dropped';
    let outcome: 'dropped' | 'stayed' = 'dropped';
    // `lapsedHolds`: the drop waits for a lapsed lease to be released (its
    // holder ends) or taken over (the drive worker's pass reaps it), never
    // takes it over itself. At the deadline the turn is refused and the box's
    // pass is queued: that pass reaps a lease whose holder died.
    const leased = await withMountLease(box.sandboxId, async (held) => {
      const session = await sessionFacts(sessionId, true);
      if (isPersonalSession(session, session?.createdBy ?? null)) return;
      if (!(await detachPersonalMounts(sessionId, box.sandboxId, held))) outcome = 'stayed';
    }, until, { lapsedHolds: true });
    // False: the box row is gone, so nothing is mounted there.
    if (leased === 'late') return 'late';
    return leased === false ? 'dropped' : outcome;
  } catch (err) {
    logger.warn(`[drives] the personal folders of session ${sessionId} did not leave its box before the turn:`, { error: failureText(err) });
    return 'failed';
  }
}

/**
 * A member left or was removed: every folder grant to them in the account's
 * projects goes, and their own folders pass to the account's earliest-joined
 * other owner (manage), so the files stay reachable instead of belonging to
 * nobody. Best effort; never blocks the removal.
 *
 * An owner who took over a departed member's folder and leaves too passes it
 * on the same way (Drive-style Access Plan A2.16): offboarding revoked their
 * takeover, so the folder belongs to nobody, and the next owner takes it
 * over. A member who comes back gets their own folder again (its record
 * names them), and the owner who took it over keeps manage until someone
 * removes it; it passes on no more while its person is a member.
 */
export async function releaseMemberDrives(accountId: string, userId: string): Promise<void> {
  try {
    const projectDrives = await db
      .select()
      .from(drives)
      .where(and(eq(drives.accountId, accountId), eq(drives.kind, 'project')));
    const [owner] = await db
      .select({ userId: accountMembers.userId })
      .from(accountMembers)
      .where(
        and(eq(accountMembers.accountId, accountId), eq(accountMembers.accountRole, 'owner'), ne(accountMembers.userId, userId)),
      )
      .orderBy(asc(accountMembers.joinedAt))
      .limit(1);
    for (const drive of projectDrives) {
      const grants = await listFolderGrants(drive);
      const own = personalFolderFor(grants, userId);
      // Their own folder, and any a departed member left that they had taken over.
      for (const folder of await ownFoldersNoMemberManages(drive, userId)) {
        if (owner) {
          // `manual`, not `system`: a `system` grant to a person on a `/Users/<name>` folder is their own folder
          // (`personalFolderFor`), and it reaches their sessions. The takeover counts with `path_access` on
          // whatever its date (`takeoverGrantIds`), and the cleanup of old shares never deletes it.
          await setFolderGrant({ drive, path: folder, principal: { type: 'user', id: owner.userId }, level: 'manage', grantedBy: null, source: 'manual' });
        } else {
          logger.warn(`[drives] no owner in account ${accountId} to take over ${folder}`);
        }
      }
      for (const g of grants) {
        if (g.principalType === 'user' && g.principalId === userId && g.grantId) {
          // Their own folder's system grant stays as the record of whose folder it was (the
          // grant delete keeps it: iam/own-folder-grant.ts); it reaches nobody once they are out of the account.
          if (g.path === own && g.source === 'system') continue;
          await removeFolderGrant(drive, g.grantId);
        }
      }
    }
  } catch (err) {
    logger.error(`[drives] releasing the folders of a removed member of ${accountId} failed:`, { error: failureText(err) });
  } finally {
    // A SCIM deactivation runs this inside its write's transaction: the boxes
    // follow after the commit, and the SCIM answer waits (shared/after-commit.ts).
    await runAfterCommit(async () => {
      await enforceDriveMounts({ accountId });
    });
  }
}

/** Helper for the fold job and tests: every user folder grant under /Users. */
export async function personalFolderGrants(drive: DriveRow): Promise<FolderGrant[]> {
  return (await listFolderGrants(drive)).filter((g) => g.source === 'system' && g.path.startsWith(`${USERS_DIR}/`));
}

