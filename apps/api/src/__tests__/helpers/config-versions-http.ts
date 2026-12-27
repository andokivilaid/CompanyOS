/**
 * The fixtures of the config version route suites over HTTP (Config Volume
 * Plan P4.3): the caller's scope (`integration-config-versions-http.test.ts`)
 * and the guards before a read or a save
 * (`integration-config-versions-guards.test.ts`).
 *
 * Versions: V1 holds the `writer` agent's prompt at `prompts/writer.md` and
 * the `notes` skill at `lib/skills/notes/`; V2 moves them to
 * `agents/writer.md` and `skills/notes/` and edits `docs/guide.md`; V3 (the
 * head) edits `docs/guide.md` and `agents/writer.md` again. The head config
 * names the V2 paths only. IN is granted `writer` and `notes`; OUT is not.
 * NOREAD lacks `project.file.read`, NOPUSH `project.gitops.push`. The agent
 * sessions: BOUND's service account is bound to a role without
 * `project.config.automerge`; FREE has the default ceiling; SEALED's agent
 * lacks `project.gitops.read` (no repository access).
 *
 * This module loads the app when it is imported. A suite imports it first,
 * so the app loads before the suite installs the Platinum fake.
 *
 * Synthetic names and `@example.test` only.
 */
import { afterAll, beforeAll } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import { accountMembers, projectMembers, projectSessions, projects, sessionSandboxes } from '@kortix/db';
import { db } from '../../shared/db';
import { app } from '../../index';
import { createAccountToken } from '../../repositories/account-tokens';
import { ensureAgentServiceAccount } from '../../repositories/service-accounts';
import { upsertResourceGrant } from '../../iam/resource-grants';
import { clearAuthorizeCaches } from '../../iam/authorize';
import { resetConfigVersionMemo } from '../../projects/config-versions/service';
import { insertIntoView } from './compat-views';
import { fakePlatinum, workspaceWithVolume } from './fake-config-volume';
import { KORTIX_AGENTS_RULE_ENTRY, allowAgentsToConfigureOthers } from './agent-boundary-rule';

export const V = (n: number) => `vc_${String(n).padStart(26, '0')}`;
/** The fake's default cap of entries a listing page holds. */
export const LIST_PAGE_CAP = 10_000;
export const [V1, V2, V3] = [V(1), V(2), V(3)];
const skill = `---\nname: notes\ndescription: Keep private notes.\n---\nBody.\n`;
const AGENT_PERMS = '[project.read, project.file.read, project.file.write, project.gitops.read, project.gitops.push, project.config.automerge]';
const manifest = (writerPrompt: string, notes: string) =>
  [
    'default_agent: editor',
    'agents:',
    '  writer:',
    `    prompt_file: ${writerPrompt}`,
    '  editor:',
    '    prompt_file: agents/editor.md',
    '  bound:',
    `    kortix_permissions: ${AGENT_PERMS}`,
    '  free:',
    `    kortix_permissions: ${AGENT_PERMS}`,
    '  sealed:',
    '    kortix_permissions: [project.read, project.file.read, project.file.write, project.gitops.push, project.config.automerge]',
    'skills:',
    `  notes: ${notes}`,
    // A person let agents configure other agents: a config write configures every agent.
    'connectors:',
    KORTIX_AGENTS_RULE_ENTRY,
    '',
  ].join('\n');
export const OLD_PROMPT = 'You write. Old private prompt.\n';
export const V1_FILES = {
  'kortix.yaml': manifest('prompts/writer.md', 'lib/skills/notes'),
  'prompts/writer.md': OLD_PROMPT,
  'agents/editor.md': 'You edit.\n',
  'lib/skills/notes/SKILL.md': skill,
  'docs/guide.md': 'A guide.\n',
};
export const V2_FILES = {
  'kortix.yaml': manifest('agents/writer.md', 'skills/notes'),
  'agents/writer.md': 'You write. New private prompt.\n',
  'agents/editor.md': 'You edit.\n',
  'skills/notes/SKILL.md': skill,
  'docs/guide.md': 'A guide.\nA second line.\n',
};
export const V3_FILES = { ...V2_FILES, 'docs/guide.md': 'A guide.\nA third line.\n', 'agents/writer.md': 'You write. Head private prompt.\n' };
/** Paths only the V1 manifest names as `writer`'s and `notes`'s. */
export const OLD_PATHS = ['lib/skills/notes/SKILL.md', 'prompts/writer.md'];
/** Paths the head manifest names as `writer`'s and `notes`'s. */
export const HEAD_PATHS = ['agents/writer.md', 'skills/notes/SKILL.md'];
export const HIDDEN = [...OLD_PATHS, ...HEAD_PATHS];
/** The permissions of the agent sessions' tokens. */
export const AGENT_SESSION_PERMS = ['project.read', 'project.file.read', 'project.file.write', 'project.gitops.read', 'project.gitops.push', 'project.config.automerge'];

