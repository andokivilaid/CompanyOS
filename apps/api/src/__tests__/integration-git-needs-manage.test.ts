/**
 * Integration test (real `git` over HTTP through the real API app, real
 * Postgres, Platinum faked at `fetch`): owner decision M1 (Drive-style Access
 * Plan A4.5). With `path_access` on, git is admin-only.
 *
 * One workspace served from its config volume. In view mode (`path_access`
 * on, the workspace seeded, its volume serving it):
 * - a workspace owner and a workspace admin clone through the Git proxy;
 * - a project manager and a project member get `403` with
 *   `X-Kortix-Error-Code: git_needs_manage`, and git prints the sentence
 *   that names `kortix config pull`;
 * - an agent key whose agent holds manage at the root, a session-bound PAT,
 *   a sandbox token and a legacy account API key get the same `403`;
 * - `POST /git-token` and `POST /git/collaborators` refuse the manager with
 *   `code: git_needs_manage`;
 * - a session created over HTTP stores `repository_access: false`, and the
 *   refresh path (the daemon's config release request) stores it too.
 * With the flag off, and with it on but unseeded, every answer is today's.
 *
 * Seam: the upstream URL (`resolveProjectUpstream`): the workspace's bare
 * repository is served over smart HTTP by `git http-backend`. Every id, name
 * and file is synthetic.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git, serveApi, serveBareRepository, type BareRepositoryServer } from './helpers/git-http-upstream';

let upstreamUrl = '';
const realProjects = { ...(await import('../projects')) };
mock.module('../projects', () => ({
  ...realProjects,
  // The config reads of the fixture resolve the upstream too: the bare repository on disk until the server runs.
  resolveProjectUpstream: async (...args: Parameters<typeof realProjects.resolveProjectUpstream>) =>
    upstreamUrl ? { url: upstreamUrl, headers: {} } : realProjects.resolveProjectUpstream(...args),
}));

const helper = await import('./helpers/config-release-volume');
const { V, workspace, rowOf } = helper;
helper.useVolumeReleaseFixture('integration-git-needs-manage');
const { eq, sql } = await import('drizzle-orm');
const { accountMembers, configVolumes, projectMembers, projectSessions, projects, sessionSandboxes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { app } = await import('../index');
const { insertIntoView } = await import('./helpers/compat-views');
const { createAccountToken } = await import('../repositories/account-tokens');
const { createApiKey } = await import('../repositories/api-keys');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { __resetGitProxyAuthzMemoForTests } = await import('../projects/lib/git');
const { refreshSessionRepositoryAccess, refreshSessionRepositoryVerdict } = await import('../projects/lib/session-repository-access');
const { sessionWorkspaceAllowsRepositoryAccess } = await import('../projects/lib/session-workspace-access');
const { loadProjectRow } = await import('../projects/lib/project-access');

/** One program agent (`program_agents`: a session create needs no model) that may read the repository with the flag off. */
const FILES = {
  'kortix.yaml': `default_agent: worker
agents:
  worker:
    run: echo synthetic
    kortix_permissions: [workspace.gitops.read, workspace.file.read]
`,
  'AGENTS.md': '# Rules\n',
};
const SEED = { path_access_seed: { version: V(1), at: '2026-12-11T00:00:00.000Z' } };
/** Workspace content (no config path): in view mode no level opens it to a session. */
const CONTENT_PATH = 'memory/notes.md';
/** Repository reads a session in view mode is refused: workspace content, branches, commits. */
const VIEW_REFUSED = [`/files/content?path=${encodeURIComponent(CONTENT_PATH)}`, '/branches', '/commits'];
const ON = { experimental: { config_volume: true, path_access: true, program_agents: true }, ...SEED };
const UNSEEDED = { experimental: { config_volume: true, path_access: true, program_agents: true } };
const OFF = { experimental: { config_volume: true, path_access: false, program_agents: true }, ...SEED };
const CODE = 'git_needs_manage';

type Person = 'owner' | 'admin' | 'manager' | 'member';
let w: Awaited<ReturnType<typeof workspace>>;
let accountId: string;
let upstream: BareRepositoryServer;
let proxy: ReturnType<typeof Bun.serve>;
const tokens = {} as Record<Person | 'agentKey' | 'sessionPat' | 'sandbox' | 'apiKey', string>;
let sessionId: string;
let workerSa: string;
const workDirs: string[] = [];
const saved = { pathAccess: config.KORTIX_PATH_ACCESS, kortixUrl: config.KORTIX_URL };

