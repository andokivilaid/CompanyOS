/**
 * Drive-style Access Plan AD86 against a real database: every agent holds a
 * workspace role, like a person.
 *
 * - The `agent-default` system role holds exactly `AGENT_DEFAULT_CEILING`.
 * - The backfill (`bindAgentDefaultRoles`, the `agent-role-backfill` job)
 *   gives it to every agent with no role, and to nobody else, once.
 * - Nothing changes: every agent decides every catalog action as before the
 *   backfill (a governed list, a governed `all`, an ungoverned session a
 *   person drives, an ungoverned run nobody drives), and stays unactivated.
 * - With `path_access` on, a new agent file's agent starts as `member` (an
 *   earlier role of its name goes), and a renamed agent keeps its role when
 *   the writer may assign it. A name the base declares disabled is no new
 *   agent. With it off, a new agent holds no role.
 * - No agent holds an account role (`admin`, `owner`: 400); a project role
 *   binds and is its ceiling.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { MY_KORTIX_AGENT_NAME } from '@kortix/shared';
import { db, hasDatabase } from '../shared/db';
import { config } from '../config';
import { agentPrincipalMay, authorize, clearAuthorizeCaches } from '../iam/authorize';
import { actorForToken, actorForUser, loadServiceAccountActivation } from '../iam/actor';
import { AGENT_DEFAULT_CEILING } from '../iam/agent-principal';
import { AGENT_DEFAULT_ROLE_KEY, AGENT_ROLES_BACKFILLED_KEY, bindAgentDefaultRoles, bindAgentDefaultRolesFor } from '../iam/agent-default-role';
import { assignRole, revokeAssignment, writerMayChangeRolesOf } from '../iam/assignments';
import { invalidateIamCacheForUsers } from '../iam/cache-invalidation';
import { HUMAN_ONLY_ACTIONS } from '../iam/agent-principal';
import type { Actor } from '../iam/actor';
import { loadPermissionCatalog, loadSystemRoles } from '../iam/catalog';
import { VALID_ACTIONS } from '../iam/actions';
import { AgentGrantMap } from '../iam/agent-grant-map';
import { keepConfigGrantsInLine } from '../projects/config-source/config-grant-upkeep';
import { ensureAgentServiceAccount } from '../repositories/service-accounts';
import { runWithContext } from '../lib/request-context';
import { setImpersonationContext } from '../shared/impersonation';
import { insertIntoView } from './helpers/compat-views';
import { accountMembers, projectMembers } from '@kortix/db';

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const FLAG_PROJECT_ACCOUNT = crypto.randomUUID();
const FLAG_PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const LAUNCHER = crypto.randomUUID();
/** The owner and a project manager of the flagged workspace's account. */
const FLAG_OWNER = crypto.randomUUID();
const FLAG_MANAGER = crypto.randomUUID();
/** A project member of the flagged workspace: writes config, holds no members.manage. */
const FLAG_EDITOR = crypto.randomUUID();
/** A project manager of the workspace without `path_access`. */
const MANAGER = crypto.randomUUID();

/** The agents of the workspace: each one's service account and session token. */
const AGENTS = {
  lister: { grant: { agent: 'lister', permissions: ['project.trigger.create', 'member.invite', 'project.file.read'], connectors: 'all' } },
  everything: { grant: { agent: 'everything', permissions: 'all', connectors: 'all' } },
  ungoverned: { grant: null },
  unattended: { grant: null },
} as const;
type AgentName = keyof typeof AGENTS;
const sa: Record<string, string> = {};
const tokens: Record<string, { tokenId: string; userId: string; sessionId: string }> = {};

async function raw(text: ReturnType<typeof sql>): Promise<Array<Record<string, unknown>>> {
  const result = await db.execute(text);
  return ((result as unknown as { rows?: unknown[] }).rows ?? (result as unknown as unknown[])) as Array<Record<string, unknown>>;
}

async function insertServiceAccount(accountId: string, projectId: string | null, agentName: string | null): Promise<string> {
  const id = crypto.randomUUID();
  await raw(sql`insert into kortix.service_accounts (service_account_id, account_id, name, secret_hash, public_prefix, project_id, agent_name)
                values (${id}, ${accountId}, ${`sa-${id.slice(0, 8)}`}, ${`h-${id}`}, ${`kortix_sa_${id.slice(0, 6)}`}, ${projectId}, ${agentName})`);
  return id;
}

async function rolesOf(serviceAccountId: string): Promise<string[]> {
  const rows = await raw(sql`select r.key from kortix.role_assignments ra join kortix.roles r on r.role_id = ra.role_id
                             where ra.principal_type = 'service_account' and ra.principal_id = ${serviceAccountId}::uuid and ra.object_type is null
                             order by r.key`);
  return rows.map((row) => String(row.key));
}

/** Every catalog action, decided for one agent's session token: `action → allowed`. */
async function verdicts(name: AgentName): Promise<Record<string, boolean>> {
  const catalog = await loadPermissionCatalog();
  const token = tokens[name]!;
  const actor = await actorForToken(token.userId, ACCOUNT, token.tokenId, { sessionId: token.sessionId });
  const out: Record<string, boolean> = {};
  for (const action of [...VALID_ACTIONS].sort()) {
    const scope = catalog.byAction.get(action)?.scopeType ?? 'project';
    const verdict = await authorize(actor, action, scope === 'account' ? { type: 'account' } : { type: 'project', id: PROJECT });
    out[action] = verdict.allowed;
  }
  return out;
}

/** What the agent `agentName` (service account `serviceAccountId`) of the flagged workspace may: its grant is `all`, so its role decides. */
async function flagAgentMay(
  serviceAccountId: string,
  agentName: string,
  where: { accountId: string; projectId: string } = { accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT },
): Promise<(action: string) => boolean> {
  invalidateIamCacheForUsers([serviceAccountId]);
  clearAuthorizeCaches();
  return agentPrincipalMay({
    accountId: where.accountId,
    projectId: where.projectId,
    serviceAccountId,
    grant: { agent: agentName, permissions: 'all', connectors: 'all' },
  });
}

