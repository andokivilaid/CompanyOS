import { roleAssignments } from '@kortix/db';
import { sql } from 'drizzle-orm';
import { qualifiedColumn } from '../shared/sql-qualified-column';

/** `/Users/<name>`, one level (drives/folders.ts `personalFolderOf`). A leaf module: IAM imports no drive code. */
const OWN_FOLDER_PATH = /^\/Users\/[^/]+$/;

/**
 * A person's own Files folder grant: the `system` `folder-manager` row Kortix
 * writes for a person on their `/Users/<name>` folder (drives/service.ts
 * `ensurePersonalFolder`; `personalFolderFor` reads it). It records whose
 * folder it is.
 *
 * Bulk deletes that offboard or promote a person therefore keep it, as they
 * keep an audience grant (`audience-grants.ts`):
 *
 * - Offboarding hands the folder to an owner through it (`releaseMemberDrives`).
 *   Deleted first, the folder passed to nobody.
 * - While it stands, the folder's name stays taken: a newcomer whose email
 *   handle matches gets another folder, never the files of the person who left.
 * - A grant to a person outside the account reaches nobody: the Drive routes
 *   need a member, and a session mounts neither the folder nor a DM folder
 *   inside it of a person who left (`planSessionDrives`).
 *
 * `releaseMemberDrives` removes the person's other folder rows.
 */
export function isOwnFolderGrant(row: {
  principalType: string;
  objectType: string | null;
  objectId: string | null;
  source: string;
  roleKey: string;
  roleIsSystem: boolean;
}): boolean {
  return (
    row.objectType === 'folder' &&
    row.source === 'system' &&
    row.principalType === 'user' &&
    row.roleIsSystem &&
    row.roleKey === 'folder-manager' &&
    row.objectId !== null &&
    OWN_FOLDER_PATH.test(row.objectId)
  );
}

/**
 * A `role_assignments` filter: every row except an own folder grant
 * ({@link isOwnFolderGrant}). One `sql` fragment with no join, for a DELETE on
 * `role_assignments` alone.
 */
export function notAnOwnFolderGrant() {
  return sql`not coalesce(${qualifiedColumn(roleAssignments.objectType)} = 'folder'
    and ${qualifiedColumn(roleAssignments.source)} = 'system'
    and ${qualifiedColumn(roleAssignments.principalType)} = 'user'
    and ${qualifiedColumn(roleAssignments.objectId)} ~ '^/Users/[^/]+$'
    and ${qualifiedColumn(roleAssignments.roleId)} in (select ofg.role_id from kortix.roles ofg where ofg.account_id is null and ofg.key = 'folder-manager'), false)`;
}