async function person(role: Person): Promise<string> {
  const userId = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role, raw_user_meta_data)
    values (${userId}::uuid, ${`git-${role}-${userId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', '{}'::jsonb)`);
  const accountRole = role === 'owner' || role === 'admin' ? role : 'member';
  await insertIntoView(db, accountMembers, [{ userId, accountId, accountRole, isSuperAdmin: false }]);
  if (role === 'manager' || role === 'member') await insertIntoView(db, projectMembers, [{ accountId, projectId: w.projectId, userId, projectRole: role }]);
  tokens[role] = (await createAccountToken({ accountId, userId, name: `git-${role}` })).secretKey;
  return userId;
}

const setMetadata = async (metadata: Record<string, unknown>) => {
  await db.update(projects).set({ metadata }).where(eq(projects.projectId, w.projectId));
  __resetGitProxyAuthzMemoForTests();
  clearAuthorizeCaches();
};

/** `GET info/refs` (the first request of a clone) as `token`: its status, its refusal code and its body. */
async function refs(token: string) {
  const res = await app.request(`/v1/git/${w.projectId}.git/info/refs?service=git-upload-pack`, { headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, code: res.headers.get('x-kortix-error-code'), body: await res.text() };
}

/** A real `git clone` through the proxy as `token`: the cloned AGENTS.md… of git, or git's output on a refusal. */
async function clone(token: string): Promise<{ ok: true } | { ok: false; output: string }> {
  const work = mkdtempSync(join(tmpdir(), 'kortix-git-needs-manage-'));
  workDirs.push(work);
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  try {
    await git(work, ['-c', `http.extraHeader=Authorization: Basic ${basic}`, 'clone', '-q', `http://127.0.0.1:${proxy.port}/v1/git/${w.projectId}.git`, '.']);
    return { ok: true };
  } catch (error) {
    return { ok: false, output: error instanceof Error ? error.message : String(error) };
  }
}

const storedSession = async (id: string) =>
  ((await db.select({ metadata: projectSessions.metadata }).from(projectSessions).where(eq(projectSessions.sessionId, id)))[0]?.metadata ?? {}) as Record<string, unknown>;

beforeAll(async () => {
  config.KORTIX_PATH_ACCESS = '';
  // A loopback KORTIX_URL refuses a session create (the box could not call back).
  config.KORTIX_URL = 'https://api.example.test';
  await db.execute(sql`
    insert into kortix.object_policies (object_type, unscoped_default_for_member, description)
    values ('config', 'closed', 'Synthetic: a path of the config tree.') on conflict (object_type) do nothing`);
  w = await workspace('git-needs-manage', true, { [V(1)]: FILES });
  accountId = (await rowOf(w.projectId)).accountId;
  await setMetadata(ON);
  await person('owner');
  await person('admin');
  const manager = await person('manager');
  await person('member');
  // The agent's key, and a manage grant on the root of the tree, as a share would store it.
  workerSa = await ensureAgentServiceAccount({ accountId, projectId: w.projectId, agentName: 'worker' });
  tokens.agentKey = (
    await createAccountToken({
      accountId,
      userId: workerSa,
      projectId: w.projectId,
      name: 'git-agent-key',
      agentGrant: { agent: 'worker', kortixCli: [], connectors: [], env: [] } as never,
      serviceAccountId: workerSa,
    })
  ).secretKey;
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, object_type, object_id, source)
    select ${accountId}, 'service_account', ${workerSa}, r.role_id, 'project', ${w.projectId}, 'config', '/', 'manual'
      from kortix.roles r where r.account_id is null and r.key = 'folder-manager'`);
  // A running session the manager started (a manager reads the files), with repository access stored from before the flip.
  // The agent's manage grant on the root covers the whole tree: the read rule of before M1 (OQ3) let it clone.
  sessionId = crypto.randomUUID();
  await db.insert(projectSessions).values({
    sessionId,
    accountId,
    projectId: w.projectId,
    branchName: sessionId,
    agentName: 'worker',
    createdBy: manager,
    status: 'running',
    metadata: { repository_access: true },
  });
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId, projectId: w.projectId, externalId: `ext-${sessionId}`, status: 'active' });
  tokens.sessionPat = (await createAccountToken({ accountId, userId: manager, projectId: w.projectId, name: 'git-session', agentGrant: null as never, sessionId })).secretKey;
  tokens.sandbox = (await createApiKey({ sandboxId: sessionId, accountId, title: 'git-sandbox', type: 'sandbox' })).secretKey;
  tokens.apiKey = (await createApiKey({ sandboxId: sessionId, accountId, title: 'git-legacy-key', type: 'user' })).secretKey;
  upstream = serveBareRepository((await rowOf(w.projectId)).repoUrl!);
  upstreamUrl = upstream.url;
  proxy = serveApi((req, server) => app.fetch(req, server));
});

afterAll(() => {
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  config.KORTIX_URL = saved.kortixUrl;
  proxy?.stop(true);
  upstream?.server.stop(true);
  for (const dir of workDirs) rmSync(dir, { recursive: true, force: true });
});

describe('M1: in view mode the Git proxy serves only manage at the root', () => {
  test('a workspace owner and a workspace admin clone with real git', async () => {
    await setMetadata(ON);
    for (const role of ['owner', 'admin'] as const) {
      expect([role, (await refs(tokens[role])).status]).toEqual([role, 200]);
      expect([role, await clone(tokens[role])]).toEqual([role, { ok: true }]);
    }
  });

  test('a project manager and a project member: 403 git_needs_manage; git prints the sentence that names `kortix config pull`', async () => {
    await setMetadata(ON);
    for (const role of ['manager', 'member'] as const) {
      const answer = await refs(tokens[role]);
      expect([role, answer.status, answer.code]).toEqual([role, 403, CODE]);
      expect(answer.body).toContain('kortix config pull');
      const cloned = await clone(tokens[role]);
      expect(cloned.ok).toBe(false);
      expect(cloned.ok ? '' : cloned.output).toContain('kortix config pull');
    }
  });

  test('an agent key whose agent holds manage at the root, a session PAT, a sandbox token, a legacy API key: 403 git_needs_manage', async () => {
    await setMetadata(ON);
    for (const kind of ['agentKey', 'sessionPat', 'sandbox', 'apiKey'] as const) {
      const answer = await refs(tokens[kind]);
      expect([kind, answer.status, answer.code]).toEqual([kind, 403, CODE]);
    }
    // The push and the project snapshot take the same refusal.
    const push = await app.request(`/v1/git/${w.projectId}.git/git-receive-pack`, { method: 'POST', headers: { Authorization: `Bearer ${tokens.sessionPat}` }, body: '' });
    expect([push.status, push.headers.get('x-kortix-error-code')]).toEqual([403, CODE]);
    const snapshot = await app.request(`/v1/git/${w.projectId}/project-snapshot?sha=${'0'.repeat(40)}`, { headers: { Authorization: `Bearer ${tokens.sandbox}` } });
    expect([snapshot.status, snapshot.headers.get('x-kortix-error-code')]).toEqual([403, CODE]);
  });

  test('a positive verdict cached before the flip does not outlive it', async () => {
    await setMetadata(OFF);
    expect((await refs(tokens.manager)).status).toBe(200);
    // The flip writes the project row only: the proxy's 30 s memo still holds the verdict.
    await db.update(projects).set({ metadata: ON }).where(eq(projects.projectId, w.projectId));
    clearAuthorizeCaches();
    expect(await refs(tokens.manager)).toMatchObject({ status: 403, code: CODE });
  });

  test('a positive verdict cached before the config volume serves the workspace does not outlive it', async () => {
    const volumeHead = async () => (await db.select({ head: configVolumes.headVersionId }).from(configVolumes).where(eq(configVolumes.projectId, w.projectId)))[0]!.head;
    const setHead = (head: string | null) => db.update(configVolumes).set({ headVersionId: head }).where(eq(configVolumes.projectId, w.projectId));
    const head = await volumeHead();
    await setMetadata(ON);
    // The flag is on and the workspace seeded, but the volume has no head yet: no view mode, the answers of today.
    await setHead(null);
    try {
      expect([(await refs(tokens.manager)).status, (await refs(tokens.sessionPat)).status]).toEqual([200, 200]);
      // The volume starts serving: only its row moves. The project row is unchanged, and the proxy's 30 s memo still
      // holds both verdicts: the next request is refused at once.
      await setHead(head);
      expect(await refs(tokens.manager)).toMatchObject({ status: 403, code: CODE });
      expect(await refs(tokens.sessionPat)).toMatchObject({ status: 403, code: CODE });
    } finally {
      await setHead(head);
    }
  });

  test('flag off, and flag on but unseeded: the answers of today', async () => {
    for (const metadata of [OFF, UNSEEDED]) {
      await setMetadata(metadata);
      const answers = Object.fromEntries(
        await Promise.all((['owner', 'admin', 'manager', 'member', 'agentKey', 'sessionPat', 'sandbox'] as const).map(async (k) => [k, (await refs(tokens[k])).status] as const)),
      );
      // The member holds no `project.gitops.push`; the agent's grant lists no CLI action.
      expect(answers).toEqual({ owner: 200, admin: 200, manager: 200, member: 403, agentKey: 403, sessionPat: 200, sandbox: 200 });
      const codes = await Promise.all((['member', 'agentKey'] as const).map(async (k) => (await refs(tokens[k])).code));
      expect(codes).toEqual([null, null]);
    }
    await setMetadata(OFF);
    expect(await clone(tokens.manager)).toEqual({ ok: true });
  });
});

describe('M1: the raw git token route and collaborator invites', () => {
  const gitToken = (token: string) => app.request(`/v1/projects/${w.projectId}/git-token`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });

  test('in view mode the manager gets 403 git_needs_manage; the owner passes on to the managed-repository check (409)', async () => {
    await setMetadata(ON);
    const refused = await gitToken(tokens.manager);
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { code?: string }).code).toBe(CODE);
    expect((await gitToken(tokens.owner)).status).toBe(409);
  });

  test('flag off: the manager passes on to the managed-repository check (409), as today', async () => {
    await setMetadata(OFF);
    expect((await gitToken(tokens.manager)).status).toBe(409);
  });

  test('a collaborator invite: the manager gets 403 git_needs_manage in view mode; with the flag off, and the owner in view mode, it reaches the managed-GitHub check (409)', async () => {
    const invite = (token: string) =>
      app.request(`/v1/projects/${w.projectId}/git/collaborators`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ github_username: 'example-user' }),
      });
    await setMetadata(ON);
    const refused = await invite(tokens.manager);
    expect([refused.status, ((await refused.json()) as { code?: string }).code]).toEqual([403, CODE]);
    expect((await invite(tokens.owner)).status).toBe(409);
    await setMetadata(OFF);
    expect((await invite(tokens.manager)).status).toBe(409);
  });
});

describe('M1: a session never gets the repository in view mode', () => {
  const create = async (token: string) => {
    const res = await app.request(`/v1/projects/${w.projectId}/sessions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_name: 'worker' }),
    });
    const body = (await res.json()) as Record<string, unknown>;
    expect({ status: res.status, body }).toMatchObject({ status: 201 });
    return String(body.session_id);
  };

  test('session create over HTTP: repository_access false in view mode; true with the flag off or unseeded', async () => {
    const stored: Record<string, unknown> = {};
    for (const [name, metadata] of [['on', ON], ['off', OFF], ['unseeded', UNSEEDED]] as const) {
      await setMetadata(metadata);
      stored[name] = (await storedSession(await create(tokens.owner))).repository_access;
    }
    expect(stored).toEqual({ on: false, off: true, unseeded: true });
  });

  test('the refresh path stores false for a session that held access before the flip; the repository routes refuse it', async () => {
    await setMetadata(ON);
    await db.update(projectSessions).set({ metadata: { repository_access: true } }).where(eq(projectSessions.sessionId, sessionId));
    const [row] = await db.select().from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
    const decided = await refreshSessionRepositoryAccess({
      sessionId,
      projectId: w.projectId,
      accountId,
      agentName: row!.agentName,
      createdBy: row!.createdBy,
      metadata: row!.metadata,
    });
    expect(decided).toBe(false);
    expect(await storedSession(sessionId)).toMatchObject({ repository_access: false, repository_access_view: true });
    expect(await sessionWorkspaceAllowsRepositoryAccess({ sessionId, accountId, projectId: w.projectId })).toBe(false);
  });

  test('a repository route refuses the session in view mode with the reason of M1: git is admin-only, files are read with `kortix config pull` or in Files', async () => {
    await setMetadata(ON);
    // As the refresh left it: no access, decided by view mode.
    await db.update(projectSessions).set({ metadata: { repository_access: false, repository_access_view: true } }).where(eq(projectSessions.sessionId, sessionId));
    // Workspace content: no config path, so no level opens it (a config file reads at the session's level).
    const res = await app.request(`/v1/projects/${w.projectId}/files/content?path=${encodeURIComponent(CONTENT_PATH)}`, { headers: { Authorization: `Bearer ${tokens.sessionPat}` } });
    const body = (await res.json()) as { code?: string; hint?: string; reason?: string };
    expect([res.status, body.code, body.reason]).toEqual([403, 'session_repository_access_denied', 'git_needs_manage']);
    expect(body.hint).toContain('git is admin-only');
    expect(body.hint).toContain('`kortix config pull`');
    expect(body.hint).not.toContain('Merge the grant');
  });

  test('a session that holds repository access from before the flip (no marker), or a legacy row with no repository_access key: every repository route refuses it in view mode', async () => {
    const asSession = (path: string) => app.request(`/v1/projects/${w.projectId}${path}`, { headers: { Authorization: `Bearer ${tokens.sessionPat}` } });
    const answers: Array<[string, string, number, string | undefined, string | undefined]> = [];
    for (const [label, metadata] of [['pre-flip', { repository_access: true }], ['legacy', {}]] as const) {
      await setMetadata(ON);
      for (const path of VIEW_REFUSED) {
        await db.update(projectSessions).set({ metadata }).where(eq(projectSessions.sessionId, sessionId));
        const res = await asSession(path);
        const body = (await res.json()) as { code?: string; reason?: string };
        answers.push([label, path, res.status, body.code, body.reason]);
      }
    }
    expect(answers).toEqual(
      ['pre-flip', 'legacy'].flatMap((label) =>
        VIEW_REFUSED.map((path) => [label, path, 403, 'session_repository_access_denied', 'git_needs_manage'] as [string, string, number, string, string]),
      ),
    );
    // The gate stored the decision: the next request reads the marker.
    expect(await storedSession(sessionId)).toMatchObject({ repository_access: false, repository_access_view: true });
  });

  test('flag off: a session with stored repository access reads the repository routes, as today', async () => {
    await setMetadata(OFF);
    for (const metadata of [{ repository_access: true }, {}]) {
      await db.update(projectSessions).set({ metadata }).where(eq(projectSessions.sessionId, sessionId));
      const statuses = [];
      for (const path of ['/files/content?path=AGENTS.md', '/branches', '/commits']) {
        statuses.push((await app.request(`/v1/projects/${w.projectId}${path}`, { headers: { Authorization: `Bearer ${tokens.sessionPat}` } })).status);
      }
      expect(statuses).toEqual([200, 200, 200]);
    }
  });

  test('a new box or the daemon config request, given the project row: in view mode it stores false with no roster read, so an unreadable kortix.yaml no longer keeps a stored true', async () => {
    const persisted: unknown[] = [];
    const deps = {
      loadAgents: async (): Promise<never> => {
        throw new Error('roster read must not run in view mode');
      },
      isServiceAccount: async () => false,
      launcherMayRead: async () => true,
      persist: async (...args: unknown[]) => {
        persisted.push(args);
      },
    };
    const session = { sessionId, projectId: w.projectId, accountId, agentName: 'worker', createdBy: null, metadata: { repository_access: true } };
    await setMetadata(ON);
    expect(await refreshSessionRepositoryAccess(session, { project: (await loadProjectRow(w.projectId))! }, deps)).toBe(false);
    expect(persisted).toEqual([[sessionId, false, w.projectId, true]]);
    // Flag off: the roster decides, and a failed read keeps the stored value, as today.
    await setMetadata(OFF);
    persisted.length = 0;
    expect(await refreshSessionRepositoryAccess(session, { project: (await loadProjectRow(w.projectId))! }, deps)).toBe(true);
    expect(persisted).toEqual([]);
  });

  test('viewMode says view mode was read now: a kept marker (flag off, kortix.yaml unreadable) is not view mode, so no config request passes on it', async () => {
    const deps = {
      loadAgents: async () => null,
      isServiceAccount: async () => false,
      launcherMayRead: async () => true,
      persist: async () => undefined,
    };
    const session = { sessionId, projectId: w.projectId, accountId, agentName: 'worker', createdBy: null, metadata: { repository_access: false, repository_access_view: true } };
    await setMetadata(ON);
    expect(await refreshSessionRepositoryVerdict(session, { only: 'grant', project: (await loadProjectRow(w.projectId))! }, deps)).toEqual({ access: false, byView: true, viewMode: true });
    await setMetadata(OFF);
    expect(await refreshSessionRepositoryVerdict(session, { only: 'grant', project: (await loadProjectRow(w.projectId))! }, deps)).toEqual({ access: false, byView: true, viewMode: false });
  });

  test('flag off: the refresh path keeps the access of today', async () => {
    await setMetadata(OFF);
    await db.update(projectSessions).set({ metadata: { repository_access: true } }).where(eq(projectSessions.sessionId, sessionId));
    const [row] = await db.select().from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
    expect(
      await refreshSessionRepositoryAccess({ sessionId, projectId: w.projectId, accountId, agentName: row!.agentName, createdBy: row!.createdBy, metadata: row!.metadata }),
    ).toBe(true);
    expect((await storedSession(sessionId)).repository_access).toBe(true);
  });
});
