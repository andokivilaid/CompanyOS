/**
 * Drive-style Access Plan AD86: every agent holds a workspace role, like a
 * person (guest, member, manager, admin or a custom role).
 *
 * `agent-default` ("Agent default") is the system role of an agent nobody
 * gave a role: it holds the actions of `AGENT_DEFAULT_CEILING` (migration
 * 20261217033047000_agent_default_role.sql), the reach an agent with no role
 * has always had. The engine reads it as that default, not as a bound role:
 * it does not activate the service account (`loadServiceAccountActivation`)
 * and is no project role (`resolvePrincipalUncached`). So an agent that holds
 * it decides every action as an agent with no role: the launcher cap of an
 * ungoverned session and the account-scope reach stay. With `path_access` off,
 * no row and this row mean the same; the row makes the role explicit and
 * shows it in the picker. With it on, once the workspace is marked (its
 * agents hold explicit roles), the row is the only way to that reach: an
 * agent with no live row is a `member` ({@link agentMemberFallback}, fail
 * closed), so removing rows can only narrow an agent. My Kortix never falls
 * back: ending its last role asks what the flag off asks. `agent-default` is
 * exclusive: giving it replaces the agent's other roles and needs a writer
 * who holds every agent action, and giving a role drops it
 * (iam/assignments.ts).
 *
 * - A new agent with `path_access` on starts as `member` (`startNewAgentRole`),
 *   and a renamed one gets a copy of its role (`moveAgentRoles`) when the
 *   writer may assign it (`writerMayChangeRolesOf`); else the new name starts
 *   as a new agent. The old identity keeps its role either way. A name the
 *   base declares, a disabled agent too, is no new agent: its role stays.
 *   With the flag off, a new agent starts with no row, which reads as
 *   `agent-default`.
 * - The `path_access` switch writes the `agent-default` row for every agent
 *   of the workspace that holds no role (`bindAgentDefaultRolesFor`) and
 *   marks it, so nothing changes at the switch. `bindAgentDefaultRoles` (the
 *   `agent-role-backfill` worker job) does the same once for a workspace
 *   switched before that (until then the workspace reads as with the flag
 *   off: no row is the default reach, so the row it writes widens no agent),
 *   and writes the row for every agent with no role in a workspace not marked. It runs from new code, an hour after the worker
 *   starts, not from the migration: an older API replica reads any role row
 *   as a bound role (activated), and would have changed what those agents
 *   may do for the rollout minutes.
 */
import { sql } from 'drizzle-orm';
import { LEGACY_MY_KORTIX_AGENT_NAME, MY_KORTIX_AGENT_NAME, isMyKortixAgentName } from '@kortix/shared';
import { logger } from '../lib/logger';
import { resolveFeatureFlag } from '../feature-flags/registry';
import { db } from '../shared/db';
import * as database from '../shared/db';
import { invalidateIamCacheForUsers } from './cache-invalidation';

/** The key of the system role an agent holds when nobody gave it one. */
export const AGENT_DEFAULT_ROLE_KEY = 'agent-default';

/**
 * The project metadata key the backfill sets when it gave every agent of a
 * workspace with `path_access` on that held no role its explicit
 * `agent-default` row ({@link bindAgentDefaultRolesFor}). After it, an agent
 * with no row there is a `member` ({@link agentMemberFallback}), and the
 * daily job leaves the workspace alone: it never gives a revoked agent the
 * default reach back.
 */
export const AGENT_ROLES_BACKFILLED_KEY = 'agent_roles_backfilled_at';

/** Whether `metadata` (a project's) carries the backfill marker ({@link AGENT_ROLES_BACKFILLED_KEY}). */
function agentRolesBackfilled(metadata: unknown): boolean {
  return metadata !== null && typeof metadata === 'object' && Boolean((metadata as Record<string, unknown>)[AGENT_ROLES_BACKFILLED_KEY]);
}

/**
 * Whether an agent of a workspace with no role row is a `member` there
 * ({@link agentMemberFallback}): `path_access` resolves on and the workspace
 * is marked, so its agents hold explicit roles (the switch, or the backfill
 * job for a workspace switched before it). Until then an agent with no row
 * keeps the default reach, and ending its last role needs a writer who holds
 * every agent action, as with the flag off. False for a project that is gone.
 */
export async function agentMemberFallbackOn(projectId: string): Promise<boolean> {
  const rows = (await db.execute(sql`select metadata from kortix.projects where project_id = ${projectId}`)) as unknown as Array<{ metadata: unknown }>;
  return rows.length > 0 && resolveFeatureFlag(rows[0]!.metadata, 'path_access') && agentRolesBackfilled(rows[0]!.metadata);
}