export type Who = 'OWNER' | 'IN' | 'OUT' | 'NOREAD' | 'NOPUSH' | 'BOUND' | 'FREE' | 'SEALED';

export const sha256 = (text: string) => new Bun.CryptoHasher('sha256').update(text).digest('hex');
export const pathsOf = (entries: Array<{ path: string }>) => entries.map((e) => e.path).sort();

/** A role of `accountId` with the built-in Manager's actions except `without`. */
async function managerRoleWithout(accountId: string, without: string[], name: string): Promise<string> {
  const role = crypto.randomUUID();
  await db.execute(sql`
    insert into kortix.roles (role_id, account_id, key, name, scope_type, is_system)
    values (${role}, ${accountId}, ${`cfgv-${name}-${role.slice(0, 8)}`}, ${name}, 'project', false)`);
  await db.execute(sql`
    insert into kortix.role_permissions (role_id, action)
    select ${role}::uuid, rp.action from kortix.role_permissions rp
      join kortix.roles r on r.role_id = rp.role_id
     where r.account_id is null and r.key = 'manager' and not (rp.action = any(${`{${without.join(',')}}`}::text[]))`);
  return role;
}

/** An agent session of `agent` started by `ownerId`, its token holding `permissions`. */
export async function agentSession(accountId: string, projectId: string, ownerId: string, agent: string, permissions: string[], metadata?: Record<string, unknown>) {
  const sessionId = crypto.randomUUID();
  await db.insert(projectSessions).values({ sessionId, accountId, projectId, branchName: `session-${sessionId.slice(0, 8)}`, agentName: agent, createdBy: ownerId, ...(metadata ? { metadata } : {}) });
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId, projectId, status: 'active', externalId: `cfgv-${sessionId.slice(0, 8)}` });
  const serviceAccountId = await ensureAgentServiceAccount({ accountId, projectId, agentName: agent });
  const token = await createAccountToken({
    accountId,
    userId: ownerId,
    projectId,
    sessionId,
    name: `cfgv-${agent}`,
    agentGrant: { agent, permissions, connectors: [], env: [], apps: [] },
    serviceAccountId,
  });
  return { secret: token.secretKey, serviceAccountId };
}

/**
 * One suite's Platinum fake, installed before its tests and removed after
 * them, and its workspaces, deleted after them. `suite` names the file in
 * the error a run outside the DB suite runner gets.
 */
