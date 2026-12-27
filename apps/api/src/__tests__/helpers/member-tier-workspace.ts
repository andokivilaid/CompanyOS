// A synthetic account and project with no grant row, and one member of each
// tier the agent and skill scope tells apart: the account owner (OWNER), a
// project manager (MANAGER), a project member (PLAIN), a project member with a
// custom project role that adds `project.file.read` (READER), and a project
// member with a custom project role that adds the writes by agent or skill
// name: `project.agent.write`, `project.connector.write`, `project.model.write`,
// `project.secret.read`, `project.skill.write` and `project.trigger.update`
// (WRITER). PLAIN, READER and WRITER are member-tier: IAM closes every agent
// with no grant row to them.
import { eq, sql } from 'drizzle-orm';
import { accountMembers, accounts, projectMembers, projects } from '@kortix/db';
import { db } from '../../shared/db';
import { app } from '../../index';
import { clearAuthorizeCaches } from '../../iam/authorize';
import { createAccountToken } from '../../repositories/account-tokens';
import { insertIntoView } from './compat-views';

export type Who = 'OWNER' | 'MANAGER' | 'PLAIN' | 'READER' | 'WRITER';

export interface MemberTierWorkspace {
  accountId: string;
  projectId: string;
  users: Record<Who, string>;
  jsonAs: (who: Who, path: string) => Promise<{ status: number; body: any }>;
  send: (who: Who, method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;
  /** Deletes the custom roles, the tokens, the project and the account. */
  remove: () => Promise<void>;
}

/** The custom project roles: each member-tier principal's role and the actions it adds. */
const CUSTOM_ROLES = [
  { who: 'READER', key: 'file-reader', name: 'File reader', actions: ['project.file.read'] },
  {
    who: 'WRITER',
    key: 'agent-writer',
    name: 'Agent writer',
    actions: ['project.agent.write', 'project.connector.write', 'project.model.write', 'project.secret.read', 'project.skill.write', 'project.trigger.update'],
  },
] as const;

/** The workspace on the git upstream `repoUrl` (default branch `main`, manifest `kortix.yaml`), and a token for each principal. */
export async function memberTierWorkspace(label: string, repoUrl: string): Promise<MemberTierWorkspace> {
  const accountId = crypto.randomUUID();
  const projectId = crypto.randomUUID();
  const roleIds = CUSTOM_ROLES.map(() => crypto.randomUUID());
  const users: Record<Who, string> = { OWNER: crypto.randomUUID(), MANAGER: crypto.randomUUID(), PLAIN: crypto.randomUUID(), READER: crypto.randomUUID(), WRITER: crypto.randomUUID() };
  await db.insert(accounts).values({ accountId, name: label });
  await db.insert(projects).values({ projectId, accountId, name: label, repoUrl, defaultBranch: 'main', manifestPath: 'kortix.yaml', metadata: {} });
  await insertIntoView(db, accountMembers, (Object.keys(users) as Who[]).map((who) => ({ userId: users[who], accountId, accountRole: who === 'OWNER' ? 'owner' : 'member', isSuperAdmin: false })));
  await insertIntoView(db, projectMembers, (Object.keys(users) as Who[]).map((who) => ({ accountId, projectId, userId: users[who], projectRole: who === 'OWNER' || who === 'MANAGER' ? 'manager' : 'member' })));
  for (const [i, role] of CUSTOM_ROLES.entries()) {
    const roleId = roleIds[i]!;
    await db.execute(sql`insert into kortix.roles (role_id, account_id, key, name, scope_type, is_system) values (${roleId}, ${accountId}, ${`${role.key}-${roleId.slice(0, 8)}`}, ${role.name}, 'project', false)`);
    for (const action of role.actions) await db.execute(sql`insert into kortix.role_permissions (role_id, action) values (${roleId}, ${action})`);
    await db.execute(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id) values (${accountId}, 'user', ${users[role.who]}, ${roleId}, 'project', ${projectId})`);
  }
  clearAuthorizeCaches();
  const secrets = {} as Record<Who, string>;
  for (const who of Object.keys(users) as Who[]) {
    secrets[who] = (await createAccountToken({ accountId, userId: users[who], projectId, name: `${label}-${who}`, agentGrant: null as any })).secretKey;
  }
  const send = async (who: Who, method: string, path: string, body?: unknown) => {
    const res = await app.request(`/v1/projects/${projectId}${path}`, {
      method,
      headers: { Authorization: `Bearer ${secrets[who]}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json() };
  };
  return {
    accountId,
    projectId,
    users,
    jsonAs: (who, path) => send(who, 'GET', path),
    send,
    remove: async () => {
      for (const roleId of roleIds) {
        await db.execute(sql`delete from kortix.role_assignments where role_id = ${roleId}::uuid`);
        await db.execute(sql`delete from kortix.role_permissions where role_id = ${roleId}::uuid`);
        await db.execute(sql`delete from kortix.roles where role_id = ${roleId}::uuid`);
      }
      await db.execute(sql`delete from kortix.account_tokens where account_id = ${accountId}`);
      await db.delete(projects).where(eq(projects.accountId, accountId));
      await db.delete(accounts).where(eq(accounts.accountId, accountId));
    },
  };
}
