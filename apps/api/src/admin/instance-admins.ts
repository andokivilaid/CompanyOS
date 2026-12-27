/**
 * Instance admins: the people `requireAdmin` lets into the admin console, and
 * the only people who create workspaces where `KORTIX_RESTRICT_ACCOUNT_CREATION`
 * is on. Two sources make one (`getPlatformRole`):
 *
 *  - the server config, `KORTIX_PLATFORM_ADMIN_EMAILS`. It matches a password,
 *    email-code or social identity only, never an SSO one (KRTX-1715), and
 *    only the server's operator edits it.
 *  - a `kortix.platform_user_roles` row. It names one user by id, so it can
 *    make any user an admin, an SSO user included. An admin grants and revokes
 *    it in the console (`instance-admins-routes.ts`).
 *
 * An SSO user's email proves nothing outside its IdP's account: any account
 * admin can register an IdP that asserts any address, and names their account
 * as they like. So every row carries `email_trusted` (`iam/email-trust.ts`,
 * the rule every email-keyed decision uses) and the signing account's id, and
 * a grant to an identity whose email is not proven needs an explicit
 * `allowUnverifiedEmail`: one click on a search result never makes a
 * stranger's look-alike account an admin.
 */
import { platformUserRoles } from '@kortix/db';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { config } from '../config';
import { emailTrustedSql } from '../iam/email-trust';
import { nonSsoIdentitySql, ssoProviderIdOf } from '../shared/auth-identity';
import { db } from '../shared/db';
import type { PlatformRole } from '../shared/platform-roles';
import { selfHostOperatorAllowlist } from '../shared/self-host-operator';

const ADMIN_ROLES = ['admin', 'super_admin'] as const;

export interface InstanceUser {
  user_id: string;
  email: string | null;
  /** Signed in through a SAML IdP. */
  sso: boolean;
  /** The account whose IdP signs this user in; null when not SSO or unknown. Set by that account's admin. */
  sso_account_name: string | null;
  /** That account's id: unlike the name, its admin cannot choose it. */
  sso_account_id: string | null;
  /** The email is proof the user owns the address (`iam/email-trust.ts`), not only what an IdP asserted. */
  email_trusted: boolean;
  is_admin: boolean;
}

export interface InstanceAdmin {
  /** Null for a config email nobody has signed up with yet. */
  user_id: string | null;
  email: string | null;
  sso: boolean;
  sso_account_name: string | null;
  sso_account_id: string | null;
  email_trusted: boolean;
  role: 'admin' | 'super_admin';
  /** Listed in `KORTIX_PLATFORM_ADMIN_EMAILS`: only the server config removes it. */
  from_config: boolean;
  /** Holds a `platform_user_roles` row: an admin can remove it in the console. */
  granted: boolean;
  granted_at: string | null;
  granted_by_email: string | null;
}

export type WorkspaceCreation = 'everyone' | 'instance_admins';

export interface InstanceAdminsView {
  /** The caller may grant and revoke (see `canManageInstanceAdmins`). */
  can_manage: boolean;
  workspace_creation: WorkspaceCreation;
  admins: InstanceAdmin[];
}

export type GrantResult =
  | { ok: true; emailTrusted: boolean; ssoAccountId: string | null }
  | { ok: false; code: 'user_not_found' | 'instance_admin_email_unverified' };

export type RevokeResult =
  | { ok: true }
  | { ok: false; code: 'instance_admin_self' | 'instance_admin_from_config' | 'instance_admin_super_admin' | 'instance_admin_not_found' };

/**
 * Who may grant and revoke. On Kortix cloud (billing on) an admin is Kortix
 * staff and sees every customer's data, so only a super admin adds one. On a
 * self-host every admin manages the server's admins.
 */
export function canManageInstanceAdmins(callerRole: PlatformRole): boolean {
  if (config.KORTIX_BILLING_INTERNAL_ENABLED) return callerRole === 'super_admin';
  return callerRole === 'admin' || callerRole === 'super_admin';
}

