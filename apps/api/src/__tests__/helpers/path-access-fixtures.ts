/**
 * The fixtures of the Drive-style access suites (Drive-style Access Plan,
 * `integration-path-access-*`): an agent file, a person with a project role,
 * and a config grant stored by hand as a share would store it. Synthetic
 * names and `@example.test` addresses only.
 */
import { sql } from 'drizzle-orm';
import { accountMembers, iamRoleActions, iamRoles, projectMembers } from '@kortix/db';
import { db } from '../../shared/db';
import { clearAuthorizeCaches } from '../../iam/authorize';
import { createAccountToken } from '../../repositories/account-tokens';
import { insertIntoView } from './compat-views';
import type { Workspace } from './config-volume-write-refusal';

/** One agent file in the roster's shape: it grants nothing, so no write of it escalates. */
export const agentFile = (name: string, description: string) =>
  `agents:\n  ${name}:\n    description: ${description}\n    tools: "*"\n    kortix_permissions: []\n    connectors: []\n    secrets: []\n`;

/** A project role: the system `manager` role, a custom role of `actions`, or none (a plain account member). */
export type PersonRole = { projectRole: 'manager' } | { actions: string[] } | null;

/** A new account member of `w` with `role` on its project, and a bearer of theirs (a personal access token). */
export async function personWithId(w: Workspace, role: PersonRole, label = 'parity'): Promise<{ userId: string; bearer: string }> {
  const userId = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${userId}::uuid, ${`${label}-${userId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, { userId, accountId: w.accountId, accountRole: 'member', isSuperAdmin: false });
  if (role && 'projectRole' in role) await insertIntoView(db, projectMembers, { accountId: w.accountId, projectId: w.projectId, userId, projectRole: role.projectRole });
  if (role && 'actions' in role) {
    const roleId = crypto.randomUUID();
    await db.insert(iamRoles).values({ roleId, accountId: w.accountId, key: `${label}-${roleId.slice(0, 8)}`, name: 'Synthetic role', scopeType: 'project' });
    await db.insert(iamRoleActions).values(role.actions.map((action) => ({ roleId, action })));
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
      values (${w.accountId}, 'user', ${userId}, ${roleId}, 'project', ${w.projectId})`);
  }
  clearAuthorizeCaches();
  return { userId, bearer: (await createAccountToken({ accountId: w.accountId, userId, name: `synthetic-${label}-person` })).secretKey };
}

/** A grant principal: a person, a team, or an agent's service account. */
export type GrantPrincipal = { type: 'user' | 'group' | 'service_account'; id: string };

/**
 * Store one grant of `level` on tree path `path` of `w` for `principal`, as a
 * share would: `config` (the config tree) or `folder` (Files). The `config`
 * object type needs {@link allowConfigGrants} first.
 */
export async function storeGrant(w: Workspace, objectType: 'config' | 'folder', path: string, principal: GrantPrincipal, level: 'read' | 'write' | 'manage', source: 'manual' | 'seed' = 'manual') {
  const key = { read: 'folder-reader', write: 'folder-writer', manage: 'folder-manager' }[level];
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, object_type, object_id, source)
    select ${w.accountId}, ${principal.type}, ${principal.id}, r.role_id, 'project', ${w.projectId}, ${objectType}, ${path}, ${source}
      from kortix.roles r where r.account_id is null and r.key = ${key}`);
  clearAuthorizeCaches();
}

/**
 * The config object type, as the migration that lets a share write config
 * grants will add it (`role_assignments` names its object type in
 * `kortix.object_policies`). A suite's database is its own.
 */
export async function allowConfigGrants() {
  await db.execute(sql`
    insert into kortix.object_policies (object_type, unscoped_default_for_member, description)
    values ('config', 'closed', 'Synthetic: a path of the config tree.') on conflict (object_type) do nothing`);
}