/** An action the project `member` role holds, and one only the default reach holds (neither people-only). */
async function memberAndDefaultOnlyActions(): Promise<{ both: string; defaultOnly: string }> {
  const member = (await loadSystemRoles()).byKey.get('project:member')!.actions;
  const agentActions = [...AGENT_DEFAULT_CEILING].filter((a) => !HUMAN_ONLY_ACTIONS.has(a)).sort();
  const both = agentActions.find((a) => member.has(a) && a.startsWith('project.'))!;
  const defaultOnly = agentActions.find((a) => !member.has(a) && a.startsWith('project.'))!;
  return { both, defaultOnly };
}

async function activated(name: AgentName): Promise<boolean> {
  const token = tokens[name]!;
  const actor = await actorForToken(token.userId, ACCOUNT, token.tokenId, { sessionId: token.sessionId });
  return actor.credential.kind === 'agent_session' && actor.credential.activated;
}

/**
 * A save's grant upkeep in `projectId`: `added`/`removed` agent files, the enabled agents before and after,
 * the names the base declares disabled (`disabledBefore`), and who saved it (`writer`; none: Kortix itself).
 */
async function saveAgents(
  projectId: string,
  accountId: string,
  on: boolean,
  change: { added: string[]; removed?: string[]; before: string[]; after: string[]; disabledBefore?: string[]; writer?: Actor },
) {
  const grants = (names: string[]) => new AgentGrantMap(names.map((agent) => [agent, { agent, permissions: 'all', connectors: 'all' }]), { governed: true, defaultGrant: null });
  const declared = new Set([...change.before, ...(change.disabledBefore ?? [])]);
  const writer = change.writer;
  await keepConfigGrantsInLine({
    project: { accountId, projectId, metadata: {} },
    root: 'kortix.yaml',
    added: change.added.map((name) => `agents/${name}.yaml`),
    removed: (change.removed ?? []).map((name) => `agents/${name}.yaml`),
    exists: async () => false,
    topEntries: async () => [],
    grantsBefore: grants(change.before),
    grantsAfter: grants(change.after),
    creator: null,
    seeded: false,
    on,
    mayShare: null,
    sharesAllFiles: null,
    declaredBefore: (name) => declared.has(name),
    mayChangeRoles: writer ? (ids) => writerMayChangeRolesOf(writer, accountId, ids) : null,
  });
}

const saved = { platinum: config.PLATINUM_API_KEY, configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };

beforeAll(async () => {
  if (!hasDatabase) return;
  // `path_access` builds on `config_volume`, which is available with a Platinum key.
  config.PLATINUM_API_KEY = 'pt_synthetic_agent_default_role';
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  await raw(sql`insert into kortix.accounts (account_id, name) values (${ACCOUNT}, 'agent-default-role'), (${FLAG_PROJECT_ACCOUNT}, 'agent-default-role-flag')`);
  await raw(sql`insert into kortix.projects (project_id, account_id, name, repo_url, metadata)
                values (${PROJECT}, ${ACCOUNT}, 'p', 'https://example.invalid/p.git', '{}'::jsonb),
                       (${FLAG_PROJECT}, ${FLAG_PROJECT_ACCOUNT}, 'f', 'https://example.invalid/f.git',
                        '{"experimental":{"config_volume":true,"path_access":true},"agent_roles_backfilled_at":"2026-12-01T00:00:00Z"}'::jsonb)`);
  await insertIntoView(db, accountMembers, [
    { userId: OWNER, accountId: ACCOUNT, accountRole: 'owner', isSuperAdmin: false },
    { userId: LAUNCHER, accountId: ACCOUNT, accountRole: 'member', isSuperAdmin: false },
    { userId: MANAGER, accountId: ACCOUNT, accountRole: 'member', isSuperAdmin: false },
  ]);
  await insertIntoView(db, accountMembers, [
    { userId: FLAG_OWNER, accountId: FLAG_PROJECT_ACCOUNT, accountRole: 'owner', isSuperAdmin: false },
    { userId: FLAG_MANAGER, accountId: FLAG_PROJECT_ACCOUNT, accountRole: 'member', isSuperAdmin: false },
    { userId: FLAG_EDITOR, accountId: FLAG_PROJECT_ACCOUNT, accountRole: 'member', isSuperAdmin: false },
  ]);
  await insertIntoView(db, projectMembers, [
    { accountId: ACCOUNT, projectId: PROJECT, userId: LAUNCHER, projectRole: 'member' },
    { accountId: ACCOUNT, projectId: PROJECT, userId: MANAGER, projectRole: 'manager' },
    { accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, userId: FLAG_MANAGER, projectRole: 'manager' },
    { accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, userId: FLAG_EDITOR, projectRole: 'member' },
  ]);
  for (const name of Object.keys(AGENTS) as AgentName[]) {
    sa[name] = await insertServiceAccount(ACCOUNT, PROJECT, name);
    const tokenId = crypto.randomUUID();
    const sessionId = `sess-${name}`;
    // A person drives `ungoverned`; nobody drives `unattended` (its token's user is its service account).
    const userId = name === 'unattended' ? sa[name]! : LAUNCHER;
    const grant = AGENTS[name].grant;
    await raw(sql`insert into kortix.account_tokens
                    (token_id, account_id, user_id, name, public_key, secret_key_hash, project_id, session_id, agent_grant, service_account_id)
                  values (${tokenId}, ${ACCOUNT}, ${userId}, ${name}, ${`pk-${tokenId}`}, ${`sk-${tokenId}`}, ${PROJECT}, ${sessionId},
                          ${grant === null ? null : JSON.stringify(grant)}::jsonb, ${sa[name]!})`);
    tokens[name] = { tokenId, userId, sessionId };
  }
  // Not agents with no role: My Kortix, a bot (no agent name), an agent already a member.
  sa.myKortix = await insertServiceAccount(ACCOUNT, PROJECT, MY_KORTIX_AGENT_NAME);
  sa.bot = await insertServiceAccount(ACCOUNT, null, null);
  sa.member = await insertServiceAccount(ACCOUNT, PROJECT, 'member-agent');
  await raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
                select ${ACCOUNT}, 'service_account', ${sa.member}, role_id, 'project', ${PROJECT}
                  from kortix.roles where account_id is null and key = 'member' and scope_type = 'project'`);
  clearAuthorizeCaches();
});

afterAll(async () => {
  config.PLATINUM_API_KEY = saved.platinum;
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  if (!hasDatabase) return;
  await raw(sql`delete from kortix.role_assignments where account_id in (${ACCOUNT}, ${FLAG_PROJECT_ACCOUNT})`);
  await raw(sql`delete from kortix.projects where account_id in (${ACCOUNT}, ${FLAG_PROJECT_ACCOUNT})`);
  await raw(sql`delete from kortix.accounts where account_id in (${ACCOUNT}, ${FLAG_PROJECT_ACCOUNT})`);
});

describe.if(hasDatabase)('AD86: the agent-default role', () => {
  test('the role is a project-scope system role that holds exactly AGENT_DEFAULT_CEILING', async () => {
    const rows = await raw(sql`select r.name, r.scope_type, r.is_system, rp.action from kortix.roles r
                               join kortix.role_permissions rp on rp.role_id = r.role_id
                               where r.account_id is null and r.key = ${AGENT_DEFAULT_ROLE_KEY}`);
    expect(new Set(rows.map((row) => row.name))).toEqual(new Set(['Agent default']));
    expect(new Set(rows.map((row) => row.scope_type))).toEqual(new Set(['project']));
    expect(rows.every((row) => row.is_system === true)).toBe(true);
    expect(new Set(rows.map((row) => String(row.action)))).toEqual(new Set(AGENT_DEFAULT_CEILING));
  });

  test('the backfill gives every agent with no role the agent-default role, and nothing else changes', async () => {
    const names = Object.keys(AGENTS) as AgentName[];
    const before: Record<string, Record<string, boolean>> = {};
    for (const name of names) {
      expect(await rolesOf(sa[name]!)).toEqual([]);
      expect(await activated(name)).toBe(false);
      before[name] = await verdicts(name);
    }
    // The fixture tells the four agents apart: a list, all, a person's reach, the default ceiling.
    expect(before.lister!['project.trigger.create']).toBe(true);
    expect(before.lister!['project.secret.write']).toBe(false);
    expect(before.everything!['project.secret.write']).toBe(true);
    expect(before.ungoverned!['project.members.manage']).toBe(false);
    expect(before.unattended!['project.members.manage']).toBe(true);

    // At least the 4 agents here; the shared database may hold more with no role.
    expect(await bindAgentDefaultRoles()).toBeGreaterThanOrEqual(4);
    clearAuthorizeCaches();

    for (const name of names) {
      expect(await rolesOf(sa[name]!)).toEqual([AGENT_DEFAULT_ROLE_KEY]);
      expect(await activated(name)).toBe(false);
      expect(await verdicts(name)).toEqual(before[name]!);
    }
    expect(await rolesOf(sa.myKortix!)).toEqual([]);
    expect(await rolesOf(sa.bot!)).toEqual([]);
    expect(await rolesOf(sa.member!)).toEqual(['member']);
  });

  test('a second pass writes nothing for these agents', async () => {
    await bindAgentDefaultRoles();
    for (const name of Object.keys(AGENTS) as AgentName[]) expect(await rolesOf(sa[name]!)).toEqual([AGENT_DEFAULT_ROLE_KEY]);
  });

  test('path_access on: a new agent file starts its agent as member, and only member', async () => {
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, { added: ['fresh'], before: [], after: ['fresh'] });
    const fresh = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'fresh' });
    expect(await rolesOf(fresh)).toEqual(['member']);
    // A name used again: the service account of the name still holds an earlier agent's admin role. It goes.
    const again = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'again' });
    await raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type)
                  select ${FLAG_PROJECT_ACCOUNT}, 'service_account', ${again}, role_id, 'account'
                    from kortix.roles where account_id is null and key = 'admin' and scope_type = 'account'`);
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, { added: ['again'], before: ['fresh'], after: ['fresh', 'again'] });
    expect(await rolesOf(again)).toEqual(['member']);
    // An agent the config declared before (it moved into its own file) is no new agent: its role stays.
    const moved = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'moved' });
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, { added: ['moved'], before: ['moved'], after: ['moved'] });
    expect(await rolesOf(moved)).toEqual([]);
  });

  test('path_access on: a renamed agent keeps its role, and so does its old identity; the new name holds no earlier role', async () => {
    const scout = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'scout' });
    const ranger = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'ranger' });
    await raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
                  select ${FLAG_PROJECT_ACCOUNT}, 'service_account', ${scout}, role_id, 'project', ${FLAG_PROJECT}
                    from kortix.roles where account_id is null and key = 'manager' and scope_type = 'project'`);
    await raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type)
                  select ${FLAG_PROJECT_ACCOUNT}, 'service_account', ${ranger}, role_id, 'account'
                    from kortix.roles where account_id is null and key = 'admin' and scope_type = 'account'`);
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, { added: ['ranger'], removed: ['scout'], before: ['scout'], after: ['ranger'] });
    // The old identity keeps its own row: a session that still runs as it keeps its role, never the wider default.
    expect([await rolesOf(ranger), await rolesOf(scout)]).toEqual([['manager'], ['manager']]);
  });

  test('path_access on: an agent the base declares disabled is no new agent, so its own file keeps its role', async () => {
    const sleeper = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'sleeper' });
    await raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type)
                  select ${FLAG_PROJECT_ACCOUNT}, 'service_account', ${sleeper}, role_id, 'account'
                    from kortix.roles where account_id is null and key = 'admin' and scope_type = 'account'`);
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, {
      added: ['sleeper'], before: [], disabledBefore: ['sleeper'], after: ['sleeper'], writer: actorForUser(FLAG_MANAGER, FLAG_PROJECT_ACCOUNT),
    });
    expect(await rolesOf(sleeper)).toEqual(['admin']);
  });

  test('path_access on: a rename moves a role only for a writer who may assign it; otherwise the new name starts as member', async () => {
    const chief = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'chief' });
    const deputy = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'deputy' });
    await raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type)
                  select ${FLAG_PROJECT_ACCOUNT}, 'service_account', ${chief}, role_id, 'account'
                    from kortix.roles where account_id is null and key = 'admin' and scope_type = 'account'`);
    // A project manager may not assign the account admin role (member.update): the role stays where an administrator put it.
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, {
      added: ['deputy'], removed: ['chief'], before: ['chief'], after: ['deputy'], writer: actorForUser(FLAG_MANAGER, FLAG_PROJECT_ACCOUNT),
    });
    expect([await rolesOf(deputy), await rolesOf(chief)]).toEqual([['member'], ['admin']]);
    // The owner may: their rename moves it.
    const captain = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'captain' });
    const major = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'major' });
    await raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type)
                  select ${FLAG_PROJECT_ACCOUNT}, 'service_account', ${captain}, role_id, 'account'
                    from kortix.roles where account_id is null and key = 'admin' and scope_type = 'account'`);
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, {
      added: ['major'], removed: ['captain'], before: ['captain'], after: ['major'], writer: actorForUser(FLAG_OWNER, FLAG_PROJECT_ACCOUNT),
    });
    expect([await rolesOf(major), await rolesOf(captain)]).toEqual([['admin'], ['admin']]);
  });

  test('path_access on: a role a writer may not change never moves or goes, on a new name or on a rename target', async () => {
    const adminRow = (id: string) => raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type)
                  select ${FLAG_PROJECT_ACCOUNT}, 'service_account', ${id}, role_id, 'account'
                    from kortix.roles where account_id is null and key = 'admin' and scope_type = 'account'`);
    const manager = actorForUser(FLAG_MANAGER, FLAG_PROJECT_ACCOUNT);
    // A name used again whose identity holds a role the project manager may not assign: it stays, nothing is added.
    const veteran = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'veteran' });
    await adminRow(veteran);
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, { added: ['veteran'], before: [], after: ['veteran'], writer: manager });
    expect(await rolesOf(veteran)).toEqual(['admin']);
    // The owner may: the earlier role goes and the agent starts as member.
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, { added: ['veteran'], before: [], after: ['veteran'], writer: actorForUser(FLAG_OWNER, FLAG_PROJECT_ACCOUNT) });
    expect(await rolesOf(veteran)).toEqual(['member']);
    // A rename onto a name whose identity holds such a role: neither identity's roles change.
    const scout = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'pathfinder' });
    const target = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'trailblazer' });
    await raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
                  select ${FLAG_PROJECT_ACCOUNT}, 'service_account', ${scout}, role_id, 'project', ${FLAG_PROJECT}
                    from kortix.roles where account_id is null and key = 'member' and scope_type = 'project'`);
    await adminRow(target);
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, {
      added: ['trailblazer'], removed: ['pathfinder'], before: ['pathfinder'], after: ['trailblazer'], writer: manager,
    });
    expect([await rolesOf(target), await rolesOf(scout)]).toEqual([['admin'], ['member']]);
  });

  test('path_access on: a rename of an agent that holds no role starts the new name as member, for any writer', async () => {
    const manager = actorForUser(FLAG_MANAGER, FLAG_PROJECT_ACCOUNT);
    // An identity with no role row reads as the agent default (every action an agent may hold): no role moves, the new name starts as member.
    await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'wanderer' });
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, { added: ['nomad'], removed: ['wanderer'], before: ['wanderer'], after: ['nomad'], writer: manager });
    const nomad = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'nomad' });
    expect(await rolesOf(nomad)).toEqual(['member']);
    // The same for an agent that never had an identity.
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, { added: ['drifter'], removed: ['ghost'], before: ['ghost'], after: ['drifter'], writer: manager });
    const drifter = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'drifter' });
    expect(await rolesOf(drifter)).toEqual(['member']);
  });

  test('path_access on: a save by an agent session gives a new agent member, never moves or drops a role, and starts a renamed one as member', async () => {
    const author = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'author' });
    const agentWriter: Actor = { userId: author, accountId: FLAG_PROJECT_ACCOUNT, credential: { kind: 'service_account', serviceAccountId: author }, ctx: {} };
    const projectRole = (id: string, key: string) => raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
                  select ${FLAG_PROJECT_ACCOUNT}, 'service_account', ${id}, role_id, 'project', ${FLAG_PROJECT}
                    from kortix.roles where account_id is null and key = ${key} and scope_type = 'project'`);
    // A new agent: member, a narrower reach than no role.
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, { added: ['recruit'], before: [], after: ['recruit'], writer: agentWriter });
    const recruit = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'recruit' });
    expect(await rolesOf(recruit)).toEqual(['member']);
    // An identity that holds only agent-default (no role): member.
    const intern = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'intern' });
    await projectRole(intern, AGENT_DEFAULT_ROLE_KEY);
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, { added: ['intern'], before: [], after: ['intern'], writer: agentWriter });
    expect(await rolesOf(intern)).toEqual(['member']);
    // A name used again whose identity holds a role: it stays, nothing is added.
    const elder = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'elder' });
    await projectRole(elder, 'manager');
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, { added: ['elder'], before: [], after: ['elder'], writer: agentWriter });
    expect(await rolesOf(elder)).toEqual(['manager']);
    // A rename: the old identity keeps its role, the new name starts as member.
    const before = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'herald' });
    await projectRole(before, 'manager');
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, { added: ['crier'], removed: ['herald'], before: ['herald'], after: ['crier'], writer: agentWriter });
    const crier = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'crier' });
    expect([await rolesOf(crier), await rolesOf(before)]).toEqual([['member'], ['manager']]);
  });

  test('path_access on: an expired row or agent-default is no role, for a person writer too: a config writer without members.manage starts the agent as member', async () => {
    const editor = actorForUser(FLAG_EDITOR, FLAG_PROJECT_ACCOUNT);
    const lapsed = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'lapsed' });
    await raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, expires_at)
                  select ${FLAG_PROJECT_ACCOUNT}, 'service_account', ${lapsed}, role_id, 'project', ${FLAG_PROJECT}, now() - interval '1 hour'
                    from kortix.roles where account_id is null and key = 'manager' and scope_type = 'project'`);
    await raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
                  select ${FLAG_PROJECT_ACCOUNT}, 'service_account', ${lapsed}, role_id, 'project', ${FLAG_PROJECT}
                    from kortix.roles where account_id is null and key = ${AGENT_DEFAULT_ROLE_KEY} and scope_type = 'project'`);
    expect(await writerMayChangeRolesOf(editor, FLAG_PROJECT_ACCOUNT, [lapsed])).toBe(true);
    await saveAgents(FLAG_PROJECT, FLAG_PROJECT_ACCOUNT, true, { added: ['lapsed'], before: [], after: ['lapsed'], writer: editor });
    expect(await rolesOf(lapsed)).toEqual(['member']);
    // A live role the editor may not assign: it stays.
    const holder = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'holder' });
    await raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
                  select ${FLAG_PROJECT_ACCOUNT}, 'service_account', ${holder}, role_id, 'project', ${FLAG_PROJECT}
                    from kortix.roles where account_id is null and key = 'manager' and scope_type = 'project'`);
    expect(await writerMayChangeRolesOf(editor, FLAG_PROJECT_ACCOUNT, [holder])).toBe(false);
  });

  test("path_access off: two concurrent revokes of an agent's two roles by a writer without every agent action: one runs, the other is refused", async () => {
    // Without path_access an agent with no role reaches every agent action, so its last role ends only for a writer who holds them all.
    const manager = actorForUser(MANAGER, ACCOUNT);
    const twin = await ensureAgentServiceAccount({ accountId: ACCOUNT, projectId: PROJECT, agentName: 'twin' });
    // Two roles the project manager may revoke one at a time.
    const rows = await raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
                  select ${ACCOUNT}, 'service_account', ${twin}, role_id, 'project', ${PROJECT}
                    from kortix.roles where account_id is null and key in ('member', 'manager') and scope_type = 'project'
                  returning assignment_id`);
    expect(rows.length).toBe(2);
    // Each delete of the agent's rows takes 300 ms: without one lock over the check and the write, both checks read
    // two rows before either delete commits, and both revokes run.
    await raw(sql.raw(`create function kortix.slow_twin_delete() returns trigger language plpgsql as $$
                       begin if old.principal_id = '${twin}'::uuid then perform pg_sleep(0.3); end if; return old; end $$`));
    await raw(sql`create trigger slow_twin_delete before delete on kortix.role_assignments for each row execute function kortix.slow_twin_delete()`);
    let results: PromiseSettledResult<unknown>[];
    try {
      results = await Promise.allSettled(rows.map((row) => revokeAssignment(manager, ACCOUNT, String(row.assignment_id))));
    } finally {
      await raw(sql`drop trigger slow_twin_delete on kortix.role_assignments`);
      await raw(sql`drop function kortix.slow_twin_delete()`);
    }
    // Under the account's agent-role lock the second check reads the first revoke: the agent's last role is not revoked.
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const refused = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(refused.reason).toMatchObject({ status: 403 });
    expect(await (refused.reason as { getResponse(): Response }).getResponse().json()).toMatchObject({ code: 'grant_exceeds_own_access' });
    expect((await rolesOf(twin)).length).toBe(1);
  });

  test('path_access on, fail closed: an agent with no live role row acts as member; only an agent-default row gives the default reach; revoking it leaves member', async () => {
    const { both, defaultOnly } = await memberAndDefaultOnlyActions();
    const owner = actorForUser(FLAG_OWNER, FLAG_PROJECT_ACCOUNT);
    const plain = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'plain' });
    expect(await rolesOf(plain)).toEqual([]);
    // No row: member, never the default reach.
    let may = await flagAgentMay(plain, 'plain');
    expect([may(both), may(defaultOnly)]).toEqual([true, false]);
    expect(await loadServiceAccountActivation(plain, FLAG_PROJECT_ACCOUNT)).toBe(true);
    // An explicit agent-default row: the default reach, as before.
    const given = await assignRole(owner, FLAG_PROJECT_ACCOUNT, { principal: { type: 'service_account', id: plain }, roleKey: AGENT_DEFAULT_ROLE_KEY, scope: { type: 'project', id: FLAG_PROJECT } });
    may = await flagAgentMay(plain, 'plain');
    expect([may(both), may(defaultOnly)]).toEqual([true, true]);
    expect(await loadServiceAccountActivation(plain, FLAG_PROJECT_ACCOUNT)).toBe(false);
    // Revoked: no row again, so member. A manager may: it narrows.
    await revokeAssignment(actorForUser(FLAG_MANAGER, FLAG_PROJECT_ACCOUNT), FLAG_PROJECT_ACCOUNT, given.assignmentId);
    expect(await rolesOf(plain)).toEqual([]);
    may = await flagAgentMay(plain, 'plain');
    expect([may(both), may(defaultOnly)]).toEqual([true, false]);
    // A role that expired is no row either: member.
    await raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, expires_at)
                  select ${FLAG_PROJECT_ACCOUNT}, 'service_account', ${plain}, role_id, 'project', ${FLAG_PROJECT}, now() - interval '1 minute'
                    from kortix.roles where account_id is null and key = ${AGENT_DEFAULT_ROLE_KEY} and scope_type = 'project'`);
    may = await flagAgentMay(plain, 'plain');
    expect([may(both), may(defaultOnly)]).toEqual([true, false]);
  });

  test("path_access on: two concurrent revokes of an agent's two roles both run, and the agent is left a member", async () => {
    const { both, defaultOnly } = await memberAndDefaultOnlyActions();
    const manager = actorForUser(FLAG_MANAGER, FLAG_PROJECT_ACCOUNT);
    const pair = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'pair' });
    const rows = await raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
                  select ${FLAG_PROJECT_ACCOUNT}, 'service_account', ${pair}, role_id, 'project', ${FLAG_PROJECT}
                    from kortix.roles where account_id is null and key in ('member', 'manager') and scope_type = 'project'
                  returning assignment_id`);
    const results = await Promise.allSettled(rows.map((row) => revokeAssignment(manager, FLAG_PROJECT_ACCOUNT, String(row.assignment_id))));
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await rolesOf(pair)).toEqual([]);
    const may = await flagAgentMay(pair, 'pair');
    expect([may(both), may(defaultOnly)]).toEqual([true, false]);
  });

  test('agent-default is exclusive: giving it needs every agent action and replaces the other roles; giving a role drops it', async () => {
    const solo = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'solo' });
    const principal = { type: 'service_account' as const, id: solo };
    const scope = { type: 'project' as const, id: FLAG_PROJECT };
    await assignRole(actorForUser(FLAG_OWNER, FLAG_PROJECT_ACCOUNT), FLAG_PROJECT_ACCOUNT, { principal, roleKey: 'member', scope });
    // A project manager does not hold every agent action: the default reach is not theirs to give.
    await expect(
      assignRole(actorForUser(FLAG_MANAGER, FLAG_PROJECT_ACCOUNT), FLAG_PROJECT_ACCOUNT, { principal, roleKey: AGENT_DEFAULT_ROLE_KEY, scope }),
    ).rejects.toMatchObject({ status: 403 });
    expect(await rolesOf(solo)).toEqual(['member']);
    // The owner gives it: it replaces member, so no later revoke of member can reveal it.
    await assignRole(actorForUser(FLAG_OWNER, FLAG_PROJECT_ACCOUNT), FLAG_PROJECT_ACCOUNT, { principal, roleKey: AGENT_DEFAULT_ROLE_KEY, scope });
    expect(await rolesOf(solo)).toEqual([AGENT_DEFAULT_ROLE_KEY]);
    // A role given later drops agent-default.
    await assignRole(actorForUser(FLAG_MANAGER, FLAG_PROJECT_ACCOUNT), FLAG_PROJECT_ACCOUNT, { principal, roleKey: 'manager', scope });
    expect(await rolesOf(solo)).toEqual(['manager']);
  });

  test("agent-default is an agent's role: given to a service account that is no agent (a bot) or to a person → 400 agent_default_agents_only, and the bot's other roles stay", async () => {
    const bot = await insertServiceAccount(FLAG_PROJECT_ACCOUNT, FLAG_PROJECT, null);
    const scope = { type: 'project' as const, id: FLAG_PROJECT };
    await raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
                  select ${FLAG_PROJECT_ACCOUNT}, 'service_account', ${bot}, role_id, 'project', ${FLAG_PROJECT}
                    from kortix.roles where account_id is null and key = 'manager' and scope_type = 'project'`);
    // Given to a bot, agent-default grants nothing and would only end the bot's other roles: refused for every writer.
    for (const writer of [FLAG_MANAGER, FLAG_OWNER]) {
      const refused = await assignRole(actorForUser(writer, FLAG_PROJECT_ACCOUNT), FLAG_PROJECT_ACCOUNT, {
        principal: { type: 'service_account', id: bot },
        roleKey: AGENT_DEFAULT_ROLE_KEY,
        scope,
      }).then(() => null, (error: unknown) => error as { status: number; getResponse(): Response });
      expect(refused?.status).toBe(400);
      expect(await refused!.getResponse().json()).toMatchObject({ code: 'agent_default_agents_only' });
    }
    expect(await rolesOf(bot)).toEqual(['manager']);
    await expect(
      assignRole(actorForUser(FLAG_OWNER, FLAG_PROJECT_ACCOUNT), FLAG_PROJECT_ACCOUNT, { principal: { type: 'user', id: FLAG_MANAGER }, roleKey: AGENT_DEFAULT_ROLE_KEY, scope }),
    ).rejects.toMatchObject({ status: 400 });
  });

  test("the path_access switch's backfill: every agent with no role gets agent-default, an agent-default row beside a role goes, the workspace is marked; the job then leaves it alone", async () => {
    const account = crypto.randomUUID();
    const project = crypto.randomUUID();
    await raw(sql`insert into kortix.accounts (account_id, name) values (${account}, 'switch')`);
    await raw(sql`insert into kortix.projects (project_id, account_id, name, repo_url, metadata)
                  values (${project}, ${account}, 's', 'https://example.invalid/s.git', '{"experimental":{"config_volume":true,"path_access":true}}'::jsonb)`);
    try {
      const agent = (agentName: string) => ensureAgentServiceAccount({ accountId: account, projectId: project, agentName });
      const [bare, both, kept] = [await agent('bare'), await agent('both'), await agent('kept')];
      const myKortix = await agent(MY_KORTIX_AGENT_NAME);
      const row = (id: string, key: string) => raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
                    select ${account}, 'service_account', ${id}, role_id, 'project', ${project}
                      from kortix.roles where account_id is null and key = ${key} and scope_type = 'project'`);
      await row(both, 'member');
      await row(both, AGENT_DEFAULT_ROLE_KEY);
      await row(kept, 'manager');
      await bindAgentDefaultRolesFor(project);
      expect([await rolesOf(bare), await rolesOf(both), await rolesOf(kept), await rolesOf(myKortix)]).toEqual([[AGENT_DEFAULT_ROLE_KEY], ['member'], ['manager'], []]);
      const [marked] = await raw(sql`select metadata ->> ${AGENT_ROLES_BACKFILLED_KEY} as at from kortix.projects where project_id = ${project}`);
      expect(marked?.at).toBeTruthy();
      // Revoked after the switch: no row is member, and the job does not give agent-default back.
      await raw(sql`delete from kortix.role_assignments where principal_id = ${bare}`);
      await bindAgentDefaultRoles();
      expect(await rolesOf(bare)).toEqual([]);
    } finally {
      await raw(sql`delete from kortix.role_assignments where account_id = ${account}`);
      await raw(sql`delete from kortix.projects where account_id = ${account}`);
      await raw(sql`delete from kortix.accounts where account_id = ${account}`);
    }
  });

  test('a workspace switched before the switch backfilled: the job gives its agents with no role agent-default once, and marks it', async () => {
    const account = crypto.randomUUID();
    const project = crypto.randomUUID();
    await raw(sql`insert into kortix.accounts (account_id, name) values (${account}, 'early')`);
    await raw(sql`insert into kortix.projects (project_id, account_id, name, repo_url, metadata)
                  values (${project}, ${account}, 'e', 'https://example.invalid/e.git', '{"experimental":{"config_volume":true,"path_access":true}}'::jsonb)`);
    try {
      const early = await ensureAgentServiceAccount({ accountId: account, projectId: project, agentName: 'early' });
      await bindAgentDefaultRoles();
      expect(await rolesOf(early)).toEqual([AGENT_DEFAULT_ROLE_KEY]);
      const [marked] = await raw(sql`select metadata ->> ${AGENT_ROLES_BACKFILLED_KEY} as at from kortix.projects where project_id = ${project}`);
      expect(marked?.at).toBeTruthy();
      await raw(sql`delete from kortix.role_assignments where principal_id = ${early}`);
      await bindAgentDefaultRoles();
      expect(await rolesOf(early)).toEqual([]);
    } finally {
      await raw(sql`delete from kortix.role_assignments where account_id = ${account}`);
      await raw(sql`delete from kortix.projects where account_id = ${account}`);
      await raw(sql`delete from kortix.accounts where account_id = ${account}`);
    }
  });

  test('path_access on, the workspace not marked yet (switched before the switch backfilled): no row keeps the default reach and ending the last role needs every agent action until the job marks it; the job marks an empty one too', async () => {
    const { both, defaultOnly } = await memberAndDefaultOnlyActions();
    const account = crypto.randomUUID();
    const project = crypto.randomUUID();
    const emptyAccount = crypto.randomUUID();
    const empty = crypto.randomUUID();
    const manager = crypto.randomUUID();
    await raw(sql`insert into kortix.accounts (account_id, name) values (${account}, 'unmarked'), (${emptyAccount}, 'unmarked-empty')`);
    await raw(sql`insert into kortix.projects (project_id, account_id, name, repo_url, metadata)
                  values (${project}, ${account}, 'u', 'https://example.invalid/u.git', '{"experimental":{"config_volume":true,"path_access":true}}'::jsonb),
                         (${empty}, ${emptyAccount}, 'v', 'https://example.invalid/v.git', '{"experimental":{"config_volume":true,"path_access":true}}'::jsonb)`);
    await insertIntoView(db, accountMembers, [{ userId: manager, accountId: account, accountRole: 'member', isSuperAdmin: false }]);
    await insertIntoView(db, projectMembers, [{ accountId: account, projectId: project, userId: manager, projectRole: 'manager' }]);
    try {
      const where = { accountId: account, projectId: project };
      const bare = await ensureAgentServiceAccount({ accountId: account, projectId: project, agentName: 'bare' });
      let may = await flagAgentMay(bare, 'bare', where);
      expect([may(both), may(defaultOnly)]).toEqual([true, true]);
      const held = await ensureAgentServiceAccount({ accountId: account, projectId: project, agentName: 'held' });
      const [row] = await raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
                                  select ${account}, 'service_account', ${held}, role_id, 'project', ${project}
                                    from kortix.roles where account_id is null and key = 'member' and scope_type = 'project'
                                  returning assignment_id`);
      await expect(revokeAssignment(actorForUser(manager, account), account, String(row!.assignment_id))).rejects.toMatchObject({ status: 403 });
      expect(await rolesOf(held)).toEqual(['member']);
      // The job gives the agents with no role their explicit row and marks both workspaces, the empty one too.
      await bindAgentDefaultRoles();
      expect([await rolesOf(bare), await rolesOf(held)]).toEqual([[AGENT_DEFAULT_ROLE_KEY], ['member']]);
      const marks = await raw(sql`select metadata ->> ${AGENT_ROLES_BACKFILLED_KEY} as at from kortix.projects where account_id in (${account}, ${emptyAccount})`);
      expect(marks.map((m) => Boolean(m.at))).toEqual([true, true]);
      // Marked: the revoke of the last role leaves a member, for any writer.
      await revokeAssignment(actorForUser(manager, account), account, String(row!.assignment_id));
      may = await flagAgentMay(held, 'held', where);
      expect([may(both), may(defaultOnly)]).toEqual([true, false]);
      // A backfill that finds the workspace marked once it holds the lock gives nothing.
      expect(await bindAgentDefaultRolesFor(project, { onlyUnmarked: true })).toBe(0);
      expect(await rolesOf(held)).toEqual([]);
    } finally {
      await raw(sql`delete from kortix.role_assignments where account_id = ${account}`);
      await raw(sql`delete from kortix.projects where account_id in (${account}, ${emptyAccount})`);
      await raw(sql`delete from kortix.accounts where account_id in (${account}, ${emptyAccount})`);
    }
  });

  test("path_access on: My Kortix never falls back to member, so ending its last role still needs every agent action (a project manager: 403, the row stays; the owner: it goes)", async () => {
    const myKortix = await insertServiceAccount(FLAG_PROJECT_ACCOUNT, FLAG_PROJECT, MY_KORTIX_AGENT_NAME);
    const principal = { type: 'service_account' as const, id: myKortix };
    const scope = { type: 'project' as const, id: FLAG_PROJECT };
    const given = await assignRole(actorForUser(FLAG_OWNER, FLAG_PROJECT_ACCOUNT), FLAG_PROJECT_ACCOUNT, { principal, roleKey: 'member', scope });
    await expect(revokeAssignment(actorForUser(FLAG_MANAGER, FLAG_PROJECT_ACCOUNT), FLAG_PROJECT_ACCOUNT, given.assignmentId)).rejects.toMatchObject({
      status: 403,
      message: expect.stringContaining('cannot leave agent "mykortix" with no role'),
    });
    expect(await rolesOf(myKortix)).toEqual(['member']);
    await revokeAssignment(actorForUser(FLAG_OWNER, FLAG_PROJECT_ACCOUNT), FLAG_PROJECT_ACCOUNT, given.assignmentId);
    expect(await rolesOf(myKortix)).toEqual([]);
  });

  test("a revoke that waits on the agent-role lock while a transfer moves the row to another account: 404, and the moved row stays", async () => {
    const source = crypto.randomUUID();
    const target = crypto.randomUUID();
    const project = crypto.randomUUID();
    const owner = crypto.randomUUID();
    await raw(sql`insert into kortix.accounts (account_id, name) values (${source}, 'transfer-source'), (${target}, 'transfer-target')`);
    await raw(sql`insert into kortix.projects (project_id, account_id, name, repo_url, metadata)
                  values (${project}, ${source}, 't', 'https://example.invalid/t.git', '{}'::jsonb)`);
    await insertIntoView(db, accountMembers, [{ userId: owner, accountId: source, accountRole: 'owner', isSuperAdmin: false }]);
    // The transfer on a client of its own (the pool's connections stay free for the revoke): the source account's
    // agent-role lock (iam/agent-default-role.ts `agentRoleLock`), the project, the row and its service account moved.
    const side = (await import('postgres')).default(config.DATABASE_URL!, { max: 2 });
    try {
      const mover = await ensureAgentServiceAccount({ accountId: source, projectId: project, agentName: 'mover' });
      const [row] = await raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
                                  select ${source}, 'service_account', ${mover}, role_id, 'project', ${project}
                                    from kortix.roles where account_id is null and key = 'member' and scope_type = 'project'
                                  returning assignment_id`);
      const id = String(row!.assignment_id);
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let locked!: () => void;
      const lockTaken = new Promise<void>((resolve) => (locked = resolve));
      const moving = side.begin(async (tx) => {
        await tx`select pg_advisory_xact_lock(hashtextextended(${`agent-roles:${source}`}, 0))`;
        await tx`update kortix.projects set account_id = ${target} where project_id = ${project}`;
        await tx`update kortix.role_assignments set account_id = ${target} where assignment_id = ${id}`;
        await tx`update kortix.service_accounts set account_id = ${target} where service_account_id = ${mover}`;
        locked();
        await held;
      });
      let outcome: Promise<unknown> = Promise.resolve(null);
      try {
        await lockTaken;
        const revoke = revokeAssignment(actorForUser(owner, source), source, id);
        outcome = revoke.then(() => 'revoked', (error: { status?: number }) => error.status ?? 'error');
        // The revoke read the row before the move committed, and now waits on the lock.
        for (let i = 0; i < 300; i++) {
          const [waiting] = await side`select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted`;
          if (Number(waiting?.n) > 0) break;
          await Bun.sleep(10);
        }
      } finally {
        release();
        await moving;
      }
      expect(await outcome).toBe(404);
      const [moved] = await raw(sql`select account_id from kortix.role_assignments where assignment_id = ${id}::uuid`);
      expect(moved?.account_id).toBe(target);
    } finally {
      await side.end();
      await raw(sql`delete from kortix.role_assignments where account_id in (${source}, ${target})`);
      await raw(sql`delete from kortix.service_accounts where account_id in (${source}, ${target})`);
      await raw(sql`delete from kortix.projects where account_id in (${source}, ${target})`);
      await raw(sql`delete from kortix.accounts where account_id in (${source}, ${target})`);
    }
  });

  test("an operator acting as the account neither revokes nor edits an agent's role row: 403 impersonation_invalid, the row stays", async () => {
    const operator = crypto.randomUUID();
    const watched = await ensureAgentServiceAccount({ accountId: FLAG_PROJECT_ACCOUNT, projectId: FLAG_PROJECT, agentName: 'watched' });
    const [row] = await raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
                  select ${FLAG_PROJECT_ACCOUNT}, 'service_account', ${watched}, role_id, 'project', ${FLAG_PROJECT}
                    from kortix.roles where account_id is null and key = 'member' and scope_type = 'project'
                  returning assignment_id, role_id`);
    const { updateAssignment } = await import('../iam/assignments');
    const acting = <T>(fn: () => Promise<T>) =>
      runWithContext('DELETE', '/v1/accounts/x/iam/assignments/y', () => {
        setImpersonationContext({ grantId: crypto.randomUUID(), targetAccountId: FLAG_PROJECT_ACCOUNT, impersonatorUserId: operator });
        return fn();
      });
    const writer = actorForUser(operator, FLAG_PROJECT_ACCOUNT);
    for (const attempt of [
      () => revokeAssignment(writer, FLAG_PROJECT_ACCOUNT, String(row!.assignment_id)),
      () => updateAssignment(writer, FLAG_PROJECT_ACCOUNT, String(row!.assignment_id), { roleId: String(row!.role_id), scope: { type: 'project', id: FLAG_PROJECT }, expiresAt: new Date(Date.now() + 60_000) }),
    ]) {
      const refused = await acting(attempt).then(() => null, (err: unknown) => err as { status: number; getResponse(): Response });
      expect(refused?.status).toBe(403);
      expect(await refused!.getResponse().json()).toMatchObject({ code: 'impersonation_invalid' });
    }
    expect(await rolesOf(watched)).toEqual(['member']);
    const [kept] = await raw(sql`select expires_at from kortix.role_assignments where assignment_id = ${String(row!.assignment_id)}`);
    expect(kept?.expires_at).toBeNull();
  });

  test('path_access off: a new agent holds no role, which reads as agent-default', async () => {
    await saveAgents(PROJECT, ACCOUNT, false, { added: ['fresh'], before: [], after: ['fresh'] });
    const fresh = await ensureAgentServiceAccount({ accountId: ACCOUNT, projectId: PROJECT, agentName: 'fresh' });
    expect(await rolesOf(fresh)).toEqual([]);
  });

  test('no agent holds an account role: admin and owner are refused (400); a project role binds and is its ceiling', async () => {
    const owner = actorForUser(OWNER, ACCOUNT);
    // An account role makes its holder an account member (the engine's member branch): only a person holds one.
    for (const roleKey of ['admin', 'owner']) {
      await expect(assignRole(owner, ACCOUNT, { principal: { type: 'service_account', id: sa.lister! }, roleKey, scope: { type: 'account' } })).rejects.toMatchObject({ status: 400 });
    }
    clearAuthorizeCaches();
    expect(await activated('lister')).toBe(false);
    // A member-role agent whose list holds everything is refused an account administration action.
    await assignRole(owner, ACCOUNT, { principal: { type: 'service_account', id: sa.everything! }, roleKey: 'member', scope: { type: 'project', id: PROJECT } });
    clearAuthorizeCaches();
    const member = await verdicts('everything');
    expect(member['member.invite']).toBe(false);
    expect(member['project.session.start']).toBe(true);
    await expect(assignRole(owner, ACCOUNT, { principal: { type: 'service_account', id: sa.bot! }, roleKey: 'admin', scope: { type: 'account' } })).rejects.toMatchObject({ status: 400 });
  });

  test('an account role row a service account holds anyway (written outside IAM) makes it no account member: no session of it inherits account administration', async () => {
    for (const name of ['ungoverned', 'unattended', 'lister'] as const) {
      await raw(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type)
                    select ${ACCOUNT}, 'service_account', ${sa[name]!}, role_id, 'account'
                      from kortix.roles where account_id is null and key = 'admin' and scope_type = 'account'`);
    }
    clearAuthorizeCaches();
    try {
      // A person drives `ungoverned`, nobody drives `unattended`, `lister`'s list names member.invite.
      for (const name of ['ungoverned', 'unattended', 'lister'] as const) {
        const answers = await verdicts(name);
        expect({ name, invite: answers['member.invite'], update: answers['member.update'] }).toEqual({ name, invite: false, update: false });
      }
    } finally {
      await raw(sql`delete from kortix.role_assignments ra using kortix.roles r
                     where ra.role_id = r.role_id and r.key = 'admin' and ra.scope_type = 'account'
                       and ra.principal_id in (${sa.ungoverned!}, ${sa.unattended!}, ${sa.lister!})`);
      clearAuthorizeCaches();
    }
  });
});
