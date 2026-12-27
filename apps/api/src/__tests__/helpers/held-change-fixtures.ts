/**
 * The fixtures of the held config change suites (Config Volume Plan P4.4):
 * a workspace served from its config volume with the `worker`, `wide` and
 * `narrow` agents, the project flags it runs with, its writers
 * (`seedConfigWriters`), governed agent sessions, and the reads the suites
 * assert on (the change requests, their held files, the volume head).
 * Synthetic names and `@example.test` addresses only.
 */
import { and, eq, sql } from 'drizzle-orm';
import { accountMembers, changeRequests, configVersionPaths, projectSessions, projects, sessionSandboxes } from '@kortix/db';
import { db } from '../../shared/db';
import { insertIntoView } from './compat-views';
import { createAccountToken } from '../../repositories/account-tokens';
import { ensureAgentServiceAccount } from '../../repositories/service-accounts';
import { agentDefaultLikeTheSwitch } from './agent-default-like-the-switch';
import { tokenCredential } from '../../iam/actor';
import { clearAuthorizeCaches } from '../../iam/authorize';
import type { AgentGrant } from '@kortix/db';
import type { FakePlatinum } from './fake-config-volume';
import { writeRefusalFixtures, type Workspace } from './config-volume-write-refusal';
import { seedConfigWriters } from './config-change-writers';
import { KORTIX_AGENTS_RULE_ENTRY } from './agent-boundary-rule';

/**
 * Three agents: `worker` (the governed sessions' agent), `narrow` (less) and
 * `wide` (also `project.skill.write`). It ends in its `connectors:` list (the
 * Kortix connector rule): a suite adds a connector by appending its entry.
 */
export const ROSTER = [
  'default_agent: worker',
  'agents:',
  '  worker:',
  '    tools: "*"',
  '    kortix_permissions: [project.agent.write, project.file.write]',
  '    connectors: []',
  '    secrets: []',
  '  wide:',
  '    tools: "*"',
  '    kortix_permissions: [project.agent.write, project.file.write, project.skill.write]',
  '    connectors: []',
  '    secrets: []',
  '  narrow:',
  '    tools: "*"',
  '    kortix_permissions: [project.agent.write]',
  '    connectors: []',
  '    secrets: []',
  // A person let agents configure other agents: these suites test how a write is held, not the boundary.
  'connectors:',
  KORTIX_AGENTS_RULE_ENTRY,
  '',
].join('\n');

export const DAY = 24 * 60 * 60 * 1000;

/** A value the secret scan flags (a GitHub token's shape). Synthetic, assembled at runtime: no literal a secret scanner flags. */
export const FAKE_TOKEN = ['ghp', Array.from({ length: 36 }, (_, i) => 'aB3dE5gH7jK9mN2pQ4sT6vW8yZ'[(i * 7) % 26]).join('')].join('_');