/**
 * AD86, fail closed. With `path_access` on, once the workspace is marked
 * ({@link agentMemberFallbackOn}), an agent that holds no live role row (none,
 * only expired ones, only object grants) acts as `member` of its workspace,
 * never with the default reach. Only an explicit `agent-default`
 * row gives that reach, and giving one needs a writer who holds every agent
 * action (iam/assignments.ts). So a revoke, an expiry, a role delete, a
 * transfer, a rename or two writes at once can only narrow an agent to
 * member. With the flag off nothing changes: no row is the default reach.
 * My Kortix acts within its person's reach and never falls back, nor does a
 * service account that is no agent (a bot). Returns the workspace (project
 * id) the agent is member of, or null.
 */
export async function agentMemberFallback(serviceAccountId: string, accountId: string): Promise<string | null> {
  const rows = (await db.execute(sql`
    select sa.project_id, sa.agent_name, p.metadata
      from kortix.service_accounts sa
      join kortix.projects p on p.project_id = sa.project_id
     where sa.service_account_id = ${serviceAccountId}
       and sa.account_id = ${accountId}
       and sa.status = 'active'
       and sa.agent_name is not null
       and not exists (
         select 1 from kortix.role_assignments ra
          where ra.account_id = sa.account_id
            and ra.principal_type = 'service_account'
            and ra.principal_id = sa.service_account_id
            and ra.object_type is null
            and (ra.expires_at is null or ra.expires_at > now()))`)) as unknown as Array<{ project_id: string; agent_name: string; metadata: unknown }>;
  const row = rows[0];
  if (!row || isMyKortixAgentName(row.agent_name) || !resolveFeatureFlag(row.metadata, 'path_access') || !agentRolesBackfilled(row.metadata)) return null;
  return row.project_id;
}

/**
 * The lock every write of an agent's role rows takes first: one per account,
 * held to the commit. A person's row takes none.
 */
export const agentRoleLock = (accountId: string) => sql`select pg_advisory_xact_lock(hashtextextended(${`agent-roles:${accountId}`}, 0))`;

/**
 * `action` in one transaction that holds the account's agent-role lock
 * ({@link agentRoleLock}). The check of a write that can end an agent's role
 * (iam/assignments.ts `assertAgentRoleWrite`) and the write commit as one: two
 * concurrent revokes of an agent's two roles never both read the other row as
 * still there.
 */
export async function withAgentRoleLock<T>(accountId: string, action: () => Promise<T>): Promise<T> {
  const run = async () => {
    await db.execute(agentRoleLock(accountId));
    return action();
  };
  return database.withDbTransaction ? database.withDbTransaction(run) : run();
}

/** Rows one backfill statement writes, at most. */
const BACKFILL_BATCH = 200;

/** Is `key` (a system role's key) the `agent-default` role? */
export function isAgentDefaultRoleKey(key: string | null | undefined): boolean {
  return key === AGENT_DEFAULT_ROLE_KEY;
}

/**
 * A new agent's role (AD86), where `path_access` is on: `member`, and only
 * that. The caller decides "new": an agent file a save adds, for a name the
 * config did not declare before, enabled or disabled (config-grant-upkeep.ts),
 * or a rename whose writer may not move the old roles. Its service account
 * may hold roles from an earlier agent of the same name: they go, as its
 * config grants do (T16). With the flag off nothing is written: the agent
 * holds no role, which reads as `agent-default` (the backfill writes that
 * row). My Kortix holds none: it acts within its person's reach. Never
 * throws: a failed write leaves the agent on the default ceiling, the reach a
 * new agent had before this change, and logs the error.
 */
