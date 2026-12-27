/**
 * The ONE write path for authorization.
 *
 * Today there are 129 production write sites across 5 stores, each with its own
 * shape, its own (or no) authorization check, its own (or no) cache bust and its
 * own (or no) audit event — SCIM's 20 sites run under a bearer token with no
 * `assertAuthorized` anywhere, and `syncSsoMembership` mutates membership from
 * inside the auth middleware on every SAML request. Every one of them becomes a
 * call to `assignRole` / `revokeAssignment`.
 *
 * Each call: authorizes the WRITER, enforces the last-owner and delegability
 * ceilings, writes exactly ONE row, busts the caches that row invalidates, and
 * emits exactly ONE audit event.
 *
 * SCIM and SSO JIT keep bypassing user-authz by design — an IdP is not a user —
 * but they pass `source: 'scim' | 'sso'` and a system actor, so they no longer
 * bypass the store, the cache contract, or the audit trail.
 */
import { and, eq, gt, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { accountGroups, accountMembers, accountMemberships, iamRoleActions, iamRoles, roleAssignments, serviceAccounts } from '@kortix/db';
import { toWorkspaceAction } from '@kortix/shared/workspace-actions';
import { isMyKortixAgentName } from '@kortix/shared';
import { HTTPException } from 'hono/http-exception';
import { db } from '../shared/db';
// A namespace import with an optional call: unit tests that mock `../shared/db` without `afterDbCommit` still load this module (as cache-invalidation.ts).
import * as database from '../shared/db';
import { recordAuditEvent } from '../shared/audit';
import { IMPERSONATION_INVALID_CODE, isImpersonatingAccount } from '../shared/impersonation';
import { assertAuthorized, authorize, type Obj } from './authorize';
import { loadSystemRoles, loadPermissionCatalog, type ObjectType, type ScopeType } from './catalog';
import {
  invalidateIamCacheForGroup,
  invalidateIamCacheForUser,
  invalidateIamCacheForProjectResources,
} from './cache-invalidation';
import { actingPrincipal, pendingPrincipalId, type Actor, type PrincipalRef } from './actor';
import { AGENT_DEFAULT_ROLE_KEY, agentMemberFallbackOn, withAgentRoleLock } from './agent-default-role';
import { callerMayGive } from './agent-grant-ceiling';
import { AGENT_DEFAULT_CEILING } from './agent-principal';
import { buildDenialError } from './denial-message';
import { notAnAudienceGrant } from './audience-grants';
import { notAnOwnFolderGrant } from './own-folder-grant';
import { projectsView } from '../workspaces/rows';
import {
  accountScoped,
  accountScopedNoJoin,
  grantScopeIdOf,
  grantScopeOf,
  projectScoped,
  projectScopedNoJoin,
  storedAction,
} from './workspace-scope';

export type AssignmentSource = 'manual' | 'scim' | 'sso' | 'invite' | 'system' | 'seed';

/** The principal vocabulary, as a nameable type for route-layer validation. */
export type PrincipalKind = PrincipalRef['type'];

export interface AssignmentScope {
  type: ScopeType;
  /** Required for `project`, forbidden for `account`. */
  id?: string | null;
}

export interface AssignRoleInput {
  principal: PrincipalRef;
  /** Either a role id (custom or system) or a system role key + scope. */
  roleId?: string;
  roleKey?: string;
  scope: AssignmentScope;
  /** Narrow the assignment to ONE object inside the scope. */
  object?: { type: ObjectType; id: string };
  /**
   * Internal, never read from a request body: the share route
   * (connection-actions.ts) grants on the caller's OWN private account just
   * before it turns that account into a shared one, so the account is never
   * open to the whole project in between. A private account ignores its grants
   * until then (connectionIsReachable reads only the owner for a member row).
   */
  privateConnectionOwnerId?: string;
  /**
   * Internal, never read from a request body: `POST /projects/:id/secrets`
   * writes a NEW secret's audience before the row itself, under a `secret_id`
   * it generated, so the value is never open to the whole project in between.
   */
  pendingSecretId?: string;
  expiresAt?: Date | null;
  source?: AssignmentSource;
  /**
   * WHO granted this, when that is not the writer.
   *
   * Default is `writerUserId(writer)`, which is NULL for `SYSTEM_ACTOR`. Six
   * writers (project role, group grant, object grant, invite bootstrap, …) are
   * authorized by their own route and pass `SYSTEM_ACTOR` for that reason
   * alone — but they DO know the human who granted, and their legacy row has
   * always recorded it. Without this the upsert overwrote the granter the
   * mirror trigger had just copied across with NULL, and the column would have
   * been permanently empty once the legacy tables are dropped at cutover.
   */
  grantedBy?: string | null;
  /**
   * "This principal holds at most ONE system role at this scope."
   *
   * The legacy stores enforced it with a primary key: `project_members` was
   * keyed (project_id, user_id), `project_group_grants` (project_id, group_id),
   * and `account_members` held one `account_role` column — so an UPSERT there
   * REPLACED the previous role. `role_assignments` is keyed by the role too, so
   * a plain upsert would leave `owner` standing beside the `admin` that was
   * meant to demote it, and the engine unions roles.
   *
   * With this set, every OTHER live system-role assignment the principal holds
   * at the same scope (same project, or account scope) is revoked in the same
   * call, each with its own `iam.assignment.revoked` event. Object assignments
   * (`object_type` set) and CUSTOM-role assignments are untouched — they are a
   * different axis and legitimately coexist.
   */
  exclusive?: boolean;
}

export interface AssignmentRow {
  assignmentId: string;
  accountId: string;
  principalType: string;
  principalId: string;
  roleId: string;
  roleKey: string;
  roleIsSystem: boolean;
  scopeType: string;
  scopeId: string | null;
  objectType: string | null;
  objectId: string | null;
  expiresAt: Date | null;
  grantedBy: string | null;
  source: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * A system actor for the two writers that legitimately have no user behind
 * them: SCIM (an IdP bearer token) and SSO JIT (the auth middleware). They skip
 * the writer-authorization step — `skipWriterAuthz` — and NOTHING else.
 */
export const SYSTEM_ACTOR = Symbol('kortix.iam.system-actor');

/** The system roles a `folder` object grant carries (the project's Files). Like
 *  `agent-user`, they hold no permissions; the level is the role. */
export const FOLDER_ROLE_KEYS: ReadonlySet<string> = new Set(['folder-lister', 'folder-reader', 'folder-writer', 'folder-manager']);

/**
 * Decision AD40 (Drive-style general access, PR6f): the system roles a `role`
 * config grant may name as its audience, besides every custom role of the
 * account. Only the project `manager` role: the project `member` role is the
 * workspace's general access itself (the `project` row), and an account role
 * (owner, admin) manages every config path anyway (AD43). Fail closed: any
 * other system role answers 404 as an unknown principal.
 */
export const CONFIG_ROLE_AUDIENCE_SYSTEM_KEYS: ReadonlySet<string> = new Set(['manager']);

/**
 * Whether `role` may be the audience of a `role` general access row of
 * account `accountId` (AD40). Exactly two kinds: a system role (no account)
 * of project scope whose key is in {@link CONFIG_ROLE_AUDIENCE_SYSTEM_KEYS}
 * (the project Manager role), or a custom role of this account. Every other
 * role is not: another system role, and a custom role of another account
 * whatever its key (`manager` included). The one rule for a write
 * (`assertPrincipalExists`: 404), a key's resolution
 * (projects/config-share.ts `generalRoleIdOf`) and the prune of a deleted
 * role's rows (projects/path-access-seed.ts `staleGeneralRows`).
 */
export function isConfigRoleAudience(role: { accountId: string | null; key: string; scopeType: string }, accountId: string): boolean {
  if (role.accountId === null) return role.scopeType === 'project' && CONFIG_ROLE_AUDIENCE_SYSTEM_KEYS.has(role.key);
  return role.accountId === accountId;
}

/**
 * Whether `row` is a stored general access row (AD40): a config grant to the
 * whole workspace (`project`) or to the holders of a role (`role`).
 */
export function isConfigGeneralRow(row: { principalType?: string; objectType: string | null }): boolean {
  return row.objectType === 'config' && (row.principalType === 'project' || row.principalType === 'role');
}
export type Writer = Actor | typeof SYSTEM_ACTOR;

// ─── Reads ──────────────────────────────────────────────────────────────────

export interface AssignmentFilter {
  accountId: string;
  principal?: PrincipalRef;
  principals?: PrincipalRef[];
  scopeType?: ScopeType;
  scopeId?: string;
  roleId?: string;
  objectType?: ObjectType;
  objectId?: string;
  /** Default true — expired rows are invisible, exactly as the engine sees them. */
  liveOnly?: boolean;
}

/**
 * A fetched row in its legacy scope shape: the workspace form (R2b) reads as
 * its role's scope, and an account grant reports `scopeId: null`
 * (`workspace-scope.ts`). Every read of this module returns this shape, so the
 * guards, the audit events and the wire see one form.
 */
function asLegacyScope<
  T extends { scopeType: string; scopeId: string | null; objectType: string | null; roleScopeType: string; roleAccountId: string | null },
>({ roleScopeType, roleAccountId, ...r }: T) {
  const scope = { scopeType: r.scopeType, scopeId: r.scopeId, objectType: r.objectType, roleScopeType };
  return { ...r, scopeType: grantScopeOf(scope) ?? r.scopeType, scopeId: grantScopeIdOf(scope), roleIsSystem: roleAccountId === null };
}

/** Every assignment matching the filter, newest first. */
export async function listAssignments(filter: AssignmentFilter): Promise<AssignmentRow[]> {
  const clauses = [eq(roleAssignments.accountId, filter.accountId)];
  if (filter.liveOnly !== false) {
    clauses.push(or(isNull(roleAssignments.expiresAt), gt(roleAssignments.expiresAt, sql`now()`))!);
  }
  const principals = filter.principals ?? (filter.principal ? [filter.principal] : []);
  if (principals.length === 1) {
    clauses.push(eq(roleAssignments.principalType, principals[0].type));
    clauses.push(eq(roleAssignments.principalId, principals[0].id));
  } else if (principals.length > 1) {
    clauses.push(
      or(
        ...principals.map((p) =>
          and(eq(roleAssignments.principalType, p.type), eq(roleAssignments.principalId, p.id)),
        ),
      )!,
    );
  }
  // The workspace form (R2b) reads as its role's scope (`workspace-scope.ts`).
  if (filter.scopeType) clauses.push(filter.scopeType === 'account' ? accountScoped() : projectScoped());
  if (filter.scopeId) clauses.push(projectScoped(), eq(roleAssignments.scopeId, filter.scopeId));
  if (filter.roleId) clauses.push(eq(roleAssignments.roleId, filter.roleId));
  if (filter.objectType) clauses.push(eq(roleAssignments.objectType, filter.objectType));
  if (filter.objectId) clauses.push(eq(roleAssignments.objectId, filter.objectId));

  const rows = await db
    .select({
      assignmentId: roleAssignments.assignmentId,
      accountId: roleAssignments.accountId,
      principalType: roleAssignments.principalType,
      principalId: roleAssignments.principalId,
      roleId: roleAssignments.roleId,
      roleKey: iamRoles.key,
      roleAccountId: iamRoles.accountId,
      roleScopeType: iamRoles.scopeType,
      scopeType: roleAssignments.scopeType,
      scopeId: roleAssignments.scopeId,
      objectType: roleAssignments.objectType,
      objectId: roleAssignments.objectId,
      expiresAt: roleAssignments.expiresAt,
      grantedBy: roleAssignments.grantedBy,
      source: roleAssignments.source,
      createdAt: roleAssignments.createdAt,
      updatedAt: roleAssignments.updatedAt,
    })
    .from(roleAssignments)
    .innerJoin(iamRoles, eq(iamRoles.roleId, roleAssignments.roleId))
    .where(and(...clauses))
    .orderBy(sql`${roleAssignments.createdAt} desc`);

  return rows.map(asLegacyScope);
}

// ─── Writes ─────────────────────────────────────────────────────────────────

/**
 * Grant a role. Idempotent on the assignment identity — re-granting the same
 * (principal, role, scope, object) updates `expires_at` and `source` rather
 * than creating a duplicate, which is the hole `iam_policies` has today (no
 * unique constraint at all, and `:bulk-import` happily creates duplicates).
 */
/**
 * An operator acting as a customer never writes a grant: a role assignment
 * outlives the one-hour act-as grant (finding 14), and a revoke or an edit can
 * take a role away. The route list in shared/impersonation.ts refuses the IAM
 * subtree, the group and resource grants too; this is the floor any future
 * route that reaches role_assignments stands on.
 */
function refuseImpersonatedWriter(writer: Writer, accountId: string): void {
  if (writer === SYSTEM_ACTOR) return;
  refuseImpersonatedGrantor(writer.userId, accountId);
}

/**
 * The same floor for a sharing row Kortix writes as SYSTEM_ACTOR on a
 * person's decision: a folder or config share, a "Can list" row, a new
 * folder's seed (`drives/service.ts`, `iam/path-access.ts`). `grantedBy` names
 * that person. Under act-as it is the operator, and the row would outlive the
 * one-hour grant, so it is refused with 403 `impersonation_invalid`, whichever
 * route reached the writer. A row with no grantor (Kortix's own) is not.
 */
export function refuseImpersonatedGrantor(grantedBy: string | null, accountId: string): void {
  if (!grantedBy || !isImpersonatingAccount(grantedBy, accountId)) return;
  throw new HTTPException(403, {
    message: 'Impersonated requests cannot change role assignments',
    res: new Response(
      JSON.stringify({
        error: 'Impersonated requests cannot change role assignments',
        code: IMPERSONATION_INVALID_CODE,
      }),
      { status: 403, headers: { 'content-type': 'application/json' } },
    ),
  });
}

export async function assignRole(writer: Writer, accountId: string, input: AssignRoleInput): Promise<AssignmentRow> {
  refuseImpersonatedWriter(writer, accountId);
  const role = await resolveRole(accountId, input);
  const scopeType = input.scope.type;
  const scopeId = scopeType === 'project' ? (input.scope.id ?? null) : null;

  if (scopeType === 'project' && !scopeId) {
    throw new HTTPException(400, { message: 'an assignment with scope type `project` must name its workspace in scope_id' });
  }
  if (scopeType === 'account' && input.scope.id) {
    throw new HTTPException(400, {
      message: 'an assignment with scope type `account` covers the whole workspace and must not set scope_id',
    });
  }
  if (input.object && scopeType !== 'project') {
    throw new HTTPException(400, { message: 'an object assignment must have scope type `project`' });
  }
  if (role.scopeType !== scopeType && !input.object) {
    throw new HTTPException(400, {
      message: `role "${role.key}" is a ${role.scopeType}-scoped role and cannot be assigned at ${scopeType} scope`,
    });
  }
  if (scopeId) await assertProjectInAccount(accountId, scopeId);
  assertProjectPrincipalShape(input, role, scopeId);
  if (input.object && scopeId) {
    await assertObjectAssignable(scopeId, input.object, input.privateConnectionOwnerId, input.pendingSecretId);
  }

  await assertPrincipalExists(accountId, input.principal);
  assertAccountRoleHolder(writer, role, scopeType, input.principal);
  await assertWriterMayAssign(writer, accountId, role, scopeType, scopeId, input.object?.type ?? null);
  // The check and the write commit as one: an agent's role row is written under the account's agent-role lock.
  const { row, replaced } = await agentRoleWrite(accountId, { principalType: input.principal.type, objectType: input.object?.type ?? null }, async () => {
    await assertAgentRoleWrite(
      writer,
      accountId,
      { principalType: input.principal.type, principalId: input.principal.id, objectType: input.object?.type ?? null },
      input.object ? [] : await rolesAGrantEnds(accountId, input, role, scopeType, scopeId),
      !input.object && role.isSystem && role.key === AGENT_DEFAULT_ROLE_KEY,
    );
    await assertDelegable(role);

    // Raw SQL, not the query builder: the identity index is on EXPRESSIONS
    // (coalesced NULLs, because a plain unique index treats NULLs as distinct and
    // would let two byte-identical account-scope rows both exist), and drizzle's
    // `onConflictDoUpdate` target only accepts bare columns. Upserting rather
    // than inserting is what makes a re-grant idempotent instead of a duplicate —
    // the hole `iam_policies` has today with no unique constraint at all.
    const source = input.source ?? 'manual';
    const grantedBy = input.grantedBy !== undefined ? input.grantedBy : writerUserId(writer);
    // ISO string, not a Date: postgres.js binds template parameters positionally
    // and rejects a Date in a `::timestamptz` cast slot.
    const expiresAt = input.expiresAt ? input.expiresAt.toISOString() : null;
    const inserted = await db.execute(sql`
      insert into kortix.role_assignments
        (account_id, principal_type, principal_id, role_id, scope_type, scope_id,
         object_type, object_id, expires_at, granted_by, source)
      values
        (${accountId}::uuid, ${input.principal.type}, ${input.principal.id}::uuid, ${role.roleId}::uuid,
         ${scopeType}, ${scopeId}::uuid, ${input.object?.type ?? null}, ${input.object?.id ?? null},
         ${expiresAt}::timestamptz, ${grantedBy}::uuid, ${source})
      on conflict (account_id, principal_type, principal_id, role_id, scope_type,
                   coalesce(scope_id, '00000000-0000-0000-0000-000000000000'::uuid),
                   coalesce(object_type, ''), coalesce(object_id, ''))
      do update set expires_at = excluded.expires_at,
                    source     = excluded.source,
                    -- COALESCE, exactly as kortix.rbac_mirror_upsert does: a
                    -- re-grant by a real writer records the new granter, but a
                    -- system re-grant (SCIM, SSO JIT, self-join) has no granter
                    -- to record and must not erase the one already there.
                    granted_by = coalesce(excluded.granted_by, kortix.role_assignments.granted_by),
                    updated_at = now()
      returning assignment_id, account_id, principal_type, principal_id, role_id,
                scope_type, scope_id, object_type, object_id, expires_at,
                granted_by, source, created_at, updated_at
    `);
    const raw = (inserted as unknown as Record<string, unknown>[])[0];
    const row: AssignmentRow = {
      assignmentId: String(raw.assignment_id),
      accountId: String(raw.account_id),
      principalType: String(raw.principal_type),
      principalId: String(raw.principal_id),
      roleId: String(raw.role_id),
      roleKey: role.key,
      roleIsSystem: role.isSystem,
      scopeType: String(raw.scope_type),
      scopeId: (raw.scope_id as string | null) ?? null,
      objectType: (raw.object_type as string | null) ?? null,
      objectId: (raw.object_id as string | null) ?? null,
      expiresAt: raw.expires_at ? new Date(raw.expires_at as string) : null,
      grantedBy: (raw.granted_by as string | null) ?? null,
      source: String(raw.source),
      createdAt: new Date(raw.created_at as string),
      updatedAt: new Date(raw.updated_at as string),
    };

    const replaced =
      (input.exclusive && role.isSystem ? await retractSiblingSystemRoles(writer, accountId, row) : 0) +
      (await keepAgentDefaultExclusive(writer, accountId, row));
    return { row, replaced };
  });

  // An account-scope role makes a person a member of the workspace. Write the
  // membership too, so the holder shows in Members and can be removed there:
  // a role holder the member list cannot see is an invisible owner.
  if (scopeType === 'account' && !input.object && input.principal.type === 'user') {
    await db
      .insert(accountMemberships)
      .values({ userId: input.principal.id, accountId })
      .onConflictDoNothing({ target: [accountMemberships.userId, accountMemberships.accountId] });
  }

  await bustCachesFor(input.principal, scopeId);
  await audit(writer, accountId, 'iam.assignment.granted', row.assignmentId, null, describe(row, role.key));
  // A grant that replaced a role, or a role bound to a service account (the
  // first one makes bound roles its agent's ceiling, iam/actor.ts), can take
  // a right away. Any other grant only adds.
  if (replaced > 0 || row.principalType === 'service_account' || isConfigGeneralRow(row)) await followAssignment(row);

  return row;
}

/**
 * Revoke every OTHER live SYSTEM-role assignment this principal holds at this
 * scope — the replacement half of an `exclusive` grant.
 *
 * Deletes directly rather than calling `revokeAssignment`: that function runs
 * the last-owner and last-membership guards, which would 409 the very demotion
 * this is completing (owner -> admin removes the only `owner` row before the
 * `admin` row is counted as membership). The caller has already validated the
 * change; the audit event is still emitted per row, so the trail is complete.
 */
async function retractSiblingSystemRoles(
  writer: Writer,
  accountId: string,
  kept: AssignmentRow,
): Promise<number> {
  const rows = await listAssignments({
    accountId,
    principal: { type: kept.principalType as PrincipalRef['type'], id: kept.principalId },
    scopeType: kept.scopeType as ScopeType,
    ...(kept.scopeId ? { scopeId: kept.scopeId } : {}),
    liveOnly: false,
  });
  let ownerRetracted = false;
  let retracted = 0;
  for (const row of rows) {
    if (row.assignmentId === kept.assignmentId) continue;
    if (!row.roleIsSystem) continue;
    if (row.objectType !== null) continue;
    if (row.scopeId !== kept.scopeId) continue;
    await db.delete(roleAssignments).where(eq(roleAssignments.assignmentId, row.assignmentId));
    await audit(writer, accountId, 'iam.assignment.revoked', row.assignmentId, describe(row, row.roleKey), null);
    retracted += 1;
    if (isAccountOwnerRow(row)) ownerRetracted = true;
  }
  if (ownerRetracted) await clearSuperAdminAfterOwnerLoss(writer, accountId, kept.principalId);
  return retracted;
}

/**
 * Revoke the SYSTEM project-role assignments a principal holds on ONE project.
 *
 * The legacy shape of this was `DELETE FROM project_members WHERE project_id = ?
 * AND user_id = ?` (and its group-grant twin), which the routes issued after
 * asserting `project.members.manage`. `skipWriterAuthz` carries that forward:
 * the permission was checked at the route, and re-deriving it here would demand
 * a different one. Object assignments and custom-role bindings are left alone —
 * removing someone's project ROLE is not removing their per-agent grants.
 *
 * Returns how many assignments were revoked.
 */
export async function revokeProjectRole(
  writer: Writer,
  accountId: string,
  projectId: string,
  principal: PrincipalRef,
): Promise<number> {
  const rows = await listAssignments({
    accountId,
    principal,
    scopeType: 'project',
    scopeId: projectId,
    liveOnly: false,
  });
  let revoked = 0;
  for (const row of rows) {
    if (!row.roleIsSystem || row.objectType !== null) continue;
    await revokeAssignment(writer, accountId, row.assignmentId, { skipWriterAuthz: true });
    revoked += 1;
  }
  return revoked;
}

/**
 * Re-point an EXISTING assignment at a different role, scope or expiry, keeping
 * its id.
 *
 * The one caller is `PATCH /iam/policies/:policyId`, whose contract is that the
 * id survives the edit. A revoke-plus-grant would satisfy the model — the
 * identity of an assignment IS (principal, role, scope) — but it hands the
 * caller a new id for a row they are still holding a reference to, which is a
 * silent break for every client that PATCHes and then DELETEs.
 */
export async function updateAssignment(
  writer: Writer,
  accountId: string,
  assignmentId: string,
  input: { roleId: string; scope: AssignmentScope; expiresAt?: Date | null },
): Promise<AssignmentRow> {
  refuseImpersonatedWriter(writer, accountId);
  const [existing] = await listAssignmentsById(accountId, assignmentId);
  if (!existing) throw new HTTPException(404, { message: 'assignment not found' });

  const role = await resolveRole(accountId, { principal: { type: 'user', id: existing.principalId }, roleId: input.roleId, scope: input.scope });
  const scopeType = input.scope.type;
  const scopeId = scopeType === 'project' ? (input.scope.id ?? null) : null;
  if (scopeType === 'project' && !scopeId) {
    throw new HTTPException(400, { message: 'an assignment with scope type `project` must name its workspace in scope_id' });
  }
  if (scopeId) await assertProjectInAccount(accountId, scopeId);
  assertAccountRoleHolder(writer, role, scopeType, {
    type: existing.principalType as PrincipalRef['type'],
    id: existing.principalId,
  });
  // Moving a row AWAY from a role revokes that role, so the writer needs the
  // same authority over the old role as over the new one. Without this, a
  // policy edit could re-point an owner's row and demote them.
  await assertWriterMayAssign(
    writer,
    accountId,
    {
      roleId: existing.roleId,
      key: existing.roleKey,
      scopeType: existing.scopeType as ScopeType,
      isSystem: existing.roleIsSystem,
    },
    existing.scopeType as ScopeType,
    existing.scopeId,
    existing.objectType,
  );
  await assertWriterMayAssign(writer, accountId, role, scopeType, scopeId, null);
  // An expiry, or a move to `agent-default`, ends the row as a role: when it is the agent's last one, the agent then holds none.
  const endsRole = Boolean(input.expiresAt) || (role.isSystem && role.key === AGENT_DEFAULT_ROLE_KEY);
  const raw = await agentRoleWrite(accountId, existing, async () => {
    await assertStillInAccount(accountId, assignmentId);
    await assertAgentRoleWrite(writer, accountId, existing, endsRole ? [existing.assignmentId] : [], role.isSystem && role.key === AGENT_DEFAULT_ROLE_KEY);
    await assertDelegable(role);

    const expiresAt = input.expiresAt ? input.expiresAt.toISOString() : null;
    let updated;
    try {
      updated = await db.execute(sql`
        update kortix.role_assignments
           set role_id = ${role.roleId}::uuid,
               scope_type = ${scopeType},
               scope_id = ${scopeId}::uuid,
               expires_at = ${expiresAt}::timestamptz,
               updated_at = now()
         where assignment_id = ${assignmentId}::uuid and account_id = ${accountId}::uuid
        returning assignment_id, created_at, updated_at, granted_by, source
      `);
    } catch (err) {
      // The identity index: this edit would collide with an assignment the
      // principal already holds. Revoke one of them instead of merging silently.
      if ((err as { code?: string })?.code === '23505') {
        throw new HTTPException(409, {
          message: 'this principal already holds that role at that scope',
        });
      }
      throw err;
    }
    const raw = (updated as unknown as Record<string, unknown>[])[0];
    if (!raw) throw new HTTPException(404, { message: 'assignment not found' });
    await keepAgentDefaultExclusive(writer, accountId, { ...existing, roleId: role.roleId, roleKey: role.key, roleIsSystem: role.isSystem });
    return raw;
  });

  const row: AssignmentRow = {
    ...existing,
    roleId: role.roleId,
    roleKey: role.key,
    roleIsSystem: role.isSystem,
    scopeType,
    scopeId,
    expiresAt: input.expiresAt ?? null,
    updatedAt: new Date(raw.updated_at as string),
  };
  await bustCachesFor({ type: existing.principalType as PrincipalRef['type'], id: existing.principalId }, scopeId);
  await bustCachesFor({ type: existing.principalType as PrincipalRef['type'], id: existing.principalId }, existing.scopeId);
  await audit(writer, accountId, 'iam.assignment.granted', assignmentId, describe(existing, existing.roleKey), describe(row, role.key));
  if (isAccountOwnerRow(existing) && !isAccountOwnerRow(row)) {
    await clearSuperAdminAfterOwnerLoss(writer, accountId, existing.principalId);
  }
  // The old role and scope are what the edit can take away.
  await followAssignment(existing);
  return row;
}

/**
 * Revoke one assignment. The last-owner guard lives HERE, not in six route
 * handlers: an account must never reach zero live owners.
 */
export async function revokeAssignment(
  writer: Writer,
  accountId: string,
  assignmentId: string,
  /**
   * `skipWriterAuthz` is for a route that has ALREADY asserted its own, DIFFERENT
   * permission for this revoke — `policy.delete` on the legacy policies routes,
   * `project.members.manage` on the resource-grant route. Re-deriving the
   * grant-side action here would demand `policy.create` of a caller the route
   * deliberately let through on `policy.delete`. The writer is still carried so
   * the audit event names a person instead of the system.
   */
  opts: { skipWriterAuthz?: boolean } = {},
): Promise<AssignmentRow> {
  refuseImpersonatedWriter(writer, accountId);
  const [existing] = await listAssignmentsById(accountId, assignmentId);
  if (!existing) throw new HTTPException(404, { message: 'assignment not found' });

  const role = {
    roleId: existing.roleId,
    key: existing.roleKey,
    scopeType: existing.scopeType as ScopeType,
    isSystem: existing.roleIsSystem,
  };
  if (!opts.skipWriterAuthz) {
    await assertWriterMayAssign(
      writer,
      accountId,
      role,
      existing.scopeType as ScopeType,
      existing.scopeId,
      existing.objectType,
    );
  }
  await agentRoleWrite(accountId, existing, async () => {
    await assertStillInAccount(accountId, assignmentId);
    await assertAgentRoleWrite(writer, accountId, existing, [existing.assignmentId]);
    await assertNotLastOwner(accountId, existing);
    await assertNotLastMembership(accountId, existing);

    // ONE row, in ONE store. Until the cutover this had to delete a legacy mirror
    // row as well, or a later UPDATE of it — from a pre-cutover replica or a
    // support script — would have re-derived the assignment this call just
    // revoked. `project_members`, `project_group_grants`, `iam_policies` and
    // `iam_resource_grants` are VIEWS over this table now, so deleting the row
    // deletes the legacy row: they are the same row.
    await db.delete(roleAssignments).where(and(eq(roleAssignments.assignmentId, assignmentId), eq(roleAssignments.accountId, accountId)));
  });

  await bustCachesFor(
    { type: existing.principalType as PrincipalRef['type'], id: existing.principalId },
    existing.scopeId,
  );
  await audit(writer, accountId, 'iam.assignment.revoked', assignmentId, describe(existing, existing.roleKey), null);
  if (isAccountOwnerRow(existing)) await clearSuperAdminAfterOwnerLoss(writer, accountId, existing.principalId);
  await followAssignment(existing);

  return existing;
}

/**
 * After an assignment write or lapse that can take a right away: the boxes
 * that hold the project folder in its scope come in line now (drives/service.ts
 * `followAccessChange`). An object assignment decides no action the folder's
 * level asks: those name the project, never a resource of it.
 *
 * A config grant to an agent (`object_type = 'config'`, a service account),
 * or a role on an agent's service account in a workspace: in view mode the
 * agent's view of the config moves, so its running boxes converge
 * ({@link followConfigView}, Drive-style Access Plan A5.2, trap T26). A
 * person's config grant moves no view (AD12: a session reaches no grant to
 * its person).
 */
export async function followAssignment(row: {
  accountId: string;
  scopeType: string;
  scopeId: string | null;
  objectType: string | null;
  principalType?: string;
}): Promise<void> {
  const view = configViewProjectOf(row);
  if (view) followConfigView(view);
  if (row.objectType !== null) return;
  // Loaded here: the drive service imports this module.
  const { followAccessChange } = await import('../drives/service');
  await followAccessChange(row.scopeType === 'project' && row.scopeId ? { projectId: row.scopeId } : { accountId: row.accountId });
}

/**
 * The project whose agents' views `row` can move, or null: a config grant to
 * an agent's service account, or a role on one in a workspace. A person's row
 * moves no view (AD12).
 */
export function configViewProjectOf(row: { scopeType: string; scopeId: string | null; objectType: string | null; principalType?: string }): string | null {
  if (row.scopeType !== 'project' || !row.scopeId) return null;
  // A general access row (AD40) moves the view of a session that acts as its person (`view:*`): it stands in their rule.
  if (isConfigGeneralRow(row)) return row.scopeId;
  if (row.principalType !== 'service_account') return null;
  return row.objectType === null || row.objectType === 'config' ? row.scopeId : null;
}

/**
 * Converge the running boxes of `projectId` onto their views
 * (projects/lib/config-convergence-triggers.ts `notifyConfigViewChanged`:
 * one read of the project row, nothing more outside view mode). Inside a
 * transaction (a share, the seed, the grants a save keeps in line, all under
 * the config grant lock) it runs after the commit: the fan-out reads the
 * grants. Never throws.
 */
export function followConfigView(projectId: string): void {
  const notify = () => {
    // One notice per project for the rows one commit wrote (a seed writes several per agent).
    if (viewNoticesDue.has(projectId)) return;
    viewNoticesDue.add(projectId);
    setTimeout(() => {
      viewNoticesDue.delete(projectId);
      // Loaded on use: the project surface imports this module.
      void import('../projects/surface')
        .then(({ notifyConfigViewChanged }) => notifyConfigViewChanged(projectId, 'iam:assignment'))
        .catch(() => {});
    }, 0);
  };
  if (!database.afterDbCommit?.(notify)) notify();
}

// replica-local: the projects whose view notice waits for the next tick, after a commit; a notice of one replica fans out to every replica.
const viewNoticesDue = new Set<string>();

/**
 * Emit the revoke audit event for a row a caller deleted itself.
 *
 * The ONE legitimate use is a bulk offboarding that has ALREADY run its own
 * last-owner guard and must not run it again per row — SCIM deprovisioning,
 * which checks `isLastOwner` before it starts and would otherwise 409 on the
 * second-to-last owner's own removal. Everything else revokes through
 * `revokeAssignment`, which is where the guard lives.
 */
export async function auditAssignmentRevoked(
  writer: Writer,
  accountId: string,
  row: AssignmentRow,
): Promise<void> {
  await audit(writer, accountId, 'iam.assignment.revoked', row.assignmentId, describe(row, row.roleKey), null);
}

/**
 * Emit the audit event for an assignment that lapsed on its own. Called by the
 * expiry sweeper; the ROW is left in place, exactly as the current sweeper
 * leaves expired project_members rows, so the trail stays readable. Correctness
 * never depends on it — the engine filters `expires_at` in SQL.
 */
export async function auditAssignmentExpired(accountId: string, row: AssignmentRow): Promise<void> {
  await audit(SYSTEM_ACTOR, accountId, 'iam.assignment.expired', row.assignmentId, describe(row, row.roleKey), null);
}

// ─── Internals ──────────────────────────────────────────────────────────────

interface ResolvedRole {
  roleId: string;
  key: string;
  scopeType: ScopeType;
  isSystem: boolean;
}

async function resolveRole(accountId: string, input: AssignRoleInput): Promise<ResolvedRole> {
  if (input.roleId) {
    const [row] = await db
      .select({
        roleId: iamRoles.roleId,
        key: iamRoles.key,
        scopeType: iamRoles.scopeType,
        roleAccountId: iamRoles.accountId,
      })
      .from(iamRoles)
      .where(
        and(
          eq(iamRoles.roleId, input.roleId),
          or(isNull(iamRoles.accountId), eq(iamRoles.accountId, accountId)),
        ),
      )
      .limit(1);
    if (!row) throw new HTTPException(404, { message: 'role not found in this account' });
    return {
      roleId: row.roleId,
      key: row.key,
      scopeType: row.scopeType as ScopeType,
      isSystem: row.roleAccountId === null,
    };
  }
  if (!input.roleKey) throw new HTTPException(400, { message: 'roleId or roleKey is required' });
  const system = await loadSystemRoles();
  const scopeForKey = input.object ? 'project' : input.scope.type;
  const key = canonicalRoleKey(scopeForKey, input.roleKey);
  const role = system.byKey.get(`${scopeForKey}:${key}`);
  if (!role) {
    const known = [...system.byKey.keys()]
      .filter((k) => k.startsWith(`${scopeForKey}:`))
      .map((k) => k.slice(scopeForKey.length + 1))
      .sort()
      .join(', ');
    throw new HTTPException(400, {
      message: `unknown system role "${scopeForKey}:${input.roleKey}" — known ${scopeForKey} roles: ${known}`,
    });
  }
  return { roleId: role.roleId, key: role.key, scopeType: role.scopeType, isSystem: true };
}

/**
 * Fold a historical project-role name onto the seeded key.
 *
 * `viewer` and `user` were folded into `member`, and `editor` into `manager`,
 * but the names are still on the wire: published SDKs send them, the roles list
 * carries `builtin:user` as the project floor role's id, and the enum column
 * still holds the old labels. Every other write path in this API already folds
 * them (`normalizeProjectRole`); the canonical write path has to as well, or the
 * key a client reads back from `GET /iam/roles` is rejected by
 * `POST /iam/assignments`.
 */
function canonicalRoleKey(scopeType: ScopeType, key: string): string {
  if (scopeType !== 'project') return key;
  if (key === 'user' || key === 'viewer') return 'member';
  if (key === 'editor') return 'manager';
  return key;
}

/**
 * The principal has to EXIST.
 *
 * Without this a fabricated uuid produces a row that grants nothing and shows
 * up on every access screen as an unresolvable id — and for a `service_account`
 * principal it is worse than cosmetic: an id that does not exist today can be
 * MINTED later (agent identities are auto-provisioned by name), so a grant
 * planted against a guessed id would come alive when the agent is first
 * launched. `pending` is the one kind with nothing to check — its id is
 * `uuid5(lower(email))`, derived rather than stored.
 */
async function assertPrincipalExists(accountId: string, principal: PrincipalRef): Promise<void> {
  if (principal.type === 'pending') return;
  // `project` names the assignment's own scope, which `assertProjectInAccount`
  // already proved; `assertProjectPrincipalShape` proved the ids are equal.
  if (principal.type === 'project') return;

  // `role`: the role by its id, whichever account holds it; then the one
  // audience rule decides (`isConfigRoleAudience`, AD40). Anything else: 404.
  if (principal.type === 'role') {
    const [row] = await db
      .select({ accountId: iamRoles.accountId, key: iamRoles.key, scopeType: iamRoles.scopeType })
      .from(iamRoles)
      .where(eq(iamRoles.roleId, principal.id))
      .limit(1);
    if (!row || !isConfigRoleAudience(row, accountId)) throw new HTTPException(404, { message: 'principal_id is not a role this account may share with' });
    return;
  }

  if (principal.type === 'group') {
    const [row] = await db
      .select({ id: accountGroups.groupId })
      .from(accountGroups)
      .where(and(eq(accountGroups.groupId, principal.id), eq(accountGroups.accountId, accountId)))
      .limit(1);
    if (!row) throw new HTTPException(404, { message: 'principal_id is not a group in this account' });
    return;
  }

  if (principal.type === 'service_account') {
    const [row] = await db
      .select({ id: serviceAccounts.serviceAccountId })
      .from(serviceAccounts)
      .where(
        and(
          eq(serviceAccounts.serviceAccountId, principal.id),
          eq(serviceAccounts.accountId, accountId),
          eq(serviceAccounts.status, 'active'),
        ),
      )
      .limit(1);
    if (!row) {
      throw new HTTPException(404, {
        message: 'principal_id is not an active service account in this account',
      });
    }
    return;
  }

  // A user. Not "is a member of this account" — the FIRST account-scope
  // assignment is what makes them one, so that test would make membership
  // ungrantable. The auth user has to be real, which is the check that stops a
  // typo'd or fabricated id.
  const [row] = await db
    .select({ id: accountMembers.userId })
    .from(accountMembers)
    .where(and(eq(accountMembers.userId, principal.id), eq(accountMembers.accountId, accountId)))
    .limit(1);
  if (row) return;
  const authRows = await db.execute<{ id: string }>(
    sql`select id::text from auth.users where id = ${principal.id}::uuid limit 1`,
  );
  const found = (authRows as unknown as { rows?: Array<{ id: string }> }).rows ?? authRows;
  if ((found as Array<{ id: string }>).length === 0) {
    throw new HTTPException(404, { message: 'principal_id is not a known user' });
  }
}

/**
 * A `project` principal ("everyone with access to this project") exists only as
 * an OBJECT grant on its own project, carrying the permission-less
 * `agent-user` role. Anything else would hand a role to every member at once.
 * `role_assignments_project_principal_shape_check` is the same rule in storage.
 */
function assertProjectPrincipalShape(
  input: AssignRoleInput,
  role: ResolvedRole,
  scopeId: string | null,
): void {
  // A config grant at a folder role (Drive-style general access, AD40).
  const configRole = input.object?.type === 'config' && FOLDER_ROLE_KEYS.has(role.key);
  if (input.principal.type === 'role') {
    if (!input.object || !scopeId || !configRole) {
      throw new HTTPException(400, { message: "a 'role' principal is valid only as a config grant on a project: object type config, a folder role" });
    }
    return;
  }
  if (input.principal.type !== 'project') return;
  const objectRole = role.key === 'agent-user' || (input.object?.type === 'folder' && FOLDER_ROLE_KEYS.has(role.key)) || configRole;
  if (!input.object || !scopeId || input.principal.id !== scopeId || !objectRole) {
    throw new HTTPException(400, {
      message:
        "a 'project' principal is valid only as an object grant on its own project: object required, principal_id = scope_id, role agent-user (or a folder role on a folder or a config path)",
    });
  }
}

/**
 * The object must exist before a grant can name it. A `connection` grant names
 * one SHARED (`owner_type = 'project'`) account in this project: a private
 * account belongs to its owner and is never shared, and an id that names no row
 * would be a dead grant that comes alive if the id were ever reused.
 */
async function assertObjectAssignable(
  projectId: string,
  object: { type: ObjectType; id: string },
  privateConnectionOwnerId?: string,
  pendingSecretId?: string,
): Promise<void> {
  if (object.type === 'secret') {
    // A `secret` grant names one SHARED value by `secret_id` — the audience of
    // that value (projects/lib/secret-audience.ts). A personal override belongs
    // to its owner and has no audience.
    if (pendingSecretId && pendingSecretId === object.id) return;
    const result = await db.execute<{ found: number }>(sql`
      select 1 as found from kortix.project_secrets
      where secret_id::text = ${object.id}
        and project_id = ${projectId}::uuid
        and owner_user_id is null
      limit 1`);
    const rows = (result as unknown as { rows?: Array<{ found: number }> }).rows ?? result;
    if ((rows as Array<{ found: number }>).length === 0) {
      throw new HTTPException(404, { message: 'object_id is not a shared secret in this workspace' });
    }
    return;
  }
  if (object.type !== 'connection') return;
  // Raw SQL, not the `connectorConnections` table object: this module sits
  // under suites that stub `@kortix/db` with an explicit export list, and a new
  // named import there fails every one of them at link time.
  const result = await db.execute<{ found: number }>(sql`
    select 1 as found from kortix.connector_connections
    where connection_id::text = ${object.id}
      and project_id = ${projectId}::uuid
      and (owner_type = 'project'
           or (${privateConnectionOwnerId ?? null}::text is not null
               and owner_type = 'member'
               and owner_id = ${privateConnectionOwnerId ?? null}::text))
    limit 1`);
  const rows = (result as unknown as { rows?: Array<{ found: number }> }).rows ?? result;
  if ((rows as Array<{ found: number }>).length === 0) {
    throw new HTTPException(404, {
      message: 'object_id is not a shared connection in this workspace',
    });
  }
}

/**
 * Strix review 2 of PR6f (A2.12), the error code of a refused config row. A
 * config row (`object_type = 'config'`) is a config grant to a person, a team
 * or an agent, or a stored general access row (AD40). Only the Drive access
 * routes change one (`PUT /v1/drives/:driveId/access`, `DELETE
 * /v1/drives/:driveId/access/:grantId`). They ask manage at the path or a
 * workspace owner or admin (AD18, AD38), refuse a session and a key outside its
 * scope, and write under the config grant lock (`withConfigGrantLock`). The
 * generic assignment routes would ask `project.members.manage`, which a project
 * Manager holds with only write on `/Config/skills` and `/Config`. So
 * {@link assertWriterMayAssign} refuses a config row to every writer, an owner
 * too (fail closed): grant, update and revoke. `SYSTEM_ACTOR` and the
 * `skipWriterAuthz` callers (the Drive routes' own writes, the seed, the
 * upkeep) never reach the check. No config row exists with `path_access` off.
 */
export const CONFIG_ACCESS_VIA_DRIVE = 'config_access_via_drive';

/**
 * Drive-style Access Plan A2.14, the error code of a refused Files folder row
 * (`object_type = 'folder'`): a person's own folder (`/Users/<name>`), a
 * private channel folder's member grant, a share with an agent, a person or a
 * team. Only the Drive access routes change one (`PUT /v1/drives/:driveId/access`,
 * `DELETE /v1/drives/:driveId/access/:grantId`), with the folder rules: a
 * project admin manages every folder but a private channel's, and people's own
 * folders only with oversight (drives/folders.ts). The generic assignment
 * routes would ask `project.members.manage` only. So
 * {@link assertWriterMayAssign} refuses a folder row to every writer, an owner
 * too (fail closed), with `path_access` off and on: grant, update and revoke,
 * as it refuses a config row ({@link CONFIG_ACCESS_VIA_DRIVE}). `SYSTEM_ACTOR`
 * and the `skipWriterAuthz` callers (the Drive service's own writes, removing
 * a person from a project) never reach the check; removing a person from the
 * account and deleting a team delete their rows without it.
 */
export const FOLDER_ACCESS_VIA_DRIVE = 'folder_access_via_drive';

/** A row this writer may not change here: 403 with `code`. */
function refuseRow(code: string, error: string): never {
  throw new HTTPException(403, {
    message: error,
    res: new Response(JSON.stringify({ error, code }), {
      status: 403,
      headers: { 'content-type': 'application/json' },
    }),
  });
}

/**
 * Whether `writer` may revoke and assign every role row (no object) the given
 * service accounts hold: the authority {@link assertWriterMayAssign} asks of
 * each row. A config save that renames an agent moves its roles to the new
 * name only then, and a new agent's identity drops an earlier agent's roles
 * only then (config-grant-upkeep.ts): the save itself needs only write on the
 * agent files, never the authority to move a custom role or a project
 * `manager` row. `SYSTEM_ACTOR` (Kortix itself) may. A writer that acts as an
 * agent changes no agent's role: it may only give `member` to identities that
 * hold none (no row, an expired row or `agent-default`).
 */
export async function writerMayChangeRolesOf(writer: Writer, accountId: string, serviceAccountIds: readonly string[]): Promise<boolean> {
  if (writer === SYSTEM_ACTOR || serviceAccountIds.length === 0) return true;
  const rows = await db
    .select({
      roleId: roleAssignments.roleId,
      key: iamRoles.key,
      roleScopeType: iamRoles.scopeType,
      roleAccountId: iamRoles.accountId,
      scopeType: roleAssignments.scopeType,
      scopeId: roleAssignments.scopeId,
      expiresAt: roleAssignments.expiresAt,
    })
    .from(roleAssignments)
    .innerJoin(iamRoles, eq(iamRoles.roleId, roleAssignments.roleId))
    .where(
      and(
        eq(roleAssignments.accountId, accountId),
        eq(roleAssignments.principalType, 'service_account'),
        inArray(roleAssignments.principalId, [...serviceAccountIds]),
        isNull(roleAssignments.objectType),
      ),
    );
  // An identity that holds no role (no row, an expired one, or `agent-default`) gets `member` from any writer: a
  // narrower reach than none. Only a person changes a role it holds ({@link assertAgentRoleWrite}).
  const now = Date.now();
  const held = rows.filter((row) => !(row.expiresAt !== null && row.expiresAt.getTime() <= now) && !(row.roleAccountId === null && row.key === AGENT_DEFAULT_ROLE_KEY));
  if (actsAsServiceAccount(writer)) return held.length === 0;
  for (const row of held) {
    const role: ResolvedRole = { roleId: row.roleId, key: row.key, scopeType: row.roleScopeType as ScopeType, isSystem: row.roleAccountId === null };
    try {
      await assertWriterMayAssign(writer, accountId, role, row.scopeType as ScopeType, row.scopeId, null);
    } catch (err) {
      if (err instanceof HTTPException && err.status === 403) return false;
      throw err;
    }
  }
  return true;
}

/**
 * The objectless rows of `input.principal` that a grant ends as a role: the
 * row the upsert overwrites, when the new row expires or is `agent-default`,
 * and every other system row at the scope when the grant is `exclusive`. A
 * grant whose new row is a role that does not expire ends none: the principal
 * keeps that one.
 */
async function rolesAGrantEnds(
  accountId: string,
  input: AssignRoleInput,
  role: ResolvedRole,
  scopeType: ScopeType,
  scopeId: string | null,
): Promise<string[]> {
  const holdsRole = !input.expiresAt && !(role.isSystem && role.key === AGENT_DEFAULT_ROLE_KEY);
  if (holdsRole) return [];
  const rows = await db
    .select({ assignmentId: roleAssignments.assignmentId, roleId: roleAssignments.roleId, isSystem: sql<boolean>`${iamRoles.accountId} is null` })
    .from(roleAssignments)
    .innerJoin(iamRoles, eq(iamRoles.roleId, roleAssignments.roleId))
    .where(
      and(
        eq(roleAssignments.accountId, accountId),
        eq(roleAssignments.principalType, input.principal.type),
        eq(roleAssignments.principalId, input.principal.id),
        eq(roleAssignments.scopeType, scopeType),
        scopeId === null ? isNull(roleAssignments.scopeId) : eq(roleAssignments.scopeId, scopeId),
        isNull(roleAssignments.objectType),
      ),
    );
  return rows.filter((r) => r.roleId === role.roleId || (input.exclusive && role.isSystem && r.isSystem)).map((r) => r.assignmentId);
}

/**
 * Before a custom role is deleted or its actions change: the rule of
 * {@link assertAgentRoleWrite} for every agent that holds it. Editing or
 * deleting the role changes those agents' roles, so a session that acts as an
 * agent is refused (403 {@link AGENT_ROLE_PERSON_ONLY}). A delete ends the
 * role's rows: an agent it leaves with no role needs a writer who holds every
 * action an agent may hold (403 `grant_exceeds_own_access`). A role no agent
 * holds asks nothing.
 */
export async function assertRoleChangeKeepsAgentRoles(writer: Writer, accountId: string, roleId: string, change: 'delete' | 'edit'): Promise<void> {
  if (writer === SYSTEM_ACTOR) return;
  const rows = await db
    .select({ assignmentId: roleAssignments.assignmentId, principalId: roleAssignments.principalId })
    .from(roleAssignments)
    .where(
      and(
        eq(roleAssignments.accountId, accountId),
        eq(roleAssignments.roleId, roleId),
        eq(roleAssignments.principalType, 'service_account'),
        isNull(roleAssignments.objectType),
        or(isNull(roleAssignments.expiresAt), gt(roleAssignments.expiresAt, sql`now()`)),
      ),
    );
  const byPrincipal = new Map<string, string[]>();
  for (const row of rows) byPrincipal.set(row.principalId, [...(byPrincipal.get(row.principalId) ?? []), row.assignmentId]);
  for (const [principalId, ids] of byPrincipal) {
    await assertAgentRoleWrite(writer, accountId, { principalType: 'service_account', principalId, objectType: null }, change === 'delete' ? ids : []);
  }
}

/** Error code: a session that acts as an agent asked to grant, change or revoke an agent's role, a person's step. */
export const AGENT_ROLE_PERSON_ONLY = 'agent_role_person_only';
/** `agent-default` given to a principal that is no agent's service account (400). */
export const AGENT_DEFAULT_AGENTS_ONLY = 'agent_default_agents_only';

/** True when `writer` acts as a service account: a governed or activated agent session, an agent or bot key, a `kortix_sa_` bearer. */
function actsAsServiceAccount(writer: Actor): boolean {
  return actingPrincipal(writer).type === 'service_account';
}

/**
 * `write` under the account's agent-role lock ({@link withAgentRoleLock}) when
 * it writes an agent's role row: the check in it ({@link assertAgentRoleWrite})
 * and the write commit as one. A person's row and an object grant take none.
 */
function agentRoleWrite<T>(accountId: string, row: { principalType: string; objectType: string | null }, write: () => Promise<T>): Promise<T> {
  return row.principalType === 'service_account' && row.objectType === null ? withAgentRoleLock(accountId, write) : write();
}

/**
 * The rules of an agent's role (AD86): the roles its service account holds
 * with no object. A role is the agent's ceiling, and an agent that holds none
 * reaches the default ceiling, every action an agent may hold (`authorize`
 * step 5a). So:
 *   - only a person, or a session that acts as one, grants, changes or
 *     revokes an agent's role, its own or another's: for a session that acts
 *     as an agent it is a hand-off to a person (403 {@link AGENT_ROLE_PERSON_ONLY});
 *   - a write that leaves an agent that holds a role with none (`ending` names
 *     the rows it revokes, deletes with their role, overwrites or gives an
 *     expiry; `agent-default` and a row that expires count as none) asks the
 *     writer to hold every action an agent may hold, the rule of leaving
 *     kortix.yaml with no agent in its agents map (403 `grant_exceeds_own_access`).
 * A role row of a service account that is no agent (a bot, whose authority is
 * exactly its rows), an object grant, and `SYSTEM_ACTOR` ask nothing more here,
 * except that `agent-default` goes only to an agent (400
 * `agent_default_agents_only` for anyone else, every writer).
 */
async function assertAgentRoleWrite(
  writer: Writer,
  accountId: string,
  row: { principalType: string; principalId: string; objectType: string | null },
  ending: readonly string[] = [],
  /** The write gives the agent `agent-default`, the default reach: only a writer who holds every agent action may. */
  givesDefault = false,
): Promise<void> {
  if (row.objectType !== null) return;
  const [agent] =
    row.principalType === 'service_account'
      ? await db
          .select({ projectId: serviceAccounts.projectId, agentName: serviceAccounts.agentName })
          .from(serviceAccounts)
          .where(and(eq(serviceAccounts.serviceAccountId, row.principalId), eq(serviceAccounts.accountId, accountId)))
          .limit(1)
      : [];
  if (!agent?.agentName || !agent.projectId) {
    // `agent-default` names an agent's default reach. On anyone else it grants nothing (iam/authorize.ts skips it),
    // and its exclusivity would end their other roles: refused, for every writer.
    if (givesDefault) {
      throw new HTTPException(400, {
        message: AGENT_DEFAULT_AGENTS_ONLY,
        res: new Response(
          JSON.stringify({
            error: 'The role Default for agents is the default reach of an agent: give it only to an agent\'s service account. Pick another role for a person, a team or a service account that is no agent.',
            code: AGENT_DEFAULT_AGENTS_ONLY,
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        ),
      });
    }
    return;
  }
  if (writer === SYSTEM_ACTOR) return;
  if (actsAsServiceAccount(writer)) {
    refuseRow(
      AGENT_ROLE_PERSON_ONLY,
      `Changing the role of agent "${agent.agentName}" is a person's step: an agent's role is its ceiling. Ask a person who holds workspace.members.manage to change it on the agent's page, or with POST and DELETE /v1/accounts/:accountId/iam/assignments.`,
    );
  }
  if (givesDefault) await assertMayLeaveAgentWithoutRole(writer, agent.projectId, agent.agentName, 'give');
  if (ending.length === 0) return;
  // With `path_access` on in a marked workspace, an agent left with no role is a member (agent-default-role.ts
  // `agentMemberFallback`): ending a role only narrows it. My Kortix never falls back, and off (or not marked yet) no
  // role is the default reach: there the last role ends only for a writer who holds that reach.
  if (!isMyKortixAgentName(agent.agentName) && (await agentMemberFallbackOn(agent.projectId))) return;
  const roles = await db
    .select({ assignmentId: roleAssignments.assignmentId, expiresAt: roleAssignments.expiresAt })
    .from(roleAssignments)
    .innerJoin(iamRoles, eq(iamRoles.roleId, roleAssignments.roleId))
    .where(
      and(
        eq(roleAssignments.accountId, accountId),
        eq(roleAssignments.principalType, 'service_account'),
        eq(roleAssignments.principalId, row.principalId),
        isNull(roleAssignments.objectType),
        or(isNull(roleAssignments.expiresAt), gt(roleAssignments.expiresAt, sql`now()`)),
        or(sql`${iamRoles.accountId} is not null`, ne(iamRoles.key, AGENT_DEFAULT_ROLE_KEY)),
      ),
    );
  if (roles.length === 0 || roles.some((r) => !ending.includes(r.assignmentId) && r.expiresAt === null)) return;
  await assertMayLeaveAgentWithoutRole(writer, agent.projectId, agent.agentName);
}

/**
 * A change that gives agent `agentName` of `projectId` the default reach
 * ({@link AGENT_DEFAULT_CEILING}) needs a writer who holds every action of it.
 * `give`: the `agent-default` role. `leave`: with `path_access` off, a change
 * that leaves the agent with no role (a revoke, an expiry, a role delete, a
 * project transfer that drops a custom role), which reads as that reach.
 * Otherwise 403 `grant_exceeds_own_access`.
 */
export async function assertMayLeaveAgentWithoutRole(writer: Writer, projectId: string, agentName: string, why: 'leave' | 'give' = 'leave'): Promise<void> {
  if (writer === SYSTEM_ACTOR) return;
  for (const action of AGENT_DEFAULT_CEILING) {
    if (await callerMayGive(writer, projectId, action)) continue;
    throw buildDenialError(
      action,
      'grant_exceeds_own_access',
      why === 'give'
        ? `You do not hold ${toWorkspaceAction(action)} yourself, so you cannot give agent "${agentName}" the role Default for agents: it reaches every action an agent may hold. Only a writer that holds every agent action may.`
        : `You do not hold ${toWorkspaceAction(action)} yourself, so you cannot leave agent "${agentName}" with no role: an agent with no role reaches every action an agent may hold. Give it another role first. Only a writer that holds every agent action may.`,
    );
  }
}

/**
 * A transfer makes the workspace the target account's one workspace, and an
 * agent of a workspace that is its account's one acts on that account: an
 * agent at the default reach (`agent-default`, or no role where the member
 * fallback does not apply, My Kortix always) then holds every account action
 * an agent may hold there. So the caller must hold each of them in the target
 * account (of the built-in roles, `owner`), else 403
 * `grant_exceeds_own_access` names the first one missing. The project actions
 * of the ceiling stay on the same workspace, so they are not asked here.
 */
export async function assertMayBringAgentsInto(target: Actor): Promise<void> {
  for (const action of AGENT_DEFAULT_CEILING) {
    const verdict = await authorize(target, action);
    if (verdict.allowed || verdict.reason === 'project_target_required') continue;
    throw buildDenialError(
      action,
      'grant_exceeds_own_access',
      `You do not hold ${toWorkspaceAction(action)} in the target account, so you cannot move this workspace there: its agents act on the account that holds it, and an agent at the default reach holds every action an agent may hold. Ask an owner of the target account to move it.`,
    );
  }
}

/**
 * `agent-default` is exclusive on an agent (AD86): after `kept` (an
 * objectless row of an agent's service account) is written, a `kept` of
 * `agent-default` ends the agent's other role rows, and any other `kept`
 * ends its `agent-default` rows. So no revoke of a role reveals the default
 * reach behind it. Each row that goes is audited. Returns the number removed.
 */
async function keepAgentDefaultExclusive(writer: Writer, accountId: string, kept: AssignmentRow): Promise<number> {
  if (kept.principalType !== 'service_account' || kept.objectType !== null) return 0;
  const keptIsDefault = kept.roleIsSystem && kept.roleKey === AGENT_DEFAULT_ROLE_KEY;
  const rows = await listAssignments({ accountId, principal: { type: 'service_account', id: kept.principalId }, liveOnly: false });
  const gone = rows.filter(
    (row) =>
      row.assignmentId !== kept.assignmentId &&
      row.objectType === null &&
      (keptIsDefault || (row.roleIsSystem && row.roleKey === AGENT_DEFAULT_ROLE_KEY)),
  );
  if (gone.length === 0) return 0;
  // Ending a role is a revoke: the writer may assign each role that goes (`revokeAssignment` asks the same). The
  // `agent-default` rows another role replaces only narrow the agent to what the writer just gave it.
  if (keptIsDefault) {
    for (const row of gone) {
      await assertWriterMayAssign(
        writer,
        accountId,
        { roleId: row.roleId, key: row.roleKey, scopeType: row.scopeType as ScopeType, isSystem: row.roleIsSystem },
        row.scopeType as ScopeType,
        row.scopeId,
        row.objectType,
      );
    }
  }
  await db.delete(roleAssignments).where(inArray(roleAssignments.assignmentId, gone.map((row) => row.assignmentId)));
  for (const row of gone) await audit(writer, accountId, 'iam.assignment.revoked', row.assignmentId, describe(row, row.roleKey), null);
  return gone.length;
}

/**
 * May this writer hand out this role, here?
 *
 * The action is chosen by WHAT is being granted, so the ceiling cannot be
 * side-stepped by picking a different route:
 *   config assignment          -> refused: the Drive access routes only
 *                                 ({@link CONFIG_ACCESS_VIA_DRIVE})
 *   folder assignment          -> refused: the Drive access routes only
 *                                 ({@link FOLDER_ACCESS_VIA_DRIVE})
 *   connection assignment      -> project.connector.connections.manage on that
 *                                 project (the same leaf that creates, revokes
 *                                 and re-credentials a shared account)
 *   other object assignment    -> project.members.manage on that project
 *   system role, project scope -> project.members.manage on that project
 *   system role, account scope -> member.update  (it re-parents who is admin)
 *   custom role, any scope     -> policy.create
 */
async function assertWriterMayAssign(
  writer: Writer,
  accountId: string,
  role: ResolvedRole,
  scopeType: ScopeType,
  scopeId: string | null,
  objectType: string | null,
): Promise<void> {
  if (writer === SYSTEM_ACTOR) return;
  if (objectType === 'config') {
    refuseRow(
      CONFIG_ACCESS_VIA_DRIVE,
      'Change or remove access to a config path with PUT or DELETE /v1/drives/:driveId/access: both need manage at the path.',
    );
  }
  if (objectType === 'folder') {
    refuseRow(
      FOLDER_ACCESS_VIA_DRIVE,
      'Remove access to a Files folder with DELETE /v1/drives/:driveId/access/:grantId, or change it with PUT /v1/drives/:driveId/access: both need manage at the folder.',
    );
  }
  const projectObj: Obj = scopeId ? { type: 'project', id: scopeId } : { type: 'account' };
  // Who may use a secret value or a connector account: the same permission
  // for a person and for an agent session acting for one (the person's role ∩
  // the agent's grant). An agent widens an audience only when its grant holds
  // the permission a person gave it.
  if (objectType === 'secret') {
    await assertAuthorized(writer, 'project.secret.write', projectObj);
    return;
  }
  if (objectType === 'connection') {
    await assertAuthorized(writer, 'project.connector.connections.manage', projectObj);
    return;
  }
  if (objectType !== null || (role.isSystem && scopeType === 'project')) {
    await assertAuthorized(writer, 'project.members.manage', projectObj);
    return;
  }
  if (role.isSystem && scopeType === 'account') {
    await assertAuthorized(writer, 'member.update', { type: 'account' });
    // The owner ceiling. `member.update` is admin-tier; granting or revoking
    // `owner` is not. `PATCH /accounts/:id/members/:userId` asserts the same
    // action, and every assignment write (grant, update, revoke) passes
    // through here, so no route reaches an owner row with less.
    if (role.key === 'owner') {
      await assertAuthorized(writer, 'member.super_admin.grant', { type: 'account' });
    }
    return;
  }
  await assertAuthorized(writer, 'policy.create', { type: 'account' });
}

/**
 * A built-in ACCOUNT role (owner / admin / member) is held by a person. The
 * engine (`resolvePrincipal`) would honor one on a group and hand every member
 * of that group the tier, but `accountRoleFor` reads only `user` rows. The
 * member list, the badges and every `getMembership` check would still say
 * "member" while the person acts as an owner. Refuse the row instead of
 * creating a role nobody can see. SYSTEM_ACTOR is exempt: internal writers
 * choose their own principals.
 */
function assertAccountRoleHolder(
  writer: Writer,
  role: ResolvedRole,
  scopeType: ScopeType,
  principal: PrincipalRef,
): void {
  if (writer === SYSTEM_ACTOR) return;
  if (!role.isSystem || scopeType !== 'account') return;
  if (principal.type === 'user' || principal.type === 'pending') return;
  throw new HTTPException(400, {
    message: `an account role ("${role.key}") is held by a person, not a ${principal.type}; give the group a role with scope type "project" or a custom role instead`,
  });
}

/**
 * The escalation ceiling, now a column instead of a hardcoded Set.
 *
 * `NON_DELEGABLE_ACTIONS` (17 actions) is the only thing stopping an account
 * admin — who already holds role.create + policy.create — from minting a role
 * carrying owner-only powers, binding themselves to it, and becoming an owner
 * in all but name. It used to be enforced only at role-CREATE time; enforcing
 * it again at ASSIGN time closes the case where the role predates the ceiling.
 * System roles are exempt: they ARE the ceiling.
 */
async function assertDelegable(role: ResolvedRole): Promise<void> {
  if (role.isSystem) return;
  const catalog = await loadPermissionCatalog();
  const rows = await db
    .select({ action: iamRoleActions.action })
    .from(iamRoleActions)
    .where(eq(iamRoleActions.roleId, role.roleId));
  const forbidden = rows
    .map((r) => storedAction(r.action))
    .filter((a) => catalog.byAction.get(a)?.delegable === false);
  if (forbidden.length > 0) {
    throw new HTTPException(403, {
      message: `role "${role.key}" cannot be assigned: it carries non-delegable permission(s) ${forbidden.sort().join(', ')}`,
    });
  }
}

/**
 * A project-scoped assignment belongs to the project's own account.
 *
 * The writer is authorized against the account in the URL, and the engine
 * reads object grants and project roles by project id. A row written in one
 * account for a project of another would therefore act inside that other
 * account. The storage layer refuses the same row
 * (`role_assignments_project_account_guard`); this check answers with a 404
 * instead of a constraint error.
 */
async function assertProjectInAccount(accountId: string, projectId: string): Promise<void> {
  const [row] = await db
    .select({ projectId: projectsView.projectId })
    .from(projectsView)
    .where(and(eq(projectsView.projectId, projectId), eq(projectsView.accountId, accountId)))
    .limit(1);
  if (!row) throw new HTTPException(404, { message: 'Workspace not found' });
}

function isAccountOwnerRow(row: Pick<AssignmentRow, 'roleIsSystem' | 'roleKey' | 'scopeType' | 'principalType'>): boolean {
  return row.roleIsSystem && row.roleKey === 'owner' && row.scopeType === 'account' && row.principalType === 'user';
}

/**
 * Losing the owner role ends the super-admin bypass that came with it.
 *
 * Every account creator gets `is_super_admin`, and `authorize` allows a
 * super-admin every action before any role check. A demoted owner who kept the
 * flag kept every owner power, including re-granting `owner`. When a user holds
 * no live account-scope `owner` assignment any more, the flag is cleared in the
 * same call and the revoke is audited.
 */
async function clearSuperAdminAfterOwnerLoss(writer: Writer, accountId: string, userId: string): Promise<void> {
  const [stillOwner] = await db
    .select({ assignmentId: roleAssignments.assignmentId })
    .from(roleAssignments)
    .innerJoin(iamRoles, eq(iamRoles.roleId, roleAssignments.roleId))
    .where(
      and(
        eq(roleAssignments.accountId, accountId),
        eq(roleAssignments.principalType, 'user'),
        eq(roleAssignments.principalId, userId),
        accountScoped(),
        isNull(iamRoles.accountId),
        eq(iamRoles.key, 'owner'),
        or(isNull(roleAssignments.expiresAt), gt(roleAssignments.expiresAt, sql`now()`)),
      ),
    )
    .limit(1);
  if (stillOwner) return;
  const cleared = await db
    .update(accountMemberships)
    .set({ isSuperAdmin: false })
    .where(
      and(
        eq(accountMemberships.accountId, accountId),
        eq(accountMemberships.userId, userId),
        eq(accountMemberships.isSuperAdmin, true),
      ),
    )
    .returning({ userId: accountMemberships.userId });
  if (cleared.length === 0) return;
  invalidateIamCacheForUser(userId);
  try {
    await recordAuditEvent({
      accountId,
      actorUserId: writer === SYSTEM_ACTOR ? undefined : writer.userId,
      action: 'iam.member.super_admin.revoke',
      resourceType: 'account_member',
      resourceId: userId,
      before: { is_super_admin: true },
      after: { is_super_admin: false, reason: 'owner_role_removed' },
      ip: writer === SYSTEM_ACTOR ? null : (writer.ctx.ip ?? null),
      userAgent: null,
    });
  } catch (err) {
    console.error('[iam audit] failed to write super-admin revoke event', err);
  }
}

/**
 * An account must never reach zero live owners. The guard was six hand-written
 * `countOwners()` checks spread across members.ts, admin/index.ts and
 * scim/users.ts — one of which (SCIM `deprovisionMember`) is the only
 * membership-removal path with no `assertAuthorized` in front of it at all.
 */
async function assertNotLastOwner(accountId: string, row: AssignmentRow): Promise<void> {
  if (!row.roleIsSystem || row.roleKey !== 'owner' || row.scopeType !== 'account') return;
  const [{ remaining }] = await db
    .select({ remaining: sql<number>`count(*)::int` })
    .from(roleAssignments)
    .innerJoin(iamRoles, eq(iamRoles.roleId, roleAssignments.roleId))
    .where(
      and(
        eq(roleAssignments.accountId, accountId),
        accountScoped(),
        isNull(iamRoles.accountId),
        eq(iamRoles.key, 'owner'),
        ne(roleAssignments.assignmentId, row.assignmentId),
        or(isNull(roleAssignments.expiresAt), gt(roleAssignments.expiresAt, sql`now()`)),
      ),
    );
  if (remaining === 0) {
    throw new HTTPException(409, {
      message: 'this is the account’s last owner — promote another member to owner first',
    });
  }
}

/**
 * Removing a principal's LAST account-scope system role is offboarding, not a
 * role edit: it must also kill their PATs and live session tokens, release the
 * billing seat, and drop the `account_members` identity row. That whole
 * sequence lives on `DELETE /accounts/:accountId/members/:userId`.
 *
 * Doing it here would delete the assignment, leave the identity row behind, and
 * leave the removed member holding live tokens — a silent offboarding hole. So
 * this path refuses and names the one that does it completely.
 */
async function assertNotLastMembership(accountId: string, row: AssignmentRow): Promise<void> {
  if (!row.roleIsSystem || row.scopeType !== 'account' || row.principalType !== 'user') return;
  const [{ remaining }] = await db
    .select({ remaining: sql<number>`count(*)::int` })
    .from(roleAssignments)
    .innerJoin(iamRoles, eq(iamRoles.roleId, roleAssignments.roleId))
    .where(
      and(
        eq(roleAssignments.accountId, accountId),
        accountScoped(),
        eq(roleAssignments.principalType, 'user'),
        eq(roleAssignments.principalId, row.principalId),
        isNull(iamRoles.accountId),
        ne(roleAssignments.assignmentId, row.assignmentId),
        or(isNull(roleAssignments.expiresAt), gt(roleAssignments.expiresAt, sql`now()`)),
      ),
    );
  if (remaining === 0) {
    throw new HTTPException(409, {
      message:
        'this is the principal’s only account role — removing it removes their membership. Use DELETE /accounts/{accountId}/members/{userId}, which also revokes their tokens and releases the seat.',
    });
  }
}

/**
 * Drop every account-scope assignment a principal holds, without the guards.
 *
 * The ONE caller is membership removal (`DELETE /accounts/:id/members/:userId`
 * and `POST /accounts/:id/leave`), which has already run its own last-owner
 * check and already emitted the revoke audit events. The mirror trigger removes
 * these rows when the `account_members` row goes, but an assignment written
 * straight through `assignRole` has no legacy row behind it to fire on.
 */
export async function deleteAccountScopeAssignments(accountId: string, userId: string): Promise<void> {
  await db
    .delete(roleAssignments)
    .where(
      and(
        eq(roleAssignments.accountId, accountId),
        eq(roleAssignments.principalType, 'user'),
        eq(roleAssignments.principalId, userId),
        accountScopedNoJoin(),
      ),
    );
  invalidateIamCacheForUser(userId);
}

/**
 * The project-scope sibling of `deleteAccountScopeAssignments`. Keeps the
 * person's audience grants (`audience-grants.ts`): deleting the last one would
 * share an "Only you" value with the whole project. Keeps their own Files
 * folder grant (`own-folder-grant.ts`): offboarding hands the folder to an
 * owner through it, and it keeps the folder's name taken.
 */
export async function deleteProjectScopeAssignments(accountId: string, userId: string): Promise<void> {
  await db
    .delete(roleAssignments)
    .where(
      and(
        eq(roleAssignments.accountId, accountId),
        eq(roleAssignments.principalType, 'user'),
        eq(roleAssignments.principalId, userId),
        projectScopedNoJoin(),
        notAnAudienceGrant(),
        notAnOwnFolderGrant(),
      ),
    );
  invalidateIamCacheForUser(userId);
}

/**
 * 404 when assignment `assignmentId` is no longer a row of `accountId`. Run first under the agent-role lock: a
 * project transfer holds that lock while it moves the project's rows to another account, so a revoke or an edit
 * that read the row before the move never checks or writes the row the other account now holds.
 */
async function assertStillInAccount(accountId: string, assignmentId: string): Promise<void> {
  const [row] = await db
    .select({ assignmentId: roleAssignments.assignmentId })
    .from(roleAssignments)
    .where(and(eq(roleAssignments.assignmentId, assignmentId), eq(roleAssignments.accountId, accountId)))
    .limit(1);
  if (!row) throw new HTTPException(404, { message: 'assignment not found' });
}

async function listAssignmentsById(accountId: string, assignmentId: string): Promise<AssignmentRow[]> {
  const rows = await listAssignments({ accountId, liveOnly: false });
  return rows.filter((r) => r.assignmentId === assignmentId);
}

/**
 * Assignments by id, across accounts. The ONE caller is the expiry sweeper,
 * which claims rows account-agnostically and needs the role key to describe
 * them in the audit event.
 */
export async function listAssignmentsByIds(assignmentIds: string[]): Promise<AssignmentRow[]> {
  if (assignmentIds.length === 0) return [];
  const rows = await db
    .select({
      assignmentId: roleAssignments.assignmentId,
      accountId: roleAssignments.accountId,
      principalType: roleAssignments.principalType,
      principalId: roleAssignments.principalId,
      roleId: roleAssignments.roleId,
      roleKey: iamRoles.key,
      roleAccountId: iamRoles.accountId,
      roleScopeType: iamRoles.scopeType,
      scopeType: roleAssignments.scopeType,
      scopeId: roleAssignments.scopeId,
      objectType: roleAssignments.objectType,
      objectId: roleAssignments.objectId,
      expiresAt: roleAssignments.expiresAt,
      grantedBy: roleAssignments.grantedBy,
      source: roleAssignments.source,
      createdAt: roleAssignments.createdAt,
      updatedAt: roleAssignments.updatedAt,
    })
    .from(roleAssignments)
    .innerJoin(iamRoles, eq(iamRoles.roleId, roleAssignments.roleId))
    .where(inArray(roleAssignments.assignmentId, assignmentIds));
  return rows.map(asLegacyScope);
}

/**
 * One invalidation contract for one write path. A user principal busts its own
 * entries; a group principal fans out to its members, because each member's
 * effective role is derived from the group's assignments. An object assignment
 * additionally busts the project's object-grant memo, which is the one memo
 * that caches negatives.
 */
async function bustCachesFor(principal: PrincipalRef, scopeId: string | null): Promise<void> {
  if (principal.type === 'group') await invalidateIamCacheForGroup(principal.id);
  // A `project` or a `role` grant names no user; the project-resource bust below is its whole effect.
  else if (principal.type !== 'project' && principal.type !== 'role') invalidateIamCacheForUser(principal.id);
  if (scopeId) invalidateIamCacheForProjectResources(scopeId);
}

function writerUserId(writer: Writer): string | null {
  return writer === SYSTEM_ACTOR ? null : writer.userId;
}

function describe(row: Partial<AssignmentRow>, roleKey: string): Record<string, unknown> {
  return {
    assignment_id: row.assignmentId,
    principal_type: row.principalType,
    principal_id: row.principalId,
    role_id: row.roleId,
    role_key: roleKey,
    scope_type: row.scopeType,
    scope_id: row.scopeId ?? null,
    object_type: row.objectType ?? null,
    object_id: row.objectId ?? null,
    expires_at: row.expiresAt ?? null,
    source: row.source,
  };
}

async function audit(
  writer: Writer,
  accountId: string,
  action: 'iam.assignment.granted' | 'iam.assignment.revoked' | 'iam.assignment.expired',
  assignmentId: string,
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
): Promise<void> {
  try {
    await recordAuditEvent({
      accountId,
      actorUserId: writer === SYSTEM_ACTOR ? undefined : writer.userId,
      action,
      resourceType: 'role_assignment',
      resourceId: assignmentId,
      before,
      after,
      ip: writer === SYSTEM_ACTOR ? null : (writer.ctx.ip ?? null),
      userAgent: null,
    });
  } catch (err) {
    // An audit failure must never undo a mutation that already committed.
    console.error('[iam audit] failed to write assignment event', action, err);
  }
}

// ─── Pending (invitee) assignments ──────────────────────────────────────────

/**
 * A grant staged on an invitation, for an email with no Kortix user yet.
 *
 * `account_invitations.bootstrap_grants` is a jsonb blob nothing but the accept
 * path can read; as an assignment with `principal_type='pending'` the SAME
 * queries that answer "who has access to this project" see it, and the invite
 * is a first-class row in the one grant store instead of a side channel.
 *
 * The principal id is `uuid5(lower(email))`, so it is stable across invitations
 * and computable from the address alone — see `pendingPrincipalId`.
 */
export async function assignPendingProjectRole(
  accountId: string,
  email: string,
  input: { projectId: string; roleKey: string; expiresAt?: Date | null; grantedBy?: string | null },
): Promise<void> {
  await assignRole(SYSTEM_ACTOR, accountId, {
    principal: { type: 'pending', id: pendingPrincipalId(email) },
    roleKey: input.roleKey,
    scope: { type: 'project', id: input.projectId },
    expiresAt: input.expiresAt ?? null,
    source: 'invite',
  });
}

/** Drop staged grants for an email — the whole invitation, or one project. */
export async function revokePendingAssignments(
  accountId: string,
  email: string,
  projectId?: string,
): Promise<void> {
  const clauses = [
    eq(roleAssignments.accountId, accountId),
    eq(roleAssignments.principalType, 'pending'),
    eq(roleAssignments.principalId, pendingPrincipalId(email)),
  ];
  if (projectId) clauses.push(eq(roleAssignments.scopeId, projectId));
  await db.delete(roleAssignments).where(and(...clauses));
}

/**
 * Turn every staged grant for this email into a real one for this user.
 *
 * Called on EVERY accept, not only the first: acceptance is self-healing, and a
 * re-accept must re-assert grants a partial earlier run left behind.
 */
export async function convertPendingAssignments(
  accountId: string,
  email: string,
  userId: string,
): Promise<void> {
  const principalId = pendingPrincipalId(email);
  const staged = await listAssignments({
    accountId,
    principal: { type: 'pending', id: principalId },
    liveOnly: true,
  });
  for (const row of staged) {
    await assignRole(SYSTEM_ACTOR, accountId, {
      principal: { type: 'user', id: userId },
      roleId: row.roleId,
      scope: { type: row.scopeType as ScopeType, id: row.scopeId },
      ...(row.objectType && row.objectId
        ? { object: { type: row.objectType as ObjectType, id: row.objectId } }
        : {}),
      expiresAt: row.expiresAt,
      source: 'invite',
    });
  }
  await revokePendingAssignments(accountId, email);
}

/** Used by the expiry sweeper to find rows that lapsed since it last ran. */
export async function findExpiredAssignments(since: Date): Promise<AssignmentRow[]> {
  const rows = await db
    .select({
      assignmentId: roleAssignments.assignmentId,
      accountId: roleAssignments.accountId,
      principalType: roleAssignments.principalType,
      principalId: roleAssignments.principalId,
      roleId: roleAssignments.roleId,
      roleKey: iamRoles.key,
      roleAccountId: iamRoles.accountId,
      roleScopeType: iamRoles.scopeType,
      scopeType: roleAssignments.scopeType,
      scopeId: roleAssignments.scopeId,
      objectType: roleAssignments.objectType,
      objectId: roleAssignments.objectId,
      expiresAt: roleAssignments.expiresAt,
      grantedBy: roleAssignments.grantedBy,
      source: roleAssignments.source,
      createdAt: roleAssignments.createdAt,
      updatedAt: roleAssignments.updatedAt,
    })
    .from(roleAssignments)
    .innerJoin(iamRoles, eq(iamRoles.roleId, roleAssignments.roleId))
    .where(
      and(
        sql`${roleAssignments.expiresAt} is not null`,
        sql`${roleAssignments.expiresAt} <= now()`,
        sql`${roleAssignments.expiresAt} > ${since}`,
      ),
    );
  return rows.map(asLegacyScope);
}

/** Bulk principal lookup used by the read models (`GET /projects/:id/access`). */
export async function assignmentsForPrincipals(
  accountId: string,
  principals: PrincipalRef[],
): Promise<AssignmentRow[]> {
  if (principals.length === 0) return [];
  return listAssignments({ accountId, principals });
}

/** Every assignment on one project, for the project access read model. */
export async function assignmentsForProject(accountId: string, projectId: string): Promise<AssignmentRow[]> {
  return listAssignments({ accountId, scopeType: 'project', scopeId: projectId });
}

/** Every group id an assignment names, so the caller can resolve their members. */
export function groupPrincipalIds(rows: AssignmentRow[]): string[] {
  return [...new Set(rows.filter((r) => r.principalType === 'group').map((r) => r.principalId))];
}

/** Narrow a filter to a set of role ids — used by the roles-usage read model. */
export async function assignmentsForRoles(accountId: string, roleIds: string[]): Promise<AssignmentRow[]> {
  if (roleIds.length === 0) return [];
  const rows = await db
    .select({
      assignmentId: roleAssignments.assignmentId,
      accountId: roleAssignments.accountId,
      principalType: roleAssignments.principalType,
      principalId: roleAssignments.principalId,
      roleId: roleAssignments.roleId,
      roleKey: iamRoles.key,
      roleAccountId: iamRoles.accountId,
      roleScopeType: iamRoles.scopeType,
      scopeType: roleAssignments.scopeType,
      scopeId: roleAssignments.scopeId,
      objectType: roleAssignments.objectType,
      objectId: roleAssignments.objectId,
      expiresAt: roleAssignments.expiresAt,
      grantedBy: roleAssignments.grantedBy,
      source: roleAssignments.source,
      createdAt: roleAssignments.createdAt,
      updatedAt: roleAssignments.updatedAt,
    })
    .from(roleAssignments)
    .innerJoin(iamRoles, eq(iamRoles.roleId, roleAssignments.roleId))
    .where(and(eq(roleAssignments.accountId, accountId), inArray(roleAssignments.roleId, roleIds)));
  return rows.map(asLegacyScope);
}