export function workspaceCreation(): WorkspaceCreation {
  return config.KORTIX_RESTRICT_ACCOUNT_CREATION ? 'instance_admins' : 'everyone';
}

/** `u` is an `auth.users` row; joins the account whose IdP signs it in. */
const ssoAccountJoin = sql`
  LEFT JOIN kortix.account_sso_providers sp
    ON sp.supabase_sso_provider_id::text = ${ssoProviderIdOf(sql`u`)}
  LEFT JOIN kortix.accounts sa ON sa.account_id = sp.account_id`;

const ssoColumns = sql`NOT ${nonSsoIdentitySql(sql`u`)} AS sso, sa.name AS sso_account_name,
  sa.account_id::text AS sso_account_id, ${emailTrustedSql(sql`u`)} AS email_trusted`;

function rowsOf<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : ((result as { rows?: T[] }).rows ?? [])) as T[];
}

function emailList(emails: string[]): SQL {
  return sql.join(emails.map((email) => sql`${email}`), sql`, `);
}

/** Every instance admin, config and granted, one row per person, by email. */
export async function listInstanceAdmins(): Promise<InstanceAdmin[]> {
  const granted = rowsOf<{
    user_id: string;
    role: 'admin' | 'super_admin';
    created_at: string | Date;
    email: string | null;
    sso: boolean;
    sso_account_name: string | null;
    sso_account_id: string | null;
    email_trusted: boolean;
    granted_by_email: string | null;
  }>(
    await db.execute(sql`
      SELECT r.account_id::text AS user_id, r.role::text AS role, r.created_at,
             u.email, ${ssoColumns}, g.email AS granted_by_email
        FROM kortix.platform_user_roles r
        LEFT JOIN auth.users u ON u.id = r.account_id
        ${ssoAccountJoin}
        LEFT JOIN auth.users g ON g.id = r.granted_by
       WHERE r.role IN ('admin', 'super_admin')`),
  );

  const allowlist = selfHostOperatorAllowlist();
  const configUsers = allowlist.length
    ? rowsOf<{ user_id: string; email: string }>(
        await db.execute(sql`
          SELECT u.id::text AS user_id, lower(u.email) AS email
            FROM auth.users u
           WHERE lower(u.email) IN (${emailList(allowlist)})
             AND ${nonSsoIdentitySql(sql`u`)}`),
      )
    : [];
  const configUserIds = new Set(configUsers.map((u) => u.user_id));

  const admins: InstanceAdmin[] = granted.map((row) => ({
    user_id: row.user_id,
    email: row.email,
    sso: row.sso,
    sso_account_name: row.sso_account_name,
    sso_account_id: row.sso_account_id,
    email_trusted: row.email_trusted,
    role: row.role,
    from_config: configUserIds.has(row.user_id),
    granted: true,
    granted_at: new Date(row.created_at).toISOString(),
    granted_by_email: row.granted_by_email,
  }));
  const listed = new Set(admins.map((a) => a.user_id));
  for (const user of configUsers) {
    if (listed.has(user.user_id)) continue;
    listed.add(user.user_id);
    admins.push(configAdmin(user.user_id, user.email));
  }
  const signedUp = new Set(configUsers.map((u) => u.email));
  for (const email of allowlist) {
    if (!signedUp.has(email)) admins.push(configAdmin(null, email));
  }
  return admins.sort((a, b) => (a.email ?? '').localeCompare(b.email ?? ''));
}

function configAdmin(userId: string | null, email: string): InstanceAdmin {
  return {
    user_id: userId,
    email,
    sso: false,
    sso_account_name: null,
    sso_account_id: null,
    // The server config names this address; the allowlist matches only a non-SSO login.
    email_trusted: true,
    role: 'admin',
    from_config: true,
    granted: false,
    granted_at: null,
    granted_by_email: null,
  };
}