export async function startNewAgentRole(args: { accountId: string; projectId: string; agentName: string; serviceAccountId: string }): Promise<void> {
  if (isMyKortixAgentName(args.agentName)) return;
  try {
    await db.transaction(async (tx) => {
      await tx.execute(agentRoleLock(args.accountId));
      await tx.execute(sql`
        delete from kortix.role_assignments
         where account_id = ${args.accountId}
           and principal_type = 'service_account'
           and principal_id = ${args.serviceAccountId}
           and object_type is null`);
      await tx.execute(sql`
        insert into kortix.role_assignments
          (account_id, principal_type, principal_id, role_id, scope_type, scope_id, source)
        select ${args.accountId}, 'service_account', ${args.serviceAccountId}, r.role_id, 'project', ${args.projectId}, 'system'
          from kortix.roles r
         where r.account_id is null and r.key = 'member' and r.scope_type = 'project'
        on conflict do nothing`);
    });
    invalidateIamCacheForUsers([args.serviceAccountId]);
  } catch (err) {
    logger.error('[agent-role] could not give a new agent the member role; it keeps the default ceiling', {
      projectId: args.projectId,
      agentName: args.agentName,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Whether an agent's service account holds a live role: an objectless row of
 * any role but `agent-default`, which reads as no role (the engine's
 * activation, `actor.ts`). A rename moves roles only from an identity that
 * holds one (config-grant-upkeep.ts); else the new name starts as member.
 */
export async function agentHoldsRole(accountId: string, serviceAccountId: string): Promise<boolean> {
  const rows = (await db.execute(sql`
    select 1 as held
      from kortix.role_assignments ra
      join kortix.roles r on r.role_id = ra.role_id
     where ra.account_id = ${accountId}
       and ra.principal_type = 'service_account'
       and ra.principal_id = ${serviceAccountId}
       and ra.object_type is null
       and (ra.expires_at is null or ra.expires_at > now())
       and not (r.account_id is null and r.key = ${AGENT_DEFAULT_ROLE_KEY})
     limit 1`)) as unknown as Array<{ held: number }>;
  return rows.length > 0;
}

/**
 * A renamed agent keeps its role (AD86), where `path_access` is on: copies of
 * the live roles of the old name's service account (`from`) replace those of
 * the new name's (`to`, a name the base did not declare). Otherwise a rename
 * would drop a role and read as `agent-default`, a wider reach, for anyone who
 * may rename the file. The old identity keeps its own rows: a session that
 * still runs as it keeps its role, never the wider default (a removed agent's
 * identity keeps its rows the same way). The caller copies them only when
 * `from` holds a role (`agentHoldsRole`) and the writer may change the rows of
 * both identities (`writerMayChangeRolesOf`): renaming an agent never hands a
 * custom role or a `manager` row to a name the writer picked. Object grants
 * are no role and stay (config-grant-upkeep.ts moves those). Never throws; a
 * failure is logged.
 */
export async function moveAgentRoles(args: { accountId: string; projectId: string; from: string | null; to: string }): Promise<void> {
  if (args.from === args.to) return;
  try {
    await db.transaction(async (tx) => {
      await tx.execute(agentRoleLock(args.accountId));
      await tx.execute(sql`
        delete from kortix.role_assignments
         where account_id = ${args.accountId}
           and principal_type = 'service_account'
           and principal_id = ${args.to}
           and object_type is null`);
      if (!args.from) return;
      await tx.execute(sql`
        insert into kortix.role_assignments
          (account_id, principal_type, principal_id, role_id, scope_type, scope_id, expires_at, granted_by, source)
        select account_id, principal_type, ${args.to}, role_id, scope_type, scope_id, expires_at, granted_by, source
          from kortix.role_assignments
         where account_id = ${args.accountId}
           and principal_type = 'service_account'
           and principal_id = ${args.from}
           and object_type is null
           and (expires_at is null or expires_at > now())
        on conflict do nothing`);
    });
    invalidateIamCacheForUsers([args.to]);
  } catch (err) {
    logger.error('[agent-role] could not move a renamed agent\'s roles', {
      projectId: args.projectId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** The agents (no My Kortix, no bot) that hold no live role row: `sa` is `kortix.service_accounts`, `r` the agent-default role. */
const holdsNoRole = sql`sa.agent_name is not null
         and sa.agent_name not in (${MY_KORTIX_AGENT_NAME}, ${LEGACY_MY_KORTIX_AGENT_NAME})
         and sa.project_id is not null
         and sa.status = 'active'
         and not exists (
           select 1 from kortix.role_assignments ra
            where ra.account_id = sa.account_id
              and ra.principal_type = 'service_account'
              and ra.principal_id = sa.service_account_id
              and ra.object_type is null
              -- An expired agent-default row still counts: the insert would conflict with it.
              and (ra.expires_at is null or ra.expires_at > now() or ra.role_id = r.role_id)
         )`;

/**
 * The AD86 backfill of one workspace, as the `path_access` switch runs it
 * (feature-flags/write.ts, projects/path-access-seed.ts `startPathAccess`):
 * every agent that holds no role gets its explicit `agent-default` row, so
 * nothing changes when an agent with no row becomes a `member`
 * ({@link agentMemberFallback}). An `agent-default` row beside another role
 * goes: the role decides already, and a later revoke of the role must leave
 * the agent a member, not reveal the default reach. Then the workspace is
 * marked ({@link AGENT_ROLES_BACKFILLED_KEY}). Under the account's agent-role
 * lock. Returns the number of agents given agent-default.
 */
export async function bindAgentDefaultRolesFor(projectId: string, opts: { onlyUnmarked?: boolean } = {}): Promise<number> {
  const [project] = (await db.execute(sql`select account_id from kortix.projects where project_id = ${projectId}`)) as unknown as Array<{ account_id: string }>;
  if (!project) return 0;
  const { given, dropped } = await withAgentRoleLock(project.account_id, async () => {
    // The job's call: a workspace marked since it was listed (the switch ran) is left alone, read under the lock every
    // role write takes, so a role a person ended after the mark is never given back.
    if (opts.onlyUnmarked) {
      const [now] = (await db.execute(sql`select metadata from kortix.projects where project_id = ${projectId}`)) as unknown as Array<{ metadata: unknown }>;
      if (!now || agentRolesBackfilled(now.metadata)) return { given: [] as Array<{ principal_id: string }>, dropped: [] as Array<{ principal_id: string }> };
    }
    const dropped = (await db.execute(sql`
      delete from kortix.role_assignments d
       using kortix.roles dr, kortix.service_accounts sa
       where dr.role_id = d.role_id and dr.account_id is null and dr.key = ${AGENT_DEFAULT_ROLE_KEY}
         and d.account_id = ${project.account_id} and d.principal_type = 'service_account' and d.object_type is null
         and sa.service_account_id = d.principal_id and sa.project_id = ${projectId}
         and exists (
           select 1 from kortix.role_assignments b join kortix.roles br on br.role_id = b.role_id
            where b.account_id = d.account_id and b.principal_type = 'service_account' and b.principal_id = d.principal_id
              and b.object_type is null and (b.expires_at is null or b.expires_at > now())
              and not (br.account_id is null and br.key = ${AGENT_DEFAULT_ROLE_KEY}))
      returning d.principal_id`)) as unknown as Array<{ principal_id: string }>;
    const given = (await db.execute(sql`
      insert into kortix.role_assignments
        (account_id, principal_type, principal_id, role_id, scope_type, scope_id, source)
      select sa.account_id, 'service_account', sa.service_account_id, r.role_id, 'project', sa.project_id, 'system'
        from kortix.service_accounts sa
        join kortix.roles r
          on r.account_id is null and r.key = ${AGENT_DEFAULT_ROLE_KEY} and r.scope_type = 'project'
       where sa.project_id = ${projectId} and ${holdsNoRole}
      on conflict do nothing
      returning principal_id`)) as unknown as Array<{ principal_id: string }>;
    await db.execute(sql`
      update kortix.projects
         set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(${AGENT_ROLES_BACKFILLED_KEY}::text, now())
       where project_id = ${projectId}`);
    return { given, dropped };
  });
  invalidateIamCacheForUsers([...given, ...dropped].map((row) => row.principal_id));
  return given.length;
}

/**
 * One pass of the AD86 backfill (the `agent-role-backfill` worker job).
 * First each workspace with `path_access` on that is not marked yet (one
 * switched before the switch backfilled, or an empty one) gets
 * {@link bindAgentDefaultRolesFor} once, which reads the mark again under the
 * agent-role lock. Then every other agent that holds no role, in a workspace not marked,
 * gets the `agent-default` row: with the flag off no row reads the same, the
 * row makes the role explicit and shows it in the picker. A marked workspace
 * is left alone: there an agent with no row was left with none (a revoke, an
 * expiry) and is a member. Batched, idempotent. Returns the number of rows
 * written.
 */
export async function bindAgentDefaultRoles(): Promise<number> {
  let written = 0;
  // Every workspace not marked that has an agent or stores `path_access` on (an empty one too: marked now, its agents
  // made later start as member).
  const unmarked = (await db.execute(sql`
    select p.project_id, p.metadata
      from kortix.projects p
     where p.metadata ->> ${AGENT_ROLES_BACKFILLED_KEY} is null
       and (p.metadata -> 'experimental' ->> 'path_access' = 'true'
            or exists (select 1 from kortix.service_accounts sa where sa.project_id = p.project_id and sa.agent_name is not null))`)) as unknown as Array<{
    project_id: string;
    metadata: unknown;
  }>;
  for (const project of unmarked) {
    if (resolveFeatureFlag(project.metadata, 'path_access')) written += await bindAgentDefaultRolesFor(project.project_id, { onlyUnmarked: true });
  }
  for (;;) {
    const rows = (await db.execute(sql`
      insert into kortix.role_assignments
        (account_id, principal_type, principal_id, role_id, scope_type, scope_id, source)
      select sa.account_id, 'service_account', sa.service_account_id, r.role_id, 'project', sa.project_id, 'system'
        from kortix.service_accounts sa
        join kortix.projects p on p.project_id = sa.project_id
        join kortix.roles r
          on r.account_id is null and r.key = ${AGENT_DEFAULT_ROLE_KEY} and r.scope_type = 'project'
       where p.metadata ->> ${AGENT_ROLES_BACKFILLED_KEY} is null
         and ${holdsNoRole}
       limit ${BACKFILL_BATCH}
      on conflict do nothing
      returning principal_id
    `)) as unknown as Array<{ principal_id: string }>;
    if (rows.length === 0) return written;
    written += rows.length;
    invalidateIamCacheForUsers(rows.map((row) => row.principal_id));
  }
}