export function heldChangeFixtures(fake: FakePlatinum, suite: { prefix: string }) {
  const { fileAt, tipOf, workspace, remove } = writeRefusalFixtures(fake, suite);

  const volumeOf = (w: Workspace) => fake.volumes.get(`vol_${w.label.replace(/[^a-z0-9]/g, '')}`)!;
  const headOf = (w: Workspace) => [...volumeOf(w).keys()].at(-1)!;
  const fileAtHead = (w: Workspace, path: string) => {
    const content = volumeOf(w).get(headOf(w))!.get(path);
    return typeof content === 'string' ? content : content === undefined ? null : new TextDecoder().decode(content);
  };
  const as = (w: Workspace, token: string): Workspace => ({ ...w, token });
  const commitsSince = (mark: number) => fake.writes.slice(mark).filter((x) => x.op === 'commit');
  const changeRequestsPath = (w: Workspace, rest = '') => `/v1/projects/${w.projectId}/change-requests${rest}`;

  /**
   * A workspace served from its config volume (`roster` on git and on the
   * volume, plus `volume`), with the project flags `flags` on, and its writers.
   */
  async function served(flags: { automerge?: boolean; lifecycle?: boolean } = {}, volume: Record<string, string> = {}, roster = ROSTER) {
    const w = await workspace('on', { main: { 'kortix.yaml': roster }, volume: { 'kortix.yaml': roster, ...volume } });
    await db
      .update(projects)
      .set({
        metadata: {
          experimental: { config_volume: true, change_request_automerge: flags.automerge === true, change_request_lifecycle: flags.lifecycle === true },
          // The idle clock of the 7-day expiry runs from long before this test.
          ...(flags.lifecycle ? { change_request_lifecycle_on_at: '2026-01-01T00:00:00.000Z' } : {}),
        },
      })
      .where(eq(projects.projectId, w.projectId));
    const writers = await seedConfigWriters(w.projectId, w.accountId, suite.prefix.replace(/[^a-z]/g, '').slice(0, 8) || 'held');
    return { w, writers };
  }

  /**
   * A new governed session of `agent` (default `worker`) on `w` whose grant holds `permissions`, launched by `launcher`,
   * and its bearer. `metadata`: the session row's, as session create stores it (absent: none, a legacy row).
   */
  async function agentSession(w: Workspace, launcher: string, permissions: string[], agent = 'worker', metadata?: Record<string, unknown>) {
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({ sessionId, accountId: w.accountId, projectId: w.projectId, branchName: `session-${sessionId.slice(0, 8)}`, agentName: agent, createdBy: launcher, ...(metadata ? { metadata } : {}) });
    await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: w.accountId, projectId: w.projectId, status: 'active', externalId: `held-${sessionId.slice(0, 8)}` });
    const grant: AgentGrant = { agent, permissions, connectors: [], env: [], apps: [] };
    const token = await createAccountToken({
      accountId: w.accountId,
      userId: launcher,
      projectId: w.projectId,
      sessionId,
      name: 'synthetic-held-session',
      agentGrant: grant,
      // The role the path_access switch gives an agent with no role: these workspaces store the flag without it.
      serviceAccountId: await agentDefaultLikeTheSwitch(await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: agent })),
    });
    const actor = { userId: launcher, accountId: w.accountId, credential: await tokenCredential(token.tokenId, w.accountId, sessionId), ctx: {} };
    // The writer a request of this session hands to `saveConfigChange`.
    const writer = async () => ({ actor, authType: 'pat', sessionPrincipal: true, agentGrant: grant, sessionId });
    return { sessionId, bearer: as(w, token.secretKey), writer };
  }

  /** A My Kortix session on `w` started by `launcher`, minted as the session mint writes it (the platform grant, no service account), and its bearer. */
  async function myKortixSession(w: Workspace, launcher: string) {
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({ sessionId, accountId: w.accountId, projectId: w.projectId, branchName: `session-${sessionId.slice(0, 8)}`, agentName: 'mykortix', createdBy: launcher });
    await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: w.accountId, projectId: w.projectId, status: 'active', externalId: `held-${sessionId.slice(0, 8)}` });
    const token = await createAccountToken({
      accountId: w.accountId,
      userId: launcher,
      projectId: w.projectId,
      sessionId,
      name: 'synthetic-my-kortix',
      agentGrant: { agent: 'mykortix', permissions: 'all', connectors: 'all', env: 'all' },
    });
    return { sessionId, tokenId: token.tokenId, bearer: as(w, token.secretKey) };
  }

  /**
   * A person on `w`'s project whose role is the system Manager role without
   * `without`, and a bearer of theirs. A synthetic address.
   */
  async function personWithout(w: Workspace, without: string[]) {
    const userId = crypto.randomUUID();
    await db.execute(sql`
      insert into auth.users (id, email, instance_id, aud, role)
      values (${userId}::uuid, ${`held-${userId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
    await insertIntoView(db, accountMembers, { userId, accountId: w.accountId, accountRole: 'member', isSuperAdmin: false });
    const role = crypto.randomUUID();
    await db.execute(sql`
      insert into kortix.roles (role_id, account_id, key, name, scope_type, is_system)
      values (${role}, ${w.accountId}, ${`held-${role.slice(0, 8)}`}, 'Manager without some actions', 'project', false)`);
    await db.execute(sql`
      insert into kortix.role_permissions (role_id, action)
      select ${role}::uuid, rp.action from kortix.role_permissions rp
        join kortix.roles r on r.role_id = rp.role_id
       where r.account_id is null and r.key = 'manager'
         and rp.action not in (select jsonb_array_elements_text(${JSON.stringify(without)}::jsonb))`);
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
      values (${w.accountId}, 'user', ${userId}, ${role}, 'project', ${w.projectId})`);
    clearAuthorizeCaches();
    const token = await createAccountToken({ accountId: w.accountId, userId, name: 'synthetic-person' });
    return { userId, bearer: as(w, token.secretKey) };
  }

  /** The change requests of `w`'s project, oldest first. */
  async function requestsOf(w: Workspace) {
    return db.select().from(changeRequests).where(eq(changeRequests.projectId, w.projectId)).orderBy(changeRequests.number);
  }

  /** The held files of change request `crId`: path, content (null: a remove) and mode. */
  async function heldFiles(crId: string) {
    const rows = await db.execute<{ path: string; content: string | null; mode: number | null }>(
      sql`select path, convert_from(content, 'UTF8') as content, mode from kortix.config_held_files where cr_id = ${crId}::uuid order by path`,
    );
    return [...rows];
  }

  /** The author the path index recorded for `versionId`. */
  async function authorOf(w: Workspace, versionId: string) {
    const rows = await db
      .select({ kind: configVersionPaths.authorKind, id: configVersionPaths.authorId, message: configVersionPaths.message })
      .from(configVersionPaths)
      .where(and(eq(configVersionPaths.projectId, w.projectId), eq(configVersionPaths.versionId, versionId)));
    return rows[0] ?? null;
  }

  return {
    fileAt,
    tipOf,
    workspace,
    remove,
    volumeOf,
    headOf,
    fileAtHead,
    as,
    commitsSince,
    changeRequestsPath,
    served,
    agentSession,
    myKortixSession,
    personWithout,
    requestsOf,
    heldFiles,
    authorOf,
  };
}