/** Up to 20 users whose email contains `query`, for the "Add admin" picker. */
export async function searchInstanceUsers(query: string): Promise<InstanceUser[]> {
  const pattern = `%${query.trim().toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const allowlist = selfHostOperatorAllowlist();
  const fromConfig = allowlist.length
    ? sql`(lower(u.email) IN (${emailList(allowlist)}) AND ${nonSsoIdentitySql(sql`u`)})`
    : sql`false`;
  return rowsOf<InstanceUser>(
    await db.execute(sql`
      SELECT u.id::text AS user_id, u.email, ${ssoColumns},
             (r.role IN ('admin', 'super_admin') OR ${fromConfig}) IS TRUE AS is_admin
        FROM auth.users u
        ${ssoAccountJoin}
        LEFT JOIN kortix.platform_user_roles r ON r.account_id = u.id
       WHERE u.deleted_at IS NULL
         AND lower(u.email) LIKE ${pattern}
       ORDER BY u.email, u.id
       LIMIT 20`),
  );
}

/**
 * Make a user an instance admin. A super admin stays a super admin. A user
 * whose email is not proven (an IdP asserted it, or Auth auto-confirmed the
 * sign-up) needs `allowUnverifiedEmail`: the caller confirmed whose account it is.
 */
export async function grantInstanceAdmin(
  userId: string,
  grantedBy: string,
  opts: { allowUnverifiedEmail?: boolean } = {},
): Promise<GrantResult> {
  const [user] = rowsOf<{ email_trusted: boolean; sso_account_id: string | null }>(
    await db.execute(sql`
      SELECT ${emailTrustedSql(sql`u`)} AS email_trusted, sa.account_id::text AS sso_account_id
        FROM auth.users u
        ${ssoAccountJoin}
       WHERE u.id = ${userId} AND u.deleted_at IS NULL
       LIMIT 1`),
  );
  if (!user) return { ok: false, code: 'user_not_found' };
  if (!user.email_trusted && !opts.allowUnverifiedEmail) return { ok: false, code: 'instance_admin_email_unverified' };
  await db
    .insert(platformUserRoles)
    .values({ accountId: userId, role: 'admin', grantedBy })
    .onConflictDoUpdate({
      target: platformUserRoles.accountId,
      set: { role: 'admin', grantedBy, createdAt: sql`now()` },
      setWhere: eq(platformUserRoles.role, 'user'),
    });
  return { ok: true, emailTrusted: user.email_trusted, ssoAccountId: user.sso_account_id };
}

/**
 * Remove a user's granted admin role. Refuses the caller's own (an admin never
 * locks themselves out), a config admin (the server config would keep them
 * admin) and a super admin unless the caller is one.
 */
export async function revokeInstanceAdmin(
  userId: string,
  caller: { userId: string; role: PlatformRole },
): Promise<RevokeResult> {
  if (userId === caller.userId) return { ok: false, code: 'instance_admin_self' };
  const allowlist = selfHostOperatorAllowlist();
  if (allowlist.length) {
    const configured = rowsOf<{ id: string }>(
      await db.execute(sql`
        SELECT u.id::text AS id FROM auth.users u
         WHERE u.id = ${userId}
           AND lower(u.email) IN (${emailList(allowlist)})
           AND ${nonSsoIdentitySql(sql`u`)}`),
    );
    if (configured.length) return { ok: false, code: 'instance_admin_from_config' };
  }
  const [row] = await db
    .select({ role: platformUserRoles.role })
    .from(platformUserRoles)
    .where(and(eq(platformUserRoles.accountId, userId), inArray(platformUserRoles.role, [...ADMIN_ROLES])))
    .limit(1);
  if (!row) return { ok: false, code: 'instance_admin_not_found' };
  if (row.role === 'super_admin' && caller.role !== 'super_admin') {
    return { ok: false, code: 'instance_admin_super_admin' };
  }
  await db.delete(platformUserRoles).where(eq(platformUserRoles.accountId, userId));
  return { ok: true };
}
