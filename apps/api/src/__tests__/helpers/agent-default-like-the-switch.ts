/**
 * The `agent-default` row the `path_access` switch gives every agent that
 * holds no role (iam/agent-default-role.ts `bindAgentDefaultRolesFor`, AD86).
 * With the flag on, an agent with no live role row is a `member` (fail
 * closed); only this row keeps the reach an agent had before the switch.
 * Fixtures that store `path_access` on in the project metadata, or mint an
 * agent's service account after the switch, give it here, as the switch and
 * the backfill job do in production. With the flag off the row decides the
 * same as no row. Leaves an agent that holds a role (or this row) alone.
 */
import { sql } from 'drizzle-orm';
import { db } from '../../shared/db';
import { AGENT_DEFAULT_ROLE_KEY } from '../../iam/agent-default-role';
import { invalidateIamCacheForUsers } from '../../iam/cache-invalidation';

export async function agentDefaultLikeTheSwitch(serviceAccountId: string): Promise<string> {
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, source)
    select sa.account_id, 'service_account', sa.service_account_id, r.role_id, 'project', sa.project_id, 'system'
      from kortix.service_accounts sa
      join kortix.roles r on r.account_id is null and r.key = ${AGENT_DEFAULT_ROLE_KEY} and r.scope_type = 'project'
     where sa.service_account_id = ${serviceAccountId}
       and sa.project_id is not null
       and not exists (
         select 1 from kortix.role_assignments ra
          where ra.account_id = sa.account_id and ra.principal_type = 'service_account'
            and ra.principal_id = sa.service_account_id and ra.object_type is null)
    on conflict do nothing`);
  invalidateIamCacheForUsers([serviceAccountId]);
  return serviceAccountId;
}