export function configVersionsHttpSuite(suite: string) {
  const fake = fakePlatinum();
  /** Workspaces to delete after the suite: each `workspace()`, and any other a test adds. */
  const created: string[] = [];
  let labels = 0;

  beforeAll(() => {
    if (!process.env.TEST_DATABASE_URL) throw new Error(`Run through pnpm test -- --db-only ${suite}`);
    fake.install();
  });

  afterAll(async () => {
    fake.uninstall();
    for (const projectId of created) {
      await db.execute(sql`delete from kortix.account_tokens where project_id = ${projectId}`);
      await db.execute(sql`delete from kortix.role_assignments where scope_id = ${projectId}`);
      await db.delete(projects).where(eq(projects.projectId, projectId));
    }
  });

  /** One workspace served from its config volume (V1, V2, V3, or `versions`), its members, and agent sessions. */
  async function workspace(opts: { automerge?: boolean; versions?: Record<string, Record<string, string>> } = {}) {
    const label = `cfgv-http-${++labels}-${crypto.randomUUID().slice(0, 6)}`;
    const { projectId, cv } = await workspaceWithVolume(fake, label, opts.versions ?? { [V1]: V1_FILES, [V2]: V2_FILES, [V3]: V3_FILES });
    created.push(projectId);
    await db
      .update(projects)
      .set({ manifestPath: 'kortix.yaml', metadata: { experimental: { config_volume: true, ...(opts.automerge ? { change_request_automerge: true } : {}) } } })
      .where(eq(projects.projectId, projectId));
    const [row] = await db.select().from(projects).where(eq(projects.projectId, projectId));
    const accountId = row!.accountId;
    await allowAgentsToConfigureOthers(projectId, accountId);
    const users = Object.fromEntries((['OWNER', 'IN', 'OUT', 'NOREAD', 'NOPUSH'] as const).map((who) => [who, crypto.randomUUID()])) as Record<'OWNER' | 'IN' | 'OUT' | 'NOREAD' | 'NOPUSH', string>;
    await insertIntoView(db, accountMembers, [
      { userId: users.OWNER, accountId, accountRole: 'owner', isSuperAdmin: false },
      ...(['IN', 'OUT', 'NOREAD', 'NOPUSH'] as const).map((who) => ({ userId: users[who], accountId, accountRole: 'member' as const, isSuperAdmin: false })),
    ]);
    await insertIntoView(db, projectMembers, (['OWNER', 'IN', 'OUT'] as const).map((who) => ({ accountId, projectId, userId: users[who], projectRole: 'manager' })));
    for (const [who, without] of [['NOREAD', ['project.file.read']], ['NOPUSH', ['project.gitops.push']]] as const) {
      const role = await managerRoleWithout(accountId, [...without], who.toLowerCase());
      await db.execute(sql`
        insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
        values (${accountId}, 'user', ${users[who]}, ${role}, 'project', ${projectId})`);
    }
    const secrets = {} as Record<Who, string>;
    for (const who of Object.keys(users) as Array<keyof typeof users>) {
      secrets[who] = (await createAccountToken({ accountId, userId: users[who], projectId, name: `cfgv-${who}`, agentGrant: null as any })).secretKey;
    }
    for (const [resourceType, resourceId] of [['agent', 'writer'], ['skill', 'notes']] as const) {
      await upsertResourceGrant({ accountId, projectId, resourceType, resourceId, principalType: 'member', principalId: users.IN, grantedBy: users.OWNER });
    }
    const bound = await agentSession(accountId, projectId, users.OWNER, 'bound', AGENT_SESSION_PERMS);
    // `bound`'s service account is bound to a role with every Manager action except project.config.automerge: its IAM ceiling lacks it.
    const ceiling = await managerRoleWithout(accountId, ['project.config.automerge'], 'bound-ceiling');
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
      values (${accountId}, 'service_account', ${bound.serviceAccountId}, ${ceiling}, 'project', ${projectId})`);
    secrets.BOUND = bound.secret;
    secrets.FREE = (await agentSession(accountId, projectId, users.OWNER, 'free', AGENT_SESSION_PERMS)).secret;
    // As session create stores it for an agent without project.gitops.read: no repository access.
    secrets.SEALED = (await agentSession(accountId, projectId, users.OWNER, 'sealed', AGENT_SESSION_PERMS.filter((p) => p !== 'project.gitops.read'), { repository_access: false })).secret;
    clearAuthorizeCaches();
    resetConfigVersionMemo();
    const callWith = async (secret: string, method: 'GET' | 'POST', path: string, body?: unknown) => {
      const res = await app.request(`/v1/projects/${projectId}${path}`, {
        method,
        headers: { Authorization: `Bearer ${secret}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      return { status: res.status, text, body: (text ? JSON.parse(text) : null) as any };
    };
    const call = (who: Who, method: 'GET' | 'POST', path: string, body?: unknown) => callWith(secrets[who], method, path, body);
    const head = () => [...fake.volumes.get(cv.volume.name)!.keys()].at(-1)!;
    const fileAtHead = (path: string) => {
      const bytes = fake.volumes.get(cv.volume.name)!.get(head())!.get(path);
      return bytes === undefined ? null : typeof bytes === 'string' ? bytes : new TextDecoder().decode(bytes);
    };
    return { projectId, accountId, ownerId: users.OWNER, volumeId: cv.volume.name, call, callWith, head, fileAtHead };
  }

  return { fake, workspace, created };
}
